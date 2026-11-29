'use strict';

const { OAuth2Client, OAuth2Error } = require('./oauth2');
const config = require('./const.js');
const logger = require('./logger.js');

/**
 * Volvo Connected Cars OAuth2 Client
 * 
 * Extends the base OAuth2Client with Volvo-specific API methods and configuration.
 * The base class handles PKCE, token refresh with Basic auth, mutex protection,
 * and proactive token refresh.
 */
class VolvoOAuth2Client extends OAuth2Client {

    static API_URL = config.API_URL;
    static TOKEN_URL = config.TOKEN_URL;
    static AUTHORIZATION_URL = config.AUTHORIZATION_URL;
    static SCOPES = config.OAUTH_SCOPES;

    static API_KEY_REJECTED = 'VCC_API_KEY_REJECTED';

    // The VCC API key Volvo last rejected. While the configured key is still
    // this one, requests are refused locally instead of hammering the API with
    // calls that cannot succeed. Changing the key in app settings lifts it.
    #rejectedApiKey = null;

    static isApiKeyRejectedError(error) {
        return error?.code === VolvoOAuth2Client.API_KEY_REJECTED;
    }

    static #apiKeyRejectedError(reason) {
        const error = new OAuth2Error(
            `${reason} Check the VCC API key in the Volvo app settings in Homey.`,
            401
        );
        error.code = VolvoOAuth2Client.API_KEY_REJECTED;
        return error;
    }

    /**
     * Build the authorization URL.
     *
     * Forces `prompt=login` so the Volvo ID identity provider always presents
     * the credential screen, even when a previous session cookie is still
     * cached in the browser. This lets users sign in with a different account
     * during re-authorization.
     */
    onHandleAuthorizationURL({ scopes, state } = {}) {
        const baseUrl = super.onHandleAuthorizationURL({ scopes, state });
        const separator = baseUrl.includes('?') ? '&' : '?';
        return `${baseUrl}${separator}prompt=login`;
    }

    /*
     * Session diagnostics. Volvo ID (Keycloak) issues refresh tokens as JWTs
     * whose claims show the token type (Refresh vs Offline) and when it
     * expires. Logging those - never the token itself - shows whether a
     * session is about to hit Keycloak's session limits.
     */
    static #decodeJwtClaims(jwt) {
        try {
            const payload = String(jwt).split('.')[1];
            return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        } catch (_) {
            return null;
        }
    }

    #logRefreshTokenClaims(source) {
        const token = this.getToken?.();
        const claims = VolvoOAuth2Client.#decodeJwtClaims(token?.refresh_token);
        if (!claims) {
            this.log(`[session] ${source}: refresh token is not a JWT`);
            return;
        }
        const now = Math.floor(Date.now() / 1000);
        const expiresIn = claims.exp ? claims.exp - now : null;
        const sessionAgeMin = token?.session_created_at
            ? Math.round((Date.now() - token.session_created_at) / 60000)
            : null;
        this.log(`[session] ${source}: type=${claims.typ}, expires in ${expiresIn}s` +
            ` (${claims.exp ? new Date(claims.exp * 1000).toISOString() : 'no exp'}),` +
            ` scope="${claims.scope || ''}", session age ${sessionAgeMin} min`);
    }

    /**
     * When the current Volvo ID session ends, in ms since epoch, taken from
     * the refresh token's exp claim. Null when it cannot be read.
     *
     * A sign-in without "Remember me" gets a session capped at about an hour
     * (or 30 minutes idle); with it the refresh token renews for ~90 days.
     */
    getSessionExpiresAt() {
        const claims = VolvoOAuth2Client.#decodeJwtClaims(this.getToken?.()?.refresh_token);
        return claims?.exp ? claims.exp * 1000 : null;
    }

    #emitSession() {
        this.emit('session', { expiresAt: this.getSessionExpiresAt() });
    }

    async onHandleGetTokenByCodeResponse(args) {
        const token = await super.onHandleGetTokenByCodeResponse(args);
        this._token = token;
        this.#logRefreshTokenClaims('sign-in');
        this.#emitSession();
        return token;
    }

    async onHandleRefreshTokenResponse(args) {
        const token = await super.onHandleRefreshTokenResponse(args);
        this._token = token;
        this.#logRefreshTokenClaims('refresh');
        this.#emitSession();
        return token;
    }

    async onHandleRefreshTokenError(args) {
        // Capture before the base class records the failure
        const lastSuccessAt = this._lastSuccessfulRefreshAt;
        try {
            return await super.onHandleRefreshTokenError(args);
        } catch (error) {
            const e = this._lastRefreshError || {};
            const token = this.getToken?.();
            const claims = VolvoOAuth2Client.#decodeJwtClaims(token?.refresh_token);
            const sessionAgeMin = token?.session_created_at
                ? Math.round((Date.now() - token.session_created_at) / 60000)
                : null;
            const sinceSuccessMin = lastSuccessAt
                ? Math.round((Date.now() - lastSuccessAt) / 60000)
                : null;
            const tokenExp = claims?.exp ? new Date(claims.exp * 1000).toISOString() : 'unknown';
            this.log(`[session] refresh failed: status=${e.status}, error=${e.oauthError},` +
                ` description="${e.oauthErrorDescription}", session age ${sessionAgeMin} min,` +
                ` last successful refresh ${sinceSuccessMin} min ago,` +
                ` refresh token type=${claims?.typ} exp=${tokenExp}`);
            throw error;
        }
    }

    /**
     * Volvo validates the vcc-api-key header before the access token and
     * answers 401 for an invalid/missing key or an inactive application.
     * Refreshing the token cannot fix that, so only refresh on 401s that are
     * not about the API key - otherwise the user gets a misleading
     * "Token refresh failed" instead of Volvo's actual reason.
     */
    async onShouldRefreshToken(response) {
        if (response.status !== 401) {
            return false;
        }

        try {
            const body = await response.clone().json();
            if (VolvoOAuth2Client.isApiKeyError(body?.error?.message)) {
                this.log(`VCC API key rejected by Volvo: ${body.error.message}`);
                return false;
            }
        } catch (_) {
            // Body not JSON - treat as a regular token problem
        }

        return true;
    }

    static isApiKeyError(message) {
        return typeof message === 'string' && /VCC-API-KEY/i.test(message);
    }

    /**
     * Handle non-OK responses with Volvo-specific error format
     */
    async onHandleNotOK({ body, status }) {
        this.debug('onHandleNotOK called with body:', JSON.stringify(body, null, 2));

        // Extract meaningful error message from Volvo's error format
        let errorMessage = 'Unknown error';
        if (body.error) {
            if (body.error.description) {
                errorMessage = body.error.description;
            } else if (body.error.message) {
                errorMessage = body.error.message;
            } else if (typeof body.error === 'string') {
                errorMessage = body.error;
            }
        }

        // Leave a breadcrumb (no PII, no VIN) so a later captured event carries
        // the trail of API failures that preceded it. Not raised as an issue -
        // API errors are far too frequent/transient to be useful individually.
        logger.addBreadcrumb({
            category: 'api',
            level: 'warning',
            message: `Volvo API error: ${errorMessage}`,
            data: { status: status || null }
        });

        if (status === 401 && VolvoOAuth2Client.isApiKeyError(errorMessage)) {
            const rejectedKey = this.homey.settings.get('vcc_api_key');
            if (rejectedKey !== this.#rejectedApiKey) {
                this.#rejectedApiKey = rejectedKey;
                logger.reportInvalidApiKey(errorMessage);
                this.emit('apiKeyRejected', errorMessage);
            }
            throw VolvoOAuth2Client.#apiKeyRejectedError(errorMessage);
        }

        throw new OAuth2Error(errorMessage);
    }

    /**
     * Add VCC API Key header to all API requests
     */
    async onBuildRequest({ method, path, query, json, body, headers }) {
        const result = await super.onBuildRequest({ method, path, query, json, body, headers });

        // Add VCC API Key header required by Volvo's API
        const vccApiKey = this.homey.settings.get('vcc_api_key');
        if (vccApiKey && vccApiKey === this.#rejectedApiKey) {
            throw VolvoOAuth2Client.#apiKeyRejectedError('Volvo rejected this VCC API key.');
        }

        if (vccApiKey) {
            result.opts.headers['vcc-api-key'] = vccApiKey;
        } else {
            this.log('Warning: VCC API Key not found in app settings');
            logger.reportMissingApiKey();
        }

        return result;
    }

    /*
     * Volvo Connected Vehicle API Methods
     */

    async getVehicles() {
        return this.get({
            path: '/connected-vehicle/v2/vehicles'
        });
    }

    async getVehicleInfo(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}`
        });
    }

    async getWindowState(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/windows`
        });
    }

    async getDoorState(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/doors`
        });
    }

    async getOdometerState(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/odometer`
        });
    }

    async getTyreState(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/tyres`
        });
    }

    async getEngineState(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/engine-status`
        });
    }

    async getFuelBatteryState(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/fuel`
        });
    }

    async getEnergyCapabilities(vin) {
        return this.get({
            path: `/energy/v2/vehicles/${vin}/capabilities`
        });
    }

    async getEnergyState(vin) {
        return this.get({
            path: `/energy/v2/vehicles/${vin}/state`
        });
    }

    async getVehicleDiagnostic(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/diagnostics`
        });
    }

    async getVehicleWarnings(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/warnings`
        });
    }

    async getVehicleStatistics(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/statistics`
        });
    }

    async listAvailableCommands(vin) {
        return this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands`
        });
    }

    async isVehicleAccessibleForCommands(vin) {
        const result = await this.get({
            path: `/connected-vehicle/v2/vehicles/${vin}/command-accessibility`
        });
        return result.data.availabilityStatus.value === 'AVAILABLE';
    }

    async getVehicleLocation(vin) {
        return this.get({
            path: `/location/v1/vehicles/${vin}/location`
        });
    }

    /*
     * Vehicle Command Methods
     */

    async lock(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/lock`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async lockReducedGuard(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/lock-reduced-guard`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async unlock(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/unlock`,
            json: { unlockDuration: 120 }
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async startClimatization(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/climatization-start`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async stopClimatization(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/climatization-stop`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async flash(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/flash`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async honk(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/honk`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async honkAndFlash(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/honk-flash`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async startEngine(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/engine-start`,
            json: { runtimeMinutes: 15 }
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    async stopEngine(vin) {
        const result = await this.post({
            path: `/connected-vehicle/v2/vehicles/${vin}/commands/engine-stop`,
            json: {}
        });
        if (this.#isInvokeStatusOk(result)) {
            return true;
        }
        throw new Error(`Command returned status '${result.data.invokeStatus}'`);
    }

    /**
     * Check if command invoke status indicates success
     * @private
     */
    #isInvokeStatusOk(result) {
        const status = result?.data?.invokeStatus || 'unknown';
        return ['COMPLETED', 'RUNNING', 'DELIVERED', 'WAITING'].includes(status);
    }

}

module.exports = VolvoOAuth2Client;
