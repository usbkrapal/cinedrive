// SPDX-License-Identifier: MIT
'use strict';
// URL helpers: base URL validation (ARCHITECTURE §9.4), query building, origin checks and redaction
// (logs show host + path only, never query or userinfo: ARCHITECTURE §9.2).
const url = require('url');
const { ProviderError } = require('./provider_errors');

const MAX_URL = 2048;
// Query keys whose values are secrets in any of the supported APIs (Jackett `apikey`/`passkey`/
// `jackett_apikey`, Prowlarr proxy `apikey`, TMDB `api_key`).
const SECRET_QUERY_KEYS = ['apikey', 'api_key', 'passkey', 'jackett_apikey', 'token', 'access_token', 'password', 'pass'];

/**
 * Validates a user-entered base URL. Returns it normalized without a trailing slash.
 * Rules: http/https only (https only when requireHttps), no userinfo (credentials have their own
 * fields), no query or fragment, at most 2048 characters.
 * @param {string} input @param {{requireHttps?: boolean, label?: string}} [opts] @returns {string}
 */
function normalizeBaseUrl(input, opts) {
    const label = (opts && opts.label) || 'base URL';
    if (typeof input !== 'string' || !input.trim()) throw new ProviderError('CONFIG', label + ' is empty');
    const s = input.trim();
    if (s.length > MAX_URL) throw new ProviderError('CONFIG', label + ' is too long');
    let u;
    try { u = new url.URL(s); } catch (e) { throw new ProviderError('CONFIG', label + ' is not a valid URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ProviderError('CONFIG', label + ' must use http or https');
    if (opts && opts.requireHttps && u.protocol !== 'https:') throw new ProviderError('CONFIG', label + ' must use https');
    if (u.username || u.password) throw new ProviderError('CONFIG', label + ' must not contain a login or password; use the credential fields');
    if (u.search || u.hash) throw new ProviderError('CONFIG', label + ' must not contain a query or fragment');
    return u.origin + u.pathname.replace(/\/+$/, '');
}

/**
 * Builds base + path + query. Array values repeat the key (`categories=1&categories=2`).
 * null/undefined/'' values are skipped. Keys are emitted in insertion order.
 * @param {string} base normalized base URL @param {string} pathPart starts with '/'
 * @param {Object<string, *>} [query] @returns {string}
 */
function buildUrl(base, pathPart, query) {
    let out = base + pathPart;
    const parts = [];
    if (query) {
        Object.keys(query).forEach(k => {
            const v = query[k];
            const list = Array.isArray(v) ? v : [v];
            list.forEach(item => {
                if (item === null || item === undefined || item === '') return;
                parts.push(encodeKey(k) + '=' + encodeURIComponent(String(item)));
            });
        });
    }
    if (parts.length) out += (out.indexOf('?') >= 0 ? '&' : '?') + parts.join('&');
    return out;
}

// Keeps `[]` readable in keys such as Jackett's `Category[]` (servers accept both forms).
function encodeKey(k) { return encodeURIComponent(k).replace(/%5B/g, '[').replace(/%5D/g, ']'); }

/** @param {string} u @returns {string|null} scheme://host[:port] lowercased, or null */
function originOf(u) {
    try { return new url.URL(u).origin.toLowerCase(); } catch (e) { return null; }
}

/** @returns {boolean} true when both URLs parse and share scheme, host and port */
function sameOrigin(a, b) {
    const oa = originOf(a), ob = originOf(b);
    return !!oa && oa === ob;
}

/**
 * Host + path only, for logs and error messages. No userinfo, no query, no fragment.
 * Long paths are shortened; magnet links become "magnet:<redacted>".
 * @param {string} u @returns {string}
 */
function redactUrl(u) {
    if (typeof u !== 'string') return '<none>';
    if (/^magnet:/i.test(u)) return 'magnet:<redacted>';
    try {
        const p = new url.URL(u);
        let pathPart = p.pathname;
        if (pathPart.length > 120) pathPart = pathPart.slice(0, 117) + '...';
        return p.protocol + '//' + p.host + pathPart + (p.search ? '?<redacted>' : '');
    } catch (e) {
        return '<invalid url>';
    }
}

/**
 * Removes secret query parameters (for stable source ids of proxy URLs). Keeps the rest.
 * @param {string} u @returns {string}
 */
function stripSecretParams(u) {
    try {
        const p = new url.URL(u);
        p.username = '';
        p.password = '';
        const keys = [];
        p.searchParams.forEach((v, k) => { keys.push(k); });
        keys.forEach(k => { if (SECRET_QUERY_KEYS.indexOf(k.toLowerCase()) >= 0) p.searchParams.delete(k); });
        p.hash = '';
        return p.toString();
    } catch (e) {
        return '';
    }
}

/** @returns {boolean} true when the URL carries a secret query parameter or userinfo (e.g. a Jackett/Prowlarr proxy link) */
function hasSecretParams(u) {
    if (typeof u !== 'string') return false;
    try {
        const p = new url.URL(u);
        if (p.username || p.password) return true;
        let found = false;
        p.searchParams.forEach((v, k) => { if (v && SECRET_QUERY_KEYS.indexOf(k.toLowerCase()) >= 0) found = true; });
        return found;
    } catch (e) {
        return false;
    }
}

// `key=value` / `"key":"value"` pairs for every secret key, Basic/Bearer tokens and URL userinfo.
const SECRET_PAIR_RE = new RegExp('((?:' + SECRET_QUERY_KEYS.join('|') + ')(?:\\\\?["\']?)\\s*[=:]\\s*(?:\\\\?["\'])?)[^&\\s"\'\\\\,;<>)}]+', 'gi');
const AUTH_TOKEN_RE = /\b(Basic|Bearer)\s+[A-Za-z0-9._~+\/=-]{4,}/gi;
const USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s\/@"'<>]+@/gi;

/**
 * Removes secrets from free text a server sent back (error messages may echo URLs we or another
 * service sent, e.g. a Jackett proxy link with its key that TorrServer failed to fetch).
 * Redacts: values of every SECRET_QUERY_KEYS key, Basic/Bearer tokens, URL userinfo and each
 * literal value in `extra` (≥ 4 characters, plus its URL-encoded form).
 * @param {string} text @param {Array<string|null|undefined>} [extra] @returns {string}
 */
function scrubSecrets(text, extra) {
    if (typeof text !== 'string' || !text) return text === undefined || text === null ? '' : String(text);
    let out = text;
    (extra || []).forEach(s => {
        if (typeof s !== 'string' || s.length < 4) return;
        [s, encodeURIComponent(s)].forEach(v => { out = out.split(v).join('<redacted>'); });
    });
    out = out.replace(SECRET_PAIR_RE, '$1<redacted>');
    out = out.replace(AUTH_TOKEN_RE, '$1 <redacted>');
    out = out.replace(USERINFO_RE, '$1<redacted>@');
    return out;
}

/** @param {string} location @param {string} current @returns {string|null} absolute URL */
function resolveLocation(location, current) {
    try { return new url.URL(location, current).toString(); } catch (e) { return null; }
}

module.exports = { normalizeBaseUrl: normalizeBaseUrl, buildUrl: buildUrl, originOf: originOf, sameOrigin: sameOrigin,
    redactUrl: redactUrl, stripSecretParams: stripSecretParams, hasSecretParams: hasSecretParams, scrubSecrets: scrubSecrets, resolveLocation: resolveLocation,
    SECRET_QUERY_KEYS: SECRET_QUERY_KEYS, MAX_URL: MAX_URL };
