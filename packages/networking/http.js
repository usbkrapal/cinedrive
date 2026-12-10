// SPDX-License-Identifier: MIT
'use strict';
// HTTP(S) client for Core (TMDB, parsers, TorrServer control). Node 8 compatible, builtins only.
//
// Contract used by providers (do not change without updating them):
//
//   request(opts) -> Promise<{status, headers, body: Buffer, url}>
//     opts: {method, url, headers, body, timeoutMs, maxBytes, signal}
//     - Resolves for ANY HTTP status (providers map 401/403/... themselves, API_COMPATIBILITY §6).
//     - Rejects with err.code in:
//         ETIMEDOUT  the whole request (all redirects + body) took longer than timeoutMs
//         ECANCELED  opts.signal aborted
//         ETOOBIG    the body (after decompression) exceeds maxBytes
//         ENET       connection failed/reset, DNS, TLS verification failed. Extra fields:
//                    err.cause  the low-level code when it is a plain code (/^[A-Z0-9_]{1,40}$/:
//                               ENOTFOUND, EAI_AGAIN, ETIMEOUT, ECONNREFUSED, ECONNRESET,
//                               EHOSTUNREACH, CERT_HAS_EXPIRED, UNABLE_TO_VERIFY_LEAF_SIGNATURE, ...)
//                    err.tls    true for certificate / TLS handshake failures (judged from the
//                               error's code, never from the host name)
//                    err.dns    true when the name could not be resolved (lookup failed)
//         EHTTP      invalid options or URL, malformed response, bad redirect, too many redirects,
//                    https->http redirect, unsupported content encoding
//       Error messages name the origin only (scheme://host:port), never paths, queries or headers.
//     - `url` in the result is the final URL after redirects (it may carry the caller's query).
//
//   More options (all optional):
//     followRedirects (true), maxRedirects (5), ca (extra trust anchors for self-hosted servers;
//     verification stays on), sensitiveHeaders (extra header names to drop on cross-origin
//     redirects; an array of strings, else EHTTP), decompress (true: asks for gzip/deflate and decodes), agent (a keep-alive pool: `agents.alt` for TMDB with another DNS, tmdb_dns.js; else tests only),
//     lookup (a dns.lookup-compatible function; default: the mgu-uplink lease resolver of
//     ./uplink_dns.js, which falls back to the system resolver when there is no lease).
//     `body` may be a string, a Buffer or a plain object/array (sent as JSON).
//     rejectUnauthorized:false is refused (EHTTP): TLS verification is always on.
//
//   stream(opts) -> Promise<{status, headers, body: Readable, range, url}>   (GET with Range)
//     opts: {url, headers, start, end, timeoutMs (until headers, 15000), idleTimeoutMs (30000),
//            maxBytes (no cap), signal, ca, maxRedirects, secureProtocol}
//     - Sends `Range: bytes=start-[end]` when start > 0 or end is given; asks for identity encoding.
//     - 206: Content-Range must match the requested start (else EHTTP); range = {start, end, total}
//       (total null when "*"). 200 is accepted only when start is 0; range = {start:0, end, total}.
//     - Any other status resolves with the body stream (caller reads or destroys it).
//     - https: `tls` = {protocol ('TLSv1.2' | 'TLSv1.3' ...), cipher (OpenSSL name), resumed (session
//       reused)} of the connection that answered (diagnostics, ADR-0034). secureProtocol
//       'TLSv1_2_method' (the only value accepted, else EHTTP) pins TLS 1.2 (setting torrserver.tls12).
//     - The body stream errors with ETIMEDOUT when no data arrives for idleTimeoutMs while it is
//       flowing, ECANCELED on abort, ETOOBIG past maxBytes, ENET on a broken connection
//       (the error is also kept in body.failed; no 'end' follows it).
//
//   requestWithRetry(opts, retryOpts) -> like request(); retries only idempotent methods (GET,
//     HEAD, OPTIONS, PUT, DELETE, TRACE) or when opts.idempotent === true, on ENET (not TLS, not
//     ENOTFOUND), ETIMEDOUT and
//     statuses 408, 429, 500, 502, 503, 504, with exponential backoff + full jitter; Retry-After
//     is honoured: 0 retries at once, a value above retryOpts.maxMs is not retried (the 429/503
//     response is returned to the caller). retryOpts: retries (2), baseMs (500), maxMs (10000).
//
//   createHttpClient({concurrency, ratePerSec, maxQueue, retry, defaults}) -> {request, stream}
//     every attempt goes through one limiter; `defaults` (headers, timeoutMs, maxBytes, ca) are
//     merged under each call's options. A call with `retry: false` makes one attempt only.
//
//   Redirects: 301/302/303/307/308 are followed. 303 (and 301/302 after POST) become GET without a
//   body. When the origin changes, Authorization, Proxy-Authorization, Cookie, X-Api-Key (plus
//   sensitiveHeaders) are dropped and api_key/apikey/passkey/jackett_apikey/token/access_token
//   query parameters are removed from the new URL; a caller-set Host header is dropped. Userinfo in a Location is removed.
//
//   Keep-alive agents are shared (agents.http, agents.https); destroyAgents() closes idle sockets.
//   Names are resolved through the uplink lease (uplink_dns.js; the car's own resolver answers no
//   internet names); TLS still verifies the certificate against the host name (servername). When
//   the lease changes (another Wi-Fi / hotspot), idle keep-alive sockets are closed.
//   HTTPS asks for ecdhCurve 'auto' (Node 8's default offers only P-256).

const http = require('http'), https = require('https'), zlib = require('zlib');
const Transform = require('stream').Transform;
const URL = require('url').URL;
const { onAbort, isSignal } = require('./cancel_token');
const { retry, parseRetryAfter } = require('./backoff');
const { createLimiter } = require('./limiter');
const { defaultUplinkDns } = require('./uplink_dns');

const MiB = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_BYTES = 8 * MiB;          // ARCHITECTURE §9.4: JSON ≤ 8 MiB
const MAX_MAX_BYTES = 64 * MiB;
const MAX_URL = 8192;
const FREE_SOCKET_IDLE_MS = 15000;
const USER_AGENT = 'cinedrive';
const REDIRECTS = { 301: 1, 302: 1, 303: 1, 307: 1, 308: 1 };
const IDEMPOTENT = { GET: 1, HEAD: 1, OPTIONS: 1, PUT: 1, DELETE: 1, TRACE: 1 };
const RETRY_STATUS = { 408: 1, 429: 1, 500: 1, 502: 1, 503: 1, 504: 1 };
const SENSITIVE_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key'];
const SENSITIVE_PARAMS = ['api_key', 'apikey', 'passkey', 'jackett_apikey', 'token', 'access_token'];

function makeAgents() {
    const httpsAgent = () => new https.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: 8, maxFreeSockets: 4, rejectUnauthorized: true });
    const a = {
        http: new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: 8, maxFreeSockets: 4 }),
        https: httpsAgent(),
        alt: httpsAgent()            // sockets to addresses another resolver gave; never mixed with `https`
    };
    // Idle keep-alive sockets: close after a while, never keep the process alive.
    [a.http, a.https, a.alt].forEach(agent => agent.on('free', socket => {
        socket.__cinedriveFree = true;
        if (!socket.__cinedriveIdle) {
            socket.__cinedriveIdle = true;
            socket.on('timeout', () => { if (socket.__cinedriveFree) socket.destroy(); });
        }
        socket.setTimeout(FREE_SOCKET_IDLE_MS);
        if (socket.unref) socket.unref();
    }));
    return a;
}
const agents = makeAgents();

function destroyAgents() { agents.http.destroy(); agents.https.destroy(); agents.alt.destroy(); }

/** Closes idle keep-alive sockets only (in-use sockets finish or fail on their own). */
function closeIdleSockets() {
    [agents.http, agents.https, agents.alt].forEach(agent => {
        const free = agent.freeSockets || {};
        Object.keys(free).forEach(name => (free[name] || []).slice().forEach(s => { try { s.destroy(); } catch (e) { /* ignore */ } }));
    });
}

let uplink = null;
function defaultLookup() {
    if (!uplink) uplink = defaultUplinkDns({ onLeaseChange: closeIdleSockets });
    return uplink.lookup;
}
/** The shared resolver's status for diagnostics (no addresses). */
function dnsStatus() {
    defaultLookup();
    return uplink.status();
}

function httpError(code, message, extra) {
    const e = new Error(message);
    e.code = code;
    if (extra) Object.keys(extra).forEach(k => { e[k] = extra[k]; });
    return e;
}
function originOf(u) { return u ? u.protocol + '//' + u.host : '(no url)'; }

const TLS_CODE = /^(CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|ERR_TLS|ERR_SSL|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH|EPROTO$)/;
const DNS_CODE = { ENOTFOUND: 1, EAI_AGAIN: 1, EAI_FAIL: 1, EAI_NONAME: 1, ENODATA: 1, ESERVFAIL: 1, EREFUSED: 1, ETIMEOUT: 1, EBADNAME: 1, ENONAME: 1 };
const DNS_SYSCALL = { getaddrinfo: 1, queryA: 1 };

/**
 * Transport failure -> ENET with {cause, tls, dns}. TLS is judged from the error's code; only an
 * error without a code is judged by its message, with the host name removed first (a host such
 * as "tls.example" or "ssl-proxy.lan" must not look like a certificate problem).
 */
function netError(e, u) {
    const raw = e && e.code ? String(e.code) : '';
    let cause = /^[A-Z0-9_]{1,40}$/.test(raw) ? raw : '';
    let tls = false;
    if (cause) tls = TLS_CODE.test(cause);
    else {
        let msg = e && e.message ? String(e.message) : '';
        const host = u && u.hostname ? u.hostname.replace(/^\[|\]$/g, '') : '';
        if (host) msg = msg.split(host).join(' ');
        msg = msg.replace(/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d+)?/g, ' ');     // any other name or address
        if (/altnames/i.test(msg)) { tls = true; cause = 'ERR_TLS_CERT_ALTNAME_INVALID'; }
        else if (/certificate|\bSSL\b|\bTLS\b|handshake/i.test(msg)) { tls = true; cause = 'TLS'; }
    }
    const isDns = !tls && !!(e && (DNS_SYSCALL[e.syscall] || e.dnsSource || DNS_CODE[cause]));
    const what = tls ? 'TLS verification failed' : isDns ? 'name lookup failed' : 'network error';
    return httpError('ENET', what + ' (' + originOf(u) + (cause ? ', ' + cause : '') + ')',
        { cause: cause || undefined, tls: tls, dns: isDns });
}

function parseUrl(value, label) {
    if (typeof value !== 'string' || !value || value.length > MAX_URL) throw httpError('EHTTP', label + ': missing or too long');
    let u;
    try { u = new URL(value); } catch (e) { throw httpError('EHTTP', label + ': not a valid URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpError('EHTTP', label + ': only http and https are allowed');
    if (u.username || u.password) throw httpError('EHTTP', label + ': credentials in the URL are not allowed (use headers)');
    if (!u.hostname) throw httpError('EHTTP', label + ': no host');
    return u;
}

function lowerHeaders(h) {
    const out = {};
    if (h === undefined || h === null) return out;
    if (typeof h !== 'object' || Array.isArray(h)) throw httpError('EHTTP', 'headers must be an object');
    Object.keys(h).forEach(k => {
        const v = h[k];
        if (v === undefined || v === null) return;
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k)) throw httpError('EHTTP', 'invalid header name');
        const s = Array.isArray(v) ? v.map(String) : String(v);
        const bad = Array.isArray(s) ? s.some(x => /[\r\n\0]/.test(x)) : /[\r\n\0]/.test(s);
        if (bad) throw httpError('EHTTP', 'invalid header value for ' + k.toLowerCase());
        out[k.toLowerCase()] = s;
    });
    return out;
}

function intOpt(v, def, min, max, name) {
    if (v === undefined || v === null) return def;
    if (typeof v !== 'number' || !isFinite(v) || v < min || v > max) throw httpError('EHTTP', name + ' out of range');
    return Math.floor(v);
}

function normalize(opts, kind) {
    if (!opts || typeof opts !== 'object') throw httpError('EHTTP', 'options required');
    if (opts.rejectUnauthorized === false) throw httpError('EHTTP', 'TLS verification cannot be disabled');
    if (opts.lookup !== undefined && opts.lookup !== null && typeof opts.lookup !== 'function') throw httpError('EHTTP', 'lookup must be a function');
    if (opts.signal !== undefined && opts.signal !== null && !isSignal(opts.signal)) throw httpError('EHTTP', 'signal must look like an AbortSignal');
    const o = {
        url: parseUrl(opts.url, 'url'),
        method: String(opts.method || 'GET').toUpperCase(),
        headers: lowerHeaders(opts.headers),
        body: null,
        signal: opts.signal || null,
        followRedirects: opts.followRedirects !== false,
        maxRedirects: intOpt(opts.maxRedirects, 5, 0, 10, 'maxRedirects'),
        ca: opts.ca || null,
        secureProtocol: null,
        agent: opts.agent || null,
        lookup: opts.lookup || null,
        decompress: opts.decompress !== false,
        sensitive: SENSITIVE_HEADERS.slice()
    };
    if (opts.sensitiveHeaders !== undefined && opts.sensitiveHeaders !== null) {
        if (!Array.isArray(opts.sensitiveHeaders) || !opts.sensitiveHeaders.every(x => typeof x === 'string')) throw httpError('EHTTP', 'sensitiveHeaders must be an array of strings');
        opts.sensitiveHeaders.forEach(x => o.sensitive.push(x.toLowerCase()));
    }
    if (opts.secureProtocol !== undefined && opts.secureProtocol !== null) {
        if (opts.secureProtocol !== 'TLSv1_2_method') throw httpError('EHTTP', 'secureProtocol must be TLSv1_2_method');
        o.secureProtocol = opts.secureProtocol;
    }
    if (!/^[A-Z]{1,16}$/.test(o.method)) throw httpError('EHTTP', 'invalid method');
    if (kind === 'stream') {
        if (o.method !== 'GET' && o.method !== 'HEAD') throw httpError('EHTTP', 'stream supports GET and HEAD only');
        o.timeoutMs = intOpt(opts.timeoutMs, 15000, 1, MAX_TIMEOUT_MS, 'timeoutMs');
        o.idleTimeoutMs = intOpt(opts.idleTimeoutMs, 30000, 1, MAX_TIMEOUT_MS, 'idleTimeoutMs');
        o.maxBytes = intOpt(opts.maxBytes, Infinity, 0, Infinity, 'maxBytes');
        o.start = intOpt(opts.start, 0, 0, Number.MAX_SAFE_INTEGER, 'start');
        o.end = opts.end === undefined || opts.end === null ? null : intOpt(opts.end, 0, o.start, Number.MAX_SAFE_INTEGER, 'end');
        if (o.start > 0 || o.end !== null) o.headers.range = 'bytes=' + o.start + '-' + (o.end === null ? '' : o.end);
        o.headers['accept-encoding'] = 'identity';
        o.decompress = false;
    } else {
        o.timeoutMs = intOpt(opts.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, 'timeoutMs');
        o.maxBytes = intOpt(opts.maxBytes, DEFAULT_MAX_BYTES, 0, MAX_MAX_BYTES, 'maxBytes');
        if (o.decompress && !o.headers['accept-encoding']) o.headers['accept-encoding'] = 'gzip, deflate';
        const b = opts.body;
        if (b !== undefined && b !== null) {
            if (o.method === 'GET' || o.method === 'HEAD') throw httpError('EHTTP', 'GET/HEAD cannot have a body');
            if (Buffer.isBuffer(b)) o.body = b;
            else if (typeof b === 'string') o.body = Buffer.from(b, 'utf8');
            else if (typeof b === 'object') {
                o.body = Buffer.from(JSON.stringify(b), 'utf8');
                if (!o.headers['content-type']) o.headers['content-type'] = 'application/json';
            } else throw httpError('EHTTP', 'body must be a string, Buffer or object');
        }
        if (o.body) o.headers['content-length'] = String(o.body.length);
        else if (o.method === 'POST' || o.method === 'PUT' || o.method === 'PATCH') o.headers['content-length'] = '0';
    }
    if (!o.headers['user-agent']) o.headers['user-agent'] = USER_AGENT;
    return o;
}

/** Headers and URL for the next hop of a redirect, or throws EHTTP. */
function redirectTarget(o, u, location, status, method, headers, body) {
    let next;
    try { next = new URL(String(location), u); } catch (e) { throw httpError('EHTTP', 'bad redirect location (' + originOf(u) + ')', { status: status }); }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw httpError('EHTTP', 'redirect to a non-http scheme (' + originOf(u) + ')', { status: status });
    if (u.protocol === 'https:' && next.protocol === 'http:') throw httpError('EHTTP', 'redirect from https to http refused (' + originOf(u) + ')', { status: status });
    next.username = '';
    next.password = '';
    next.hash = '';
    const h = Object.assign({}, headers);
    if (next.origin !== u.origin) {
        o.sensitive.forEach(name => { delete h[name]; });
        delete h.host;      // a caller-set virtual host belongs to the old origin
        SENSITIVE_PARAMS.forEach(p => {
            // URLSearchParams.delete is case-sensitive; check every casing that is present
            const names = [];
            next.searchParams.forEach((v, k) => { if (k.toLowerCase() === p && names.indexOf(k) < 0) names.push(k); });
            names.forEach(k => next.searchParams.delete(k));
        });
    }
    let m = method, b = body;
    if ((status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST')) {
        m = 'GET';
        b = null;
        delete h['content-type'];
        delete h['content-length'];
    }
    return { url: next, method: m, headers: h, body: b };
}

/**
 * Sends the request and follows redirects. Resolves {res, url, method} at the first
 * non-redirect response. The caller owns timers and calls abortState() on failure.
 */
function open(o, state) {
    return new Promise((resolve, reject) => {
        state.reject = reject;
        hop(o.url, o.method, o.headers, o.body, 0);
        function hop(u, method, headers, body, n) {
            if (state.closed) return;
            const isHttps = u.protocol === 'https:';
            const reqOpts = {
                protocol: u.protocol,
                hostname: u.hostname.replace(/^\[|\]$/g, ''),
                port: u.port || (isHttps ? 443 : 80),
                path: (u.pathname || '/') + (u.search || ''),
                method: method,
                headers: headers,
                agent: o.agent || (isHttps ? agents.https : agents.http),
                lookup: o.lookup || defaultLookup()
            };
            if (isHttps) {
                reqOpts.rejectUnauthorized = true;
                reqOpts.ecdhCurve = 'auto';
                if (o.ca) reqOpts.ca = o.ca;
                if (o.secureProtocol) reqOpts.secureProtocol = o.secureProtocol;      // the agent keys its sockets and sessions by it
                if (!/^[\d.]+$|:/.test(reqOpts.hostname)) reqOpts.servername = reqOpts.hostname;
            }
            let req;
            try { req = (isHttps ? https : http).request(reqOpts); } catch (e) { reject(httpError('EHTTP', 'invalid request (' + originOf(u) + ')')); return; }
            state.req = req;
            state.res = null;
            state.url = u;
            req.on('socket', socket => {
                // a reused keep-alive socket: no idle limit while in use (our own timers apply)
                socket.__cinedriveFree = false;
                socket.setTimeout(0);
                if (socket.ref) socket.ref();
            });
            req.on('error', e => reject(state.error || netError(e, u)));
            req.on('response', res => {
                if (state.closed) { res.resume(); return; }
                state.res = res;
                const status = res.statusCode;
                if (REDIRECTS[status] && o.followRedirects && res.headers.location) {
                    res.resume();
                    if (n >= o.maxRedirects) { reject(httpError('EHTTP', 'too many redirects (' + originOf(u) + ')', { status: status })); return; }
                    let t;
                    try { t = redirectTarget(o, u, res.headers.location, status, method, headers, body); } catch (e) { reject(e); return; }
                    hop(t.url, t.method, t.headers, t.body, n + 1);
                    return;
                }
                resolve({ res: res, url: u, method: method });
            });
            if (body) req.end(body); else req.end();
        }
    });
}

function abortState(state, err) {
    state.closed = true;
    if (!state.error) state.error = err;
    // A response that already ended has handed its socket back to the keep-alive pool: leave
    // it alone (destroying a pooled socket makes the next request fail with ECONNRESET on Node 8).
    if (!(state.res && state.res.complete)) {
        try { if (state.req) state.req.abort(); } catch (e) { /* ignore */ }
        try { if (state.res) state.res.destroy(); } catch (e) { /* ignore */ }
    }
    if (state.reject) state.reject(err);
}

function canceled(signal) {
    const r = signal && signal.reason;
    return httpError('ECANCELED', 'request canceled' + (typeof r === 'string' && r !== 'canceled' ? ': ' + r : ''));
}

/**
 * @param {{method?:string, url:string, headers?:Object, body?:*, timeoutMs?:number,
 *          maxBytes?:number, signal?:Object}} opts
 * @returns {Promise<{status:number, headers:Object, body:Buffer, url:string}>}
 */
function request(opts) {
    let o;
    try { o = normalize(opts, 'request'); } catch (e) { return Promise.reject(e); }
    return new Promise((resolve, reject) => {
        const state = {};
        let settled = false, timer = null, unsub = null;
        function finish(err, value) {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (unsub) unsub();
            if (err) { abortState(state, err); reject(err); } else resolve(value);
        }
        if (o.signal && o.signal.aborted) { finish(canceled(o.signal)); return; }
        unsub = onAbort(o.signal, () => finish(canceled(o.signal)));
        if (settled) return;
        timer = setTimeout(() => finish(httpError('ETIMEDOUT', 'request timed out after ' + o.timeoutMs + ' ms (' + originOf(state.url || o.url) + ')')), o.timeoutMs);
        open(o, state).then(r => readBody(r, o, finish), err => finish(err));
    });
}

function readBody(r, o, finish) {
    const res = r.res, u = r.url, status = res.statusCode;
    const done = body => finish(null, { status: status, headers: res.headers, body: body, url: u.href });
    if (r.method === 'HEAD' || status === 204 || status === 304) { res.resume(); res.on('end', () => done(Buffer.alloc(0))); return; }
    const declared = parseInt(res.headers['content-length'], 10);
    const enc = String(res.headers['content-encoding'] || '').trim().toLowerCase();
    if (!o.decompress || enc === '' || enc === 'identity') {
        if (declared > o.maxBytes) { finish(httpError('ETOOBIG', 'response larger than ' + o.maxBytes + ' bytes (' + originOf(u) + ')', { status: status })); return; }
    }
    let source = res, decoder = null;
    if (o.decompress && (enc === 'gzip' || enc === 'x-gzip')) decoder = zlib.createGunzip();
    else if (o.decompress && enc === 'deflate') decoder = zlib.createInflate();
    else if (o.decompress && enc !== '' && enc !== 'identity') { finish(httpError('EHTTP', 'unsupported content encoding ' + enc.slice(0, 20) + ' (' + originOf(u) + ')', { status: status })); return; }
    let raw = 0, total = 0;
    const chunks = [];
    res.on('aborted', () => finish(httpError('ENET', 'connection closed before the response ended (' + originOf(u) + ')', { status: status })));
    res.on('error', e => finish(netError(e, u)));
    res.on('data', c => {
        raw += c.length;
        // compressed size is also bounded so a bomb cannot stream forever
        if (raw > o.maxBytes) finish(httpError('ETOOBIG', 'response larger than ' + o.maxBytes + ' bytes (' + originOf(u) + ')', { status: status }));
    });
    if (decoder) {
        source = res.pipe(decoder);
        decoder.on('error', () => finish(httpError('EHTTP', 'bad ' + enc + ' body (' + originOf(u) + ')', { status: status })));
    }
    source.on('data', c => {
        total += c.length;
        if (total > o.maxBytes) { finish(httpError('ETOOBIG', 'response larger than ' + o.maxBytes + ' bytes (' + originOf(u) + ')', { status: status })); return; }
        chunks.push(c);
    });
    source.on('end', () => {
        if (declared >= 0 && raw < declared) { finish(httpError('ENET', 'response truncated (' + originOf(u) + ')', { status: status })); return; }
        done(Buffer.concat(chunks, total));
    });
}

function parseContentRange(v) {
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(v || '').trim());
    if (!m) return null;
    const r = { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
    if (r.end < r.start || (r.total !== null && r.end >= r.total)) return null;
    return r;
}

/**
 * Streaming GET (media bytes, large files) with Range support.
 * @returns {Promise<{status:number, headers:Object, body:Object, range:?Object, url:string}>}
 */
function stream(opts) {
    let o;
    try { o = normalize(opts, 'stream'); } catch (e) { return Promise.reject(e); }
    return new Promise((resolve, reject) => {
        const state = {};
        let phase = 'headers', timer = null, unsub = null, res = null, bodyStream = null;
        function failHeaders(err) {
            if (phase !== 'headers') return;
            phase = 'failed';
            if (timer) clearTimeout(timer);
            if (unsub) unsub();
            abortState(state, err);
            reject(err);
        }
        function failBody(err) {
            if (phase !== 'body') return;
            phase = 'failed';
            if (timer) clearTimeout(timer);
            if (unsub) unsub();
            state.closed = true;
            try { res.unpipe(bodyStream); } catch (e) { /* ignore */ }
            try { if (state.req) state.req.abort(); } catch (e) { /* ignore */ }
            try { res.destroy(); } catch (e) { /* ignore */ }
            // Not bodyStream.destroy(err): on Node 8 a destroyed Transform emits 'end' and no
            // 'error', which would look like a complete body. The stream is unpiped, so no 'end'
            // follows this error. A no-op listener (below) keeps an unattached consumer from crashing.
            bodyStream.failed = err;
            bodyStream.emit('error', err);
        }
        if (o.signal && o.signal.aborted) { failHeaders(canceled(o.signal)); return; }
        unsub = onAbort(o.signal, () => { if (phase === 'headers') failHeaders(canceled(o.signal)); else failBody(canceled(o.signal)); });
        if (phase !== 'headers') return;
        timer = setTimeout(() => failHeaders(httpError('ETIMEDOUT', 'no response within ' + o.timeoutMs + ' ms (' + originOf(state.url || o.url) + ')')), o.timeoutMs);
        open(o, state).then(r => {
            if (phase !== 'headers') { r.res.destroy(); return; }
            res = r.res;
            const u = r.url, status = res.statusCode;
            let range = null;
            const declared = parseInt(res.headers['content-length'], 10);
            if (status === 206) {
                range = parseContentRange(res.headers['content-range']);
                if (!range || range.start !== o.start || (o.end !== null && range.end > o.end)) {
                    failHeaders(httpError('EHTTP', 'bad Content-Range (' + originOf(u) + ')', { status: status })); return;
                }
            } else if (status === 200 && o.method === 'GET') {
                if (o.start > 0) { failHeaders(httpError('EHTTP', 'server ignored Range (' + originOf(u) + ')', { status: status })); return; }
                range = { start: 0, end: declared >= 0 ? Math.max(0, declared - 1) : null, total: declared >= 0 ? declared : null };
            }
            clearTimeout(timer);
            timer = null;
            phase = 'body';
            let total = 0, received = 0;
            // The caller gets a Transform fed by res.pipe(): bytes wait there until the caller
            // reads them (no data lost before it attaches), and pipe() pauses res under
            // backpressure, which the idle timer does not count as idleness.
            const body = new Transform({
                transform: (chunk, enc, cb) => {
                    total += chunk.length;
                    if (total > o.maxBytes) { cb(); failBody(httpError('ETOOBIG', 'stream larger than ' + o.maxBytes + ' bytes (' + originOf(u) + ')')); return; }
                    arm();
                    cb(null, chunk);
                }
            });
            body.on('error', () => { /* see failBody */ });
            bodyStream = body;
            const arm = () => {
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => {
                    timer = null;
                    if (phase !== 'body') return;
                    if (res.isPaused()) { arm(); return; }
                    failBody(httpError('ETIMEDOUT', 'no data for ' + o.idleTimeoutMs + ' ms (' + originOf(u) + ')'));
                }, o.idleTimeoutMs);
            };
            res.on('aborted', () => failBody(httpError('ENET', 'connection closed during the body (' + originOf(u) + ')')));
            res.on('error', e => failBody(netError(e, u)));
            // Truncation is judged on the bytes res delivered, not on what the consumer has read:
            // under backpressure res can end while its last chunks still wait in `body`.
            res.on('data', c => { received += c.length; });
            res.on('end', () => {
                if (declared >= 0 && received < declared && phase === 'body') { failBody(httpError('ENET', 'stream truncated (' + originOf(u) + ')')); return; }
                if (phase === 'body') { phase = 'done'; if (timer) clearTimeout(timer); if (unsub) unsub(); }
            });
            res.pipe(body);
            arm();
            const out = { status: status, headers: res.headers, body: body, range: range, url: u.href };
            const ti = tlsInfo(res.socket);
            if (ti) out.tls = ti;
            resolve(out);
        }, err => failHeaders(err));
    });
}

/** TLS facts of a response's socket for diagnostics: {protocol, cipher, resumed} or null (plain http). */
function tlsInfo(sock) {
    if (!sock || typeof sock.getProtocol !== 'function') return null;
    try {
        const c = typeof sock.getCipher === 'function' ? sock.getCipher() : null;
        return { protocol: String(sock.getProtocol() || 'unknown').slice(0, 16), cipher: String(c && c.name || 'unknown').slice(0, 64),
            resumed: typeof sock.isSessionReused === 'function' ? sock.isSessionReused() === true : false };
    } catch (e) { return null; }
}

function isIdempotent(opts) {
    if (opts && opts.idempotent === true) return true;
    return !!IDEMPOTENT[String((opts && opts.method) || 'GET').toUpperCase()];
}

/** request() with retries for idempotent requests. */
function requestWithRetry(opts, retryOpts, send) {
    const r = retryOpts || {};
    const doRequest = typeof send === 'function' ? send : request;
    if (!isIdempotent(opts)) return doRequest(opts);
    const maxMs = r.maxMs > 0 ? r.maxMs : 10000;
    return retry(() => doRequest(opts), {
        retries: r.retries >= 0 ? r.retries : 2,
        baseMs: r.baseMs > 0 ? r.baseMs : 500,
        maxMs: maxMs,
        jitter: r.jitter || 'full',
        random: r.random,
        sleep: r.sleep,
        onRetry: r.onRetry,
        signal: opts && opts.signal,
        shouldRetry: (err, res) => {
            // a certificate failure or "no such name" will not change in a second: not retried
            if (err) return (err.code === 'ENET' && !err.tls && err.cause !== 'ENOTFOUND') || err.code === 'ETIMEDOUT';
            if (!res || !RETRY_STATUS[res.status]) return false;
            const ra = parseRetryAfter(res.headers['retry-after']);
            if (ra === null) return true;
            // longer than we are willing to wait: hand the 429/503 to the caller instead of
            // retrying before the server allows it
            if (ra > maxMs) return false;
            return ra;      // 0 = retry now (retry() treats a number >= 0 as "retry after ms")
        }
    });
}

function mergeOpts(defaults, opts) {
    const out = Object.assign({}, defaults || {}, opts || {});
    out.headers = Object.assign({}, (defaults && defaults.headers) || {}, (opts && opts.headers) || {});
    return out;
}

function createHttpClient(cfg) {
    cfg = cfg || {};
    const limiter = createLimiter({ concurrency: cfg.concurrency, ratePerSec: cfg.ratePerSec, maxQueue: cfg.maxQueue });
    const defaults = cfg.defaults || {};
    const send = o => limiter.run(() => request(o), { signal: o.signal });
    return {
        limiter: limiter,
        request: opts => {
            const o = mergeOpts(defaults, opts);
            // opts.retry === false: one attempt for this call only (diag.net keeps its time budget)
            return cfg.retry === false || o.retry === false ? send(o) : requestWithRetry(o, cfg.retry, send);
        },
        stream: opts => stream(mergeOpts(defaults, opts))
    };
}

module.exports = {
    request: request, stream: stream, requestWithRetry: requestWithRetry, createHttpClient: createHttpClient,
    agents: agents, destroyAgents: destroyAgents, closeIdleSockets: closeIdleSockets, dnsStatus: dnsStatus,
    lookup: (host, o, cb) => defaultLookup()(host, o, cb), netError: netError, parseContentRange: parseContentRange,
    SENSITIVE_HEADERS: SENSITIVE_HEADERS, SENSITIVE_PARAMS: SENSITIVE_PARAMS, DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES
};
