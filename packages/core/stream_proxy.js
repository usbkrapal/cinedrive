// SPDX-License-Identifier: MIT
'use strict';
// Loopback https -> http stream relay for the http-only player (ADR-0029).
//
// cinedrive-playerd speaks plain http to host:port only (native/player/src/http.c answers an https
// URL with `https_unsupported` -> session.open `bad_url`). When the user's TorrServer is https, Core
// registers the TorrServer stream URL here and hands the player a loopback http URL instead. Core
// makes the TLS connection with its own transport (packages/networking/http.js stream(): same
// certificate verification, optional extra `ca`, uplink lease DNS) and relays the bytes; the player
// never sees the upstream URL or the TorrServer credentials.
//
//   const proxy = createStreamProxy({ log, ca?, clock?, port?, onEvent? });
//   proxy.needsProxy(url)                       -> true for https URLs
//   const r = await proxy.register({ url, headers, name?, token?, ageMs?, tls12? });   // starts the listener on first use
//       tls12: this token's upstream connections offer TLS 1.2 only (setting torrserver.tls12, ADR-0034)
//       r = { token, url: http URL on 127.0.0.1:<port>, path /s/<token>[/<name>] }
//   proxy.revoke(token); proxy.revokeAll(); proxy.stats(); await proxy.close();
//
// Since 0.1.6 this runs inside the relay process (services/cinedrive-core/relay_main.js, ADR-0034), and in
// Core only as the fallback. For that host: opts.port asks for that listener port first (a restarted relay
// takes its old port, so the player's URL stays valid), register() takes a token the host already has
// (64 hex) and its age, and opts.onEvent(name, data) reports 'ended' {token, why}, 'state'
// {tokens, active, relays} after every change and 'relay' (the summary of a finished relay). None
// carries a URL or a header.
//
// Rules:
// - Listens on 127.0.0.1, random port. Path /s/<token>[/<name>]; the token is 256 random bits
//   (64 lowercase hex), bound to one upstream URL + its headers (Authorization). Unknown, revoked
//   or expired token -> 404. Host header must name the listener (127.0.0.1:<port> / localhost).
// - Only GET and HEAD (else 405). A Range of the form `bytes=N-` or `bytes=N-M` is forwarded as it
//   came; no Range -> none upstream; any other Range form -> 416 (the player only sends bytes=N-).
// - Upstream status, Content-Range, Content-Length, Content-Type, Accept-Ranges, Last-Modified and
//   ETag are returned unchanged. Redirects are not followed (3xx -> 502), like the player itself.
// - The player refuses chunked bodies, so the relay never sends one: a 206 without Content-Length gets
//   it from its Content-Range; any other response without a length ends when the connection closes.
// - Bytes are piped (backpressure end to end, no buffering beyond the stream/socket buffers). When
//   the player disconnects the upstream request is aborted.
// - Waits up to headerTimeoutMs (90 s) for the upstream headers (TorrServer sends nothing until the
//   piece is there) and idleTimeoutMs (30 s) between body bytes (time paused by backpressure does
//   not count). Before headers: timeout -> 504, other upstream failures -> 502. Mid-body failure:
//   the player connection is destroyed (the status line is already out).
// - At most maxPerToken (4) concurrent upstream requests per token (more -> 503 + Retry-After: 1),
//   maxActive (16) in all, maxTokens (8) registered (registering more evicts the oldest).
// - A connection without an accepted request (valid token, below the caps) is closed after
//   requestTimeoutMs (10 s); at most maxPending (16) of them are open, a new one closes the oldest.
//   Accepted relays have no such limit: a paused player may hold its connection.
// - A token expires after tokenIdleMs (6 h) without any request in flight or started, and at the
//   latest maxAgeMs (24 h) after registration; revoke()/revokeAll()/close() end it at once and
//   abort its open relays. Lifetimes use a monotonic clock: the car's wall clock may jump when the
//   time syncs, and that must not end a running playback.
// - Logs never carry URLs, tokens, paths or headers: status, byte counts, durations, error codes.
//   'stream proxy relay' also has (ADR-0034) the TLS protocol, cipher name and whether the session was
//   resumed (https), maxGapMs (the longest wait for upstream bytes while the player was ready for them)
//   and kbps (bytes over the body's time); stats().last and the 'relay' event carry the same.

const http = require('http'), https = require('https'), crypto = require('crypto');
const URL = require('url').URL;
const { createCancelSource } = require('../networking/cancel_token');
const logSilent = require('../log/log').silent;

const HOUR = 3600000;
const DEFAULTS = {
    headerTimeoutMs: 90000, idleTimeoutMs: 30000, tokenIdleMs: 6 * HOUR, maxAgeMs: 24 * HOUR,
    maxPerToken: 4, maxActive: 16, maxTokens: 8, sweepMs: 60000, requestTimeoutMs: 10000, maxPending: 16
};
const TOKEN_RE = /^\/s\/([0-9a-f]{64})(?:\/[A-Za-z0-9._-]{1,128})?$/;
const RANGE_RE = /^bytes=(\d{1,15})-(\d{0,15})$/;
const PASS_HEADERS = ['content-range', 'content-length', 'content-type', 'accept-ranges', 'last-modified', 'etag'];
const CODE_RE = /^[A-Z0-9_]{1,40}$/;

/** Monotonic milliseconds (not affected by wall-clock changes). */
function monoMs() { const t = process.hrtime(); return t[0] * 1000 + Math.floor(t[1] / 1e6); }
function safeCode(e) { const c = e && e.code ? String(e.code) : ''; return CODE_RE.test(c) ? c : 'error'; }
function safeName(n) {
    const s = String(n || '').split('/').pop().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '');
    return s.slice(-128);
}

/**
 * @param {{log?:Object, clock?:function():number, ca?:(string|Buffer|Array), stream?:Function,
 *          agent?:Object, lookup?:Function, host?:string, headerTimeoutMs?:number,
 *          idleTimeoutMs?:number, tokenIdleMs?:number, maxAgeMs?:number, maxPerToken?:number,
 *          maxActive?:number, maxTokens?:number, sweepMs?:number, requestTimeoutMs?:number,
 *          maxPending?:number}} [opts]   clock: monotonic ms
 */
function createStreamProxy(opts) {
    opts = opts || {};
    const cfg = {};
    Object.keys(DEFAULTS).forEach(k => { cfg[k] = opts[k] > 0 ? opts[k] : DEFAULTS[k]; });
    const log = opts.log || logSilent;
    const clock = typeof opts.clock === 'function' ? opts.clock : monoMs;
    const upstream = typeof opts.stream === 'function' ? opts.stream : require('../networking/http').stream;
    const bindHost = '127.0.0.1';
    // Own agents: long-lived media sockets must not take slots from the shared keep-alive pool
    // that TorrServer control requests use (http.js agents: 8 per origin). TLS sessions are still
    // cached by the agent, so a seek's new connection resumes the session.
    const agents = opts.agent ? null : {
        http: new http.Agent({ keepAlive: false, maxSockets: cfg.maxActive }),
        https: new https.Agent({ keepAlive: false, maxSockets: cfg.maxActive, rejectUnauthorized: true })
    };
    const tokens = new Map();           // token -> entry
    const sockets = new Set();          // open player connections (ended by close())
    const pending = new Map();          // connection without an accepted request -> its timer
    let server = null, port = 0, starting = null, closed = false, sweeper = null, active = 0;
    let lastRelay = null, relaysDone = 0;
    const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    function emit(name, data) { if (onEvent) { try { onEvent(name, data); } catch (e) { /* the host's problem */ } } }
    function emitState() {
        if (!onEvent) return;
        let relays = 0;
        tokens.forEach(e => { relays += e.relays.size; });
        emit('state', { tokens: tokens.size, active: active, relays: relays });
    }

    function start() {
        if (closed) return Promise.reject(Object.assign(new Error('stream proxy closed'), { code: 'ECLOSED' }));
        if (server && port) return Promise.resolve({ port: port });
        if (starting) return starting;
        starting = new Promise((resolve, reject) => {
            const s = http.createServer(onRequest);
            s.keepAliveTimeout = 5000;
            s.timeout = 0;              // our own timers apply; a paused (backpressured) relay is not idle
            s.on('connection', c => {
                sockets.add(c);
                c.on('close', () => { sockets.delete(c); settle(c); });
                if (pending.size >= cfg.maxPending) endPending(pending.keys().next().value);
                const t = setTimeout(() => endPending(c), cfg.requestTimeoutMs);
                if (t.unref) t.unref();
                pending.set(c, t);
            });
            s.on('clientError', (e, sock) => { try { sock.destroy(); } catch (x) { /* ignore */ } });
            const want = opts.port > 0 && opts.port < 65536 ? Math.floor(opts.port) : 0;
            const onListenError = e => {
                // the old port is taken (another program got it while the relay restarted): any free one
                if (want && (e.code === 'EADDRINUSE' || e.code === 'EACCES')) { s.once('error', onListenError2); s.listen(0, bindHost, listening); return; }
                starting = null; reject(e);
            };
            const onListenError2 = e => { starting = null; reject(e); };
            s.once('error', onListenError);
            s.listen(want, bindHost, listening);
            function listening() {
                if (closed) { starting = null; s.close(); reject(Object.assign(new Error('stream proxy closed'), { code: 'ECLOSED' })); return; }
                server = s;
                port = s.address().port;
                starting = null;
                sweeper = setInterval(sweep, cfg.sweepMs);
                if (sweeper.unref) sweeper.unref();
                if (s.unref) s.unref();
                s.removeListener('error', onListenError);
                s.removeListener('error', onListenError2);
                s.on('error', e => log.warn('stream proxy listener error', { code: safeCode(e) }));
                log.info('stream proxy listening', { port: port, asked: want || undefined });
                resolve({ port: port });
            }
        });
        return starting;
    }

    /** The connection carries an accepted request, or is closed: no longer pending. */
    function settle(c) { clearTimeout(pending.get(c)); pending.delete(c); }
    function endPending(c) { settle(c); c.destroy(); }

    function expired(e, now) {
        if (now - e.created >= cfg.maxAgeMs) return true;
        return e.relays.size === 0 && now - e.lastUsed >= cfg.tokenIdleMs;
    }

    function drop(token, why) {
        const e = tokens.get(token);
        if (!e) return false;
        tokens.delete(token);
        e.relays.forEach(r => r.cancel(why));
        e.headers = null;
        log.info('stream proxy token ended', { why: why, requests: e.requests, bytes: e.bytes });
        emit('ended', { token: token, why: why });
        emitState();
        return true;
    }

    function sweep() {
        const now = clock();
        tokens.forEach((e, t) => { if (expired(e, now)) drop(t, 'expired'); });
    }

    /**
     * @param {{url:string, headers?:Object<string,string>, name?:string, token?:string, ageMs?:number}} a
     *        token/ageMs: a token the relay host already gave out (a restarted relay takes its tokens back)
     * @returns {Promise<{token:string, url:string}>}
     */
    /** Checks an upstream description; throws EINVAL. @returns {{url:string, headers:Object}} */
    function checked(a) {
        let u;
        try {
            if (!a || typeof a.url !== 'string') throw new Error('url');
            if (a.token !== undefined && !/^[0-9a-f]{64}$/.test(String(a.token))) throw new Error('token');
            u = new URL(a.url);
            if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) throw new Error('url');
        } catch (e) { throw Object.assign(new Error('stream proxy: bad upstream url'), { code: 'EINVAL' }); }
        const headers = {};
        const h = a.headers || {};
        Object.keys(h).forEach(k => {
            const lk = k.toLowerCase();
            if (lk === 'range' || lk === 'host' || lk === 'connection' || lk === 'accept-encoding') return;
            if (h[k] !== undefined && h[k] !== null) headers[k] = String(h[k]);
        });
        return { url: a.url, headers: headers };
    }

    function addEntry(a, c) {
        while (tokens.size >= cfg.maxTokens) drop(tokens.keys().next().value, 'evicted');
        const token = a.token ? String(a.token) : crypto.randomBytes(32).toString('hex');
        const old = tokens.get(token);         // the host registers it again: no 'ended' for it
        if (old) { tokens.delete(token); old.relays.forEach(r => r.cancel('replaced')); }
        const now = clock();
        const age = a.ageMs > 0 ? Math.min(Math.floor(a.ageMs), cfg.maxAgeMs) : 0;
        tokens.set(token, { url: c.url, headers: c.headers, tls12: a.tls12 === true, created: now - age, lastUsed: now, relays: new Set(), requests: 0, bytes: 0 });
        emitState();
        return token;
    }

    /**
     * @param {{url:string, headers?:Object<string,string>, name?:string, token?:string, ageMs?:number, tls12?:boolean}} a
     *        token/ageMs: a token the relay host already gave out (a restarted relay takes its tokens back)
     * @returns {Promise<{token:string, url:string}>}
     */
    function register(a) {
        let c;
        try { c = checked(a); } catch (e) { return Promise.reject(e); }
        return start().then(() => {
            if (closed) throw Object.assign(new Error('stream proxy closed'), { code: 'ECLOSED' });
            const token = addEntry(a, c);
            const name = safeName(a.name);
            return { token: token, url: 'http://' + bindHost + ':' + port + '/s/' + token + (name ? '/' + name : '') };
        });
    }

    /** Tokens of a relay that was started again, taken back before the listener opens (no 404 window).
     *  @returns {number} how many were valid */
    function restore(list) {
        let n = 0;
        (Array.isArray(list) ? list : []).forEach(a => {
            if (!a || !a.token) return;
            try { addEntry(a, checked(a)); n++; } catch (e) { /* skipped */ }
        });
        return n;
    }

    function reply(res, status, extra) {
        if (res.headersSent) { try { res.destroy(); } catch (e) { /* ignore */ } return; }
        const h = Object.assign({ 'content-length': '0', connection: 'close', 'cache-control': 'no-store' }, extra || {});
        try { res.writeHead(status, h); res.end(); } catch (e) { /* ignore */ }
    }

    function hostOk(v) {
        const s = String(v || '').toLowerCase();
        return s === bindHost + ':' + port || s === 'localhost:' + port;
    }

    function onRequest(req, res) {
        const started = clock();
        const method = req.method;
        if (method !== 'GET' && method !== 'HEAD') { reply(res, 405, { allow: 'GET, HEAD' }); return; }
        const m = TOKEN_RE.exec(String(req.url || ''));
        const entry = m ? tokens.get(m[1]) : null;
        if (!m || !entry || !hostOk(req.headers.host)) { reply(res, 404); log.debug('stream proxy: unknown token'); return; }
        const token = m[1];
        if (expired(entry, clock())) { drop(token, 'expired'); reply(res, 404); return; }
        let start = 0, end = null;
        const range = req.headers.range;
        if (range !== undefined) {
            const r = RANGE_RE.exec(String(range).trim());
            if (!r || (r[2] !== '' && Number(r[2]) < Number(r[1]))) { reply(res, 416); return; }
            start = Number(r[1]);
            end = r[2] === '' ? null : Number(r[2]);
        }
        if (entry.relays.size >= cfg.maxPerToken || active >= cfg.maxActive) {
            reply(res, 503, { 'retry-after': '1' });
            log.info('stream proxy: concurrency cap', { perToken: entry.relays.size, active: active });
            return;
        }
        settle(req.socket);
        relay(token, entry, req, res, method, range, start, end, started);
    }

    function relay(token, entry, req, res, method, range, start, end, started) {
        const src = createCancelSource();
        const rel = { cancel: why => src.cancel(why || 'canceled') };
        entry.relays.add(rel);
        entry.lastUsed = clock();
        entry.requests++;
        active++;
        emitState();
        let done = false, bytes = 0, status = 0, body = null, tls = null;
        // body pacing (ADR-0034): the longest wait for upstream bytes while the player was ready for them
        // (time spent waiting for the player to drain is not counted), and when the body started
        let firstAt = 0, lastAt = 0, drainAt = 0, maxGapMs = 0;
        function finish(result, code) {
            if (done) return;
            done = true;
            entry.relays.delete(rel);
            entry.lastUsed = clock();
            entry.bytes += bytes;
            active--;
            const f = { method: method, status: status, result: result, bytes: bytes, ms: clock() - started };
            if (code) f.code = code;
            if (tls) { f.tls = tls.protocol; f.cipher = tls.cipher; f.resumed = tls.resumed; }
            if (bytes > 0) {
                const bodyMs = Math.max(1, lastAt - firstAt);
                f.maxGapMs = maxGapMs;
                f.kbps = Math.round(bytes * 8 / bodyMs);          // bits per ms = kbit/s, over the body's time
            }
            lastRelay = { result: result, status: status, bytes: bytes, ms: f.ms, maxGapMs: f.maxGapMs | 0, kbps: f.kbps | 0, tls: f.tls || null, cipher: f.cipher || null, resumed: f.resumed === true, at: clock() };
            relaysDone++;
            emit('relay', lastRelay);
            log.info('stream proxy relay', f);
            emitState();
        }
        // Player gone (or the token revoked): abort the upstream request.
        res.on('close', () => {
            if (done) return;
            const result = src.token.aborted ? 'canceled' : 'client_closed';
            src.cancel('client closed');
            if (body) { try { body.unpipe(res); } catch (e) { /* ignore */ } }
            finish(result);
        });
        req.on('aborted', () => { if (!done) src.cancel('client closed'); });
        // revoked / closed while relaying or waiting for upstream headers: drop the player connection
        src.token.addEventListener('abort', () => { if (!done) { try { res.destroy(); } catch (e) { /* ignore */ } } });

        const headers = Object.assign({}, entry.headers);
        if (range !== undefined) headers.range = String(range).trim();
        const so = {
            method: method, url: entry.url, headers: headers, start: start, timeoutMs: cfg.headerTimeoutMs,
            idleTimeoutMs: cfg.idleTimeoutMs, signal: src.token, followRedirects: false
        };
        if (end !== null) so.end = end;
        if (opts.ca) so.ca = opts.ca;
        if (entry.tls12 && /^https:/i.test(entry.url)) so.secureProtocol = 'TLSv1_2_method';      // setting torrserver.tls12 (ADR-0034)
        if (opts.lookup) so.lookup = opts.lookup;
        if (opts.agent) so.agent = opts.agent;
        else so.agent = /^https:/i.test(entry.url) ? agents.https : agents.http;
        let p;
        try { p = Promise.resolve(upstream(so)); } catch (e) { p = Promise.reject(e); }
        p.then(up => {
            body = up.body;
            if (up.tls) tls = up.tls;
            body.on('error', () => {});
            if (done || src.token.aborted) { src.cancel('late'); return; }
            status = up.status;
            if (status >= 300 && status < 400) {
                status = 502;
                reply(res, 502);
                finish('redirect');
                src.cancel('redirect');
                return;
            }
            const out = { connection: 'close', 'cache-control': 'no-store' };
            PASS_HEADERS.forEach(k => { if (up.headers[k] !== undefined) out[k] = up.headers[k]; });
            if (out['content-length'] === undefined) {
                if (status === 206 && up.range) out['content-length'] = String(up.range.end - up.range.start + 1);
                else res.removeHeader('transfer-encoding');     // Node then sends no chunked framing: ends at close
            }
            try { res.writeHead(status, out); } catch (e) { finish('error', 'EWRITE'); src.cancel('write'); try { res.destroy(); } catch (x) { /* ignore */ } return; }
            if (method === 'HEAD') {
                // no body to relay (stream() may report the empty HEAD body as truncated: ignored)
                res.end();
                finish('ok');
                src.cancel('head done');
                return;
            }
            body.on('data', c => {
                const now = clock();
                if (!firstAt) firstAt = now;
                else { const g = now - Math.max(lastAt, drainAt); if (g > maxGapMs) maxGapMs = g; }
                lastAt = now;
                bytes += c.length;
            });
            res.on('drain', () => { drainAt = clock(); });
            body.on('error', e => {
                // stream() unpipes before it errors: no 'end' follows; the status line is out
                try { body.unpipe(res); } catch (x) { /* ignore */ }
                try { res.destroy(); } catch (x) { /* ignore */ }
                finish(src.token.aborted ? 'canceled' : 'upstream_error', safeCode(e));
            });
            body.on('end', () => { res.on('finish', () => finish('ok')); });
            body.pipe(res);
        }, e => {
            if (done) return;
            if (src.token.aborted || (e && e.code === 'ECANCELED')) { finish('canceled'); try { res.destroy(); } catch (x) { /* ignore */ } return; }
            status = e && e.code === 'ETIMEDOUT' ? 504 : 502;
            reply(res, status);
            finish('upstream_error', safeCode(e) + (e && e.cause && CODE_RE.test(String(e.cause)) ? ':' + e.cause : ''));
        });
    }

    return {
        needsProxy: url => /^https:\/\//i.test(String(url || '')),
        start: start,
        register: register,
        restore: restore,
        revoke: token => drop(String(token || ''), 'revoked'),
        revokeAll: () => { Array.from(tokens.keys()).forEach(t => drop(t, 'revoked')); },
        stats: () => {
            let relays = 0;
            tokens.forEach(e => { relays += e.relays.size; });
            return { listening: !!(server && port), port: port, tokens: tokens.size, active: active, relays: relays, done: relaysDone, last: lastRelay };
        },
        close: () => {
            closed = true;
            Array.from(tokens.keys()).forEach(t => drop(t, 'closed'));
            if (sweeper) clearInterval(sweeper);
            sweeper = null;
            if (agents) { agents.http.destroy(); agents.https.destroy(); }
            const s = server;
            server = null;
            if (!s) return Promise.resolve();
            // an idle or stuck player connection must not hold up Core's stop
            return new Promise(resolve => { s.close(() => resolve()); sockets.forEach(c => c.destroy()); });
        }
    };
}

module.exports = { createStreamProxy: createStreamProxy, DEFAULTS: DEFAULTS };
