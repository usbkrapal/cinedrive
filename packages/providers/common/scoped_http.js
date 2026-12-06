// SPDX-License-Identifier: MIT
'use strict';
// A provider's view of the network: one configured origin, its credentials, a timeout and a size
// cap (ARCHITECTURE §2 "Providers have no I/O of their own"). It wraps the injected transport
//
//   http.request({method, url, headers, body, timeoutMs, maxBytes, signal})
//     → Promise<{status, headers, body: Buffer}>  or rejects with err.code in
//       ETIMEDOUT | ECANCELED | ETOOBIG | ENET | EHTTP        (packages/networking/http.js)
//
// and adds: credential placement, same-origin redirect following (cross-origin redirects are
// refused so credentials never reach another origin), JSON parsing, error mapping and logging with
// redacted URLs only. The transport is asked not to follow redirects (`followRedirects: false`, an
// option of packages/networking/http.js); if it does anyway, a final `res.url` on another origin is refused.
const { ProviderError, fromTransport } = require('./provider_errors');
const U = require('./url_util');

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024; // JSON ≤ 8 MiB (ARCHITECTURE §9.4)
const MAX_REDIRECTS = 3;

/**
 * @typedef {{type: 'none'}|{type: 'query', name: string, value: string}|{type: 'header', name: string, value: string}
 *          |{type: 'basic', user: string, pass: string}|{type: 'bearer', value: string}} AuthSpec
 * @typedef {{request: function(Object): Promise<{status: number, headers: Object, body: Buffer}>}} HttpTransport
 * @typedef {function(string, string, Object=): void} LogFn  (level, message, fields) — receives redacted data only
 */

/**
 * @param {{http: HttpTransport, baseUrl: string, auth?: AuthSpec, providerId?: string, userAgent?: string,
 *          timeoutMs?: number, maxBytes?: number, log?: LogFn}} cfg  baseUrl must already be normalized
 */
function createScopedHttp(cfg) {
    if (!cfg || !cfg.http || typeof cfg.http.request !== 'function') throw new ProviderError('CONFIG', 'no http transport');
    const base = cfg.baseUrl;
    const origin = U.originOf(base);
    if (!origin) throw new ProviderError('CONFIG', 'invalid base URL');
    const auth = cfg.auth || { type: 'none' };
    const providerId = cfg.providerId || null;
    const log = typeof cfg.log === 'function' ? cfg.log : function () {};
    const userAgent = cfg.userAgent || 'CINEDRIVE';

    function authHeaders() {
        if (auth.type === 'header' && auth.value) { const h = {}; h[auth.name] = auth.value; return h; }
        if (auth.type === 'basic' && (auth.user || auth.pass)) {
            return { Authorization: 'Basic ' + Buffer.from(String(auth.user || '') + ':' + String(auth.pass || ''), 'utf8').toString('base64') };
        }
        if (auth.type === 'bearer' && auth.value) return { Authorization: 'Bearer ' + auth.value };
        return {};
    }

    // Removes secrets from server-provided text before it is kept in an error: our own credential
    // values, any per-request secrets (e.g. a proxy link we sent), and every well-known secret
    // pattern (`apikey=…`, `jackett_apikey=…`, Basic/Bearer tokens, URL userinfo), because a server
    // may echo a URL that belongs to another service (TorrServer quoting a Jackett link).
    function scrub(text, extra) {
        return U.scrubSecrets(text, [auth.value, auth.pass].concat(extra || []));
    }

    function authQuery() {
        if (auth.type === 'query' && auth.value) { const q = {}; q[auth.name] = auth.value; return q; }
        return null;
    }

    /**
     * @param {{method?: string, path: string, query?: Object, headers?: Object, json?: *, body?: string|Buffer,
     *          timeoutMs?: number, maxBytes?: number, signal?: *, expect?: 'json'|'text'|'buffer'|'none',
     *          okStatus?: number[], secrets?: string[]}} req  `secrets`: extra literal values to redact from error text
     * @returns {Promise<{status: number, headers: Object, data: *, url: string}>}
     */
    async function request(req) {
        const method = (req.method || 'GET').toUpperCase();
        // credentials in the query go first so the URL shape is stable for tests and caches
        const q = {};
        const aq = authQuery();
        if (aq) Object.keys(aq).forEach(k => { q[k] = aq[k]; });
        if (req.query) Object.keys(req.query).forEach(k => { q[k] = req.query[k]; });
        let target = U.buildUrl(base, req.path, q);
        const headers = { 'User-Agent': userAgent, Accept: req.expect === 'text' ? 'text/plain, */*' : 'application/json' };
        const ah = authHeaders();
        Object.keys(ah).forEach(k => { headers[k] = ah[k]; });
        if (req.headers) Object.keys(req.headers).forEach(k => { headers[k] = req.headers[k]; });
        let body = req.body;
        if (req.json !== undefined) {
            body = JSON.stringify(req.json);
            headers['Content-Type'] = 'application/json';
        }
        const okStatus = req.okStatus || [];
        let curMethod = method, curBody = body;
        for (let hop = 0; ; hop++) {
            const started = Date.now();
            let res;
            try {
                res = await cfg.http.request({
                    method: curMethod, url: target, headers: headers, body: curBody,
                    timeoutMs: req.timeoutMs || cfg.timeoutMs || 15000,
                    maxBytes: req.maxBytes || cfg.maxBytes || DEFAULT_MAX_BYTES,
                    signal: req.signal,
                    // Extra option understood by packages/networking/http.js: we apply our own
                    // (stricter) redirect policy below. A transport that ignores it and follows
                    // redirects itself is caught by the final-URL origin check.
                    followRedirects: false
                });
            } catch (err) {
                const pe = fromTransport(err, curMethod + ' ' + U.redactUrl(target), providerId);
                const f = { provider: providerId, url: U.redactUrl(target), code: pe.code, ms: Date.now() - started };
                if (pe.causeCode) f.cause = pe.causeCode;
                if (pe.tls) f.tls = true;
                if (pe.dns) f.dns = true;
                log('warn', 'provider request failed', f);
                throw pe;
            }
            const status = res.status | 0;
            if (typeof res.url === 'string' && res.url && !U.sameOrigin(res.url, origin + '/')) {
                throw new ProviderError('REDIRECT', 'response came from another origin (' + U.redactUrl(res.url) + '); refused', { status: status, providerId: providerId });
            }
            log('debug', 'provider request', { provider: providerId, method: curMethod, url: U.redactUrl(target), status: status, ms: Date.now() - started });
            if (status >= 300 && status < 400 && status !== 304) {
                const loc = headerValue(res.headers, 'location');
                const next = loc ? U.resolveLocation(loc, target) : null;
                if (!next) throw new ProviderError('HTTP', 'redirect without a valid Location: ' + U.redactUrl(target), { status: status, providerId: providerId });
                if (!U.sameOrigin(next, origin + '/')) {
                    throw new ProviderError('REDIRECT', 'server redirected to another origin (' + U.redactUrl(next) +
                        '); credentials are not forwarded. Configure that address directly.', { status: status, providerId: providerId });
                }
                if (hop + 1 > MAX_REDIRECTS) throw new ProviderError('HTTP', 'too many redirects: ' + U.redactUrl(target), { status: status, providerId: providerId });
                if (status === 301 || status === 302 || status === 303) {
                    if (curMethod !== 'GET' && curMethod !== 'HEAD') { curMethod = 'GET'; curBody = undefined; delete headers['Content-Type']; }
                }
                target = next;
                continue;
            }
            if (status === 401) {
                throw new ProviderError('AUTH', 'authentication failed (401): ' + U.redactUrl(target), { status: 401, providerId: providerId });
            }
            const ok = (status >= 200 && status < 300) || okStatus.indexOf(status) >= 0;
            const buf = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body == null ? '' : String(res.body));
            if (!ok) {
                const e = new ProviderError('HTTP', 'HTTP ' + status + ': ' + U.redactUrl(target), { status: status, providerId: providerId });
                e.bodyText = safeSnippet(buf, t => scrub(t, req.secrets));
                throw e;
            }
            let data = null;
            const expect = req.expect || 'json';
            if (expect === 'text') data = buf.toString('utf8');
            else if (expect === 'buffer') data = buf;
            else if (expect === 'json') {
                if (buf.length === 0) data = null;
                else {
                    try { data = JSON.parse(buf.toString('utf8')); } catch (e) {
                        throw new ProviderError('BAD_JSON', 'response is not valid JSON: ' + U.redactUrl(target), { status: status, providerId: providerId });
                    }
                }
            }
            return { status: status, headers: res.headers || {}, data: data, url: target };
        }
    }

    return {
        request: request,
        baseUrl: base,
        origin: origin,
        /** Credential headers for this origin (e.g. for the player's stream request). Never log them. */
        authHeaders: authHeaders
    };
}

function headerValue(headers, name) {
    if (!headers) return null;
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === name) {
            const v = headers[keys[i]];
            return Array.isArray(v) ? v[0] : v;
        }
    }
    return null;
}

// Short printable server message for errors (no control characters, ≤ 200 chars). `filter` (the
// secret scrubber) runs before the cut so a secret is never split and half-kept.
function safeSnippet(buf, filter) {
    let s = buf.slice(0, 4096).toString('utf8').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (typeof filter === 'function') s = filter(s);
    return s.length > 200 ? s.slice(0, 200) : s;
}

module.exports = { createScopedHttp: createScopedHttp, headerValue: headerValue, safeSnippet: safeSnippet, DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES };
