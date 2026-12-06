// SPDX-License-Identifier: MIT
'use strict';
// Error type shared by every provider client (API_COMPATIBILITY §6).
// Messages never contain secrets: callers pass redacted URLs only (url_util.redactUrl).

/**
 * Error codes:
 *  CONFIG        bad or missing configuration (no request was sent)
 *  AUTH          401 / invalid key or credentials (do not retry)
 *  TIMEOUT       request or overall deadline exceeded
 *  CANCELED      caller cancelled
 *  TOO_BIG       response larger than maxBytes
 *  NETWORK       connection-level failure
 *  HTTP          unexpected HTTP status (err.status) or protocol error
 *  BAD_JSON      body is not valid JSON
 *  BAD_RESPONSE  valid JSON of the wrong shape
 *  REDIRECT      redirect to another origin (refused: credentials never leave their origin)
 *  UNSUPPORTED   server is not a supported version/kind (e.g. TorrServer not MatriX)
 *  NOT_OWNED     refusing to touch a torrent CINEDRIVE did not add
 *  NOT_FOUND     404 where the caller asked for a hard result
 *  RATE_LIMITED  429 after all retries
 *  CONSENT_REQUIRED  the action would send a secret to another host; needs the user's explicit consent (ADR-0016)
 * @typedef {'CONFIG'|'AUTH'|'TIMEOUT'|'CANCELED'|'TOO_BIG'|'NETWORK'|'HTTP'|'BAD_JSON'|'BAD_RESPONSE'|'REDIRECT'|'UNSUPPORTED'|'NOT_OWNED'|'NOT_FOUND'|'RATE_LIMITED'|'CONSENT_REQUIRED'} ProviderErrorCode
 */

const CODES = ['CONFIG', 'AUTH', 'TIMEOUT', 'CANCELED', 'TOO_BIG', 'NETWORK', 'HTTP', 'BAD_JSON',
    'BAD_RESPONSE', 'REDIRECT', 'UNSUPPORTED', 'NOT_OWNED', 'NOT_FOUND', 'RATE_LIMITED', 'CONSENT_REQUIRED'];

class ProviderError extends Error {
    /**
     * @param {ProviderErrorCode} code
     * @param {string} message  must not contain secrets
     * @param {{status?: number, providerId?: string, cause?: *, tls?: boolean, dns?: boolean}} [info]
     */
    constructor(code, message, info) {
        super(message);
        this.name = 'ProviderError';
        this.code = CODES.indexOf(code) >= 0 ? code : 'HTTP';
        this.status = info && typeof info.status === 'number' ? info.status : null;
        this.providerId = info && info.providerId ? info.providerId : null;
        // `cause` is kept only as a code string so no transport object (which may hold headers) leaks:
        // the low-level code (ENOTFOUND, CERT_HAS_EXPIRED, ...) when the transport gave one, else the
        // transport's own code (ENET, ETIMEDOUT, ...). Only plain codes pass (causeCodeOf).
        this.causeCode = causeCodeOf(info && info.cause);
        this.tls = !!(info && (info.tls || (info.cause && info.cause.tls === true)));
        this.dns = !this.tls && !!(info && (info.dns || (info.cause && info.cause.dns === true)));
    }
}

const CODE_RE = /^[A-Z0-9_]{1,40}$/;

/** A transport error's low-level code if it is a plain code, else its own code, else null. */
function causeCodeOf(err) {
    if (!err) return null;
    if (typeof err.cause === 'string' && CODE_RE.test(err.cause)) return err.cause;
    if (err.code !== undefined && err.code !== null && CODE_RE.test(String(err.code))) return String(err.code);
    return null;
}

// Transport contract (packages/networking/http.js): err.code in ETIMEDOUT, ECANCELED, ETOOBIG, ENET, EHTTP.
const TRANSPORT_MAP = { ETIMEDOUT: 'TIMEOUT', ECANCELED: 'CANCELED', ETOOBIG: 'TOO_BIG', ENET: 'NETWORK', EHTTP: 'HTTP' };

/**
 * Maps a transport rejection to a ProviderError.
 * @param {*} err @param {string} where redacted URL or label @param {string} [providerId]
 * @returns {ProviderError}
 */
function fromTransport(err, where, providerId) {
    if (err instanceof ProviderError) return err;
    const code = (err && TRANSPORT_MAP[err.code]) || 'NETWORK';
    const words = { TIMEOUT: 'timed out', CANCELED: 'cancelled', TOO_BIG: 'response too large', NETWORK: 'network error', HTTP: 'protocol error' };
    return new ProviderError(code, words[code] + ': ' + where, { providerId: providerId, cause: err });
}

/** Errors after which a configured backup provider is tried (everything except a user cancel). */
function isFailoverWorthy(err) {
    return !(err && err.code === 'CANCELED');
}

module.exports = { ProviderError: ProviderError, fromTransport: fromTransport, isFailoverWorthy: isFailoverWorthy, causeCodeOf: causeCodeOf, CODES: CODES };
