// SPDX-License-Identifier: MIT
'use strict';
// Core's side of the https relay process (ADR-0034). Same API as packages/core/stream_proxy.js, so
// core_playback.js does not know where the bytes flow:
//
//   const relay = createRelayHost({ log, script?, fork?, ca?, env?, fallback?, ... });
//   relay.needsProxy(url); await relay.register({url, headers, name, tls12?}) -> {token, url}
//   relay.revoke(token); relay.revokeAll(); relay.stats() -> {mode, listening, port, tokens, active, relays, restarts, ...}
//   await relay.statsNow() (asks the process: rss, loop stalls); relay.diag(); await relay.close()
//
// - The relay runs in its own Node process (services/cinedrive-core/relay_main.js), forked with
//   Core's node, the same uid, no execArgv but a heap cap, and an environment built from scratch (no
//   secrets; NODE_EXTRA_CA_CERTS and CINEDRIVE_UPLINK_LEASE are passed for desk rigs). Tokens and the
//   upstream Authorization go only over the fork's IPC channel. It starts with the first https film.
// - Core keeps the registry (token -> URL, headers, name, age). If the process dies it is started again
//   (0.5 s, then doubling to 30 s; the delay resets after 60 s of good running) on the same port with
//   the same tokens, so the player's reconnect to its old URL works; when the port is taken, the
//   film's reconnect fails and the UI's outage path prepares a new session. A token revoked while a
//   new process starts (between its 'ready' and the start reply) is revoked there right after the
//   start reply. A clean exit (code 0 or SIGTERM) is not a crash: it is logged at info, not counted,
//   and the process is started again only while tokens are in use (else with the next film).
// - If the process cannot start (fork fails, no 'ready' within startTimeoutMs) or dies maxCrashes (5)
//   times within crashWindowMs (10 min), relaying moves into Core (stream_proxy.js, the 0.1.5 way)
//   for the rest of this Core run, with the current tokens on the process's old port (after the process
//   has exited; any free port if it is taken), so the running film's reconnect to its URL still works.
//   stats().mode says which: 'child' | 'core'.
// - Ends with Core: close() asks the process to stop (then SIGKILL after 2 s); if Core dies, the IPC
//   channel closes and the process exits by itself.
// - Logs: the process's log lines are logged again here under this logger (they carry no URLs, tokens
//   or headers); Core adds 'relay process started' {pid, port, ms}, 'relay process exited' {code,
//   signal, upS}, 'relay process unavailable, relaying in Core' {why}.

const path = require('path');
const { createStreamProxy } = require('./stream_proxy');
const logSilent = require('../log/log').silent;

const DEFAULT_SCRIPT = path.join(__dirname, '..', '..', 'services', 'cinedrive-core', 'relay_main.js');
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const PASS_ENV = ['CINEDRIVE_LOG_LEVEL', 'CINEDRIVE_UPLINK_LEASE', 'NODE_EXTRA_CA_CERTS', 'CINEDRIVE_PLATFORM'];
const CODE_RE = /^[A-Z0-9_]{1,40}$/;

function monoMs() { const t = process.hrtime(); return t[0] * 1000 + Math.floor(t[1] / 1e6); }
function err(code, msg) { return Object.assign(new Error(msg), { code: code }); }
/** Extra trust anchors as text: Buffers do not survive the IPC channel's JSON. */
function caText(v) { return Buffer.isBuffer(v) ? v.toString('utf8') : Array.isArray(v) ? v.map(caText) : v; }
function safeCode(e) { const c = e && e.code ? String(e.code) : ''; return CODE_RE.test(c) ? c : 'error'; }

/** The relay process's environment: nothing of Core's but a few non-secret desk settings. */
function childEnv(env) {
    const out = {};
    PASS_ENV.forEach(k => { if (typeof env[k] === 'string' && env[k]) out[k] = env[k]; });
    return out;
}

/**
 * @param {{log?:Object, script?:string, fork?:Function, env?:Object, ca?:*, heapMB?:number,
 *          startTimeoutMs?:number, callTimeoutMs?:number, maxCrashes?:number, crashWindowMs?:number,
 *          backoffMs?:number, maxBackoffMs?:number, stallMs?:number, clock?:Function,
 *          fallback?:function():Object, onStall?:Function}} [opts]
 */
function createRelayHost(opts) {
    opts = opts || {};
    const log = opts.log || logSilent;
    const clock = typeof opts.clock === 'function' ? opts.clock : monoMs;
    const fork = typeof opts.fork === 'function' ? opts.fork : require('child_process').fork;
    const script = opts.script || DEFAULT_SCRIPT;
    const startTimeoutMs = opts.startTimeoutMs > 0 ? opts.startTimeoutMs : 10000;
    const callTimeoutMs = opts.callTimeoutMs > 0 ? opts.callTimeoutMs : 5000;
    const maxCrashes = opts.maxCrashes > 0 ? opts.maxCrashes : 5;
    const crashWindowMs = opts.crashWindowMs > 0 ? opts.crashWindowMs : 600000;
    const backoffMs = opts.backoffMs > 0 ? opts.backoffMs : 500;
    const maxBackoffMs = opts.maxBackoffMs > 0 ? opts.maxBackoffMs : 30000;
    const heapMB = opts.heapMB > 0 ? opts.heapMB : 64;
    const makeFallback = typeof opts.fallback === 'function' ? opts.fallback : p => createStreamProxy({ log: log, ca: opts.ca, port: p });

    const entries = new Map();          // token -> {url, headers, name, tls12, created}
    const calls = new Map();            // id -> {resolve, reject, timer}
    let child = null, ready = null, childUp = false, nextId = 1, port = 0, closed = false;
    let mode = 'child', fallback = null, fallbackReady = null, wanted = false, restartTimer = null, delay = backoffMs;
    const exited = new WeakSet();       // children whose 'exit' was seen
    let startedAt = 0, restarts = 0, crashes = [], lastExit = null, why = null;
    let state = { tokens: 0, active: 0, relays: 0 };
    const stalls = { count: 0, maxMs: 0, last: null };
    let lastRelay = null, relaysDone = 0, rss = 0;

    function callChild(msg, timeoutMs) {
        if (!child || !childUp && msg.op !== 'start') return Promise.reject(err('ECLOSED', 'relay process not running'));
        const id = nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { calls.delete(id); reject(err('ETIMEDOUT', 'relay process did not answer')); }, timeoutMs || callTimeoutMs);
            if (timer.unref) timer.unref();
            calls.set(id, { resolve: resolve, reject: reject, timer: timer });
            try { child.send(Object.assign({ id: id }, msg)); } catch (e) { clearTimeout(timer); calls.delete(id); reject(err('ECLOSED', 'relay process not running')); }
        });
    }
    function failCalls(code) {
        calls.forEach(c => { clearTimeout(c.timer); c.reject(err(code, 'relay process ended')); });
        calls.clear();
    }

    function relog(line) {
        let rec;
        try { rec = JSON.parse(line); } catch (e) { return; }
        if (!rec || typeof rec !== 'object') return;
        const lvl = String(rec.lvl || 'INFO').toLowerCase();
        const fields = {};
        Object.keys(rec).forEach(k => { if (k !== 't' && k !== 'lvl' && k !== 'name' && k !== 'msg') fields[k] = rec[k]; });
        const fn = LEVELS.indexOf(lvl) >= 0 && typeof log[lvl] === 'function' ? lvl : 'info';
        log[fn](String(rec.msg || ''), fields);
    }

    function onChildMessage(c, m) {
        if (c !== child || !m || typeof m !== 'object') return;
        if (m.t === 'reply') {
            const call = calls.get(m.id);
            if (!call) return;
            calls.delete(m.id);
            clearTimeout(call.timer);
            if (m.ok) call.resolve(m); else call.reject(err(CODE_RE.test(String(m.code)) ? m.code : 'error', 'relay process refused'));
        } else if (m.t === 'log' && typeof m.line === 'string') relog(m.line);
        // 'closed': the process is ending, not the token (a restarted process takes it back)
        else if (m.t === 'ended' && typeof m.token === 'string' && m.why !== 'closed') entries.delete(m.token);
        else if (m.t === 'state') state = { tokens: m.tokens | 0, active: m.active | 0, relays: m.relays | 0 };
        else if (m.t === 'stall' && m.ms > 0) {
            stalls.count++;
            if (m.ms > stalls.maxMs) stalls.maxMs = m.ms;
            stalls.last = { ms: m.ms, atMs: clock() };
            if (typeof opts.onStall === 'function') { try { opts.onStall({ ms: m.ms, relays: m.relays | 0 }); } catch (e) { /* diagnostics */ } }
        } else if (m.t === 'relay') {
            relaysDone++;
            lastRelay = { result: String(m.result || '').slice(0, 24), status: m.status | 0, bytes: Math.max(0, Number(m.bytes) || 0), ms: Math.max(0, m.ms | 0),
                maxGapMs: Math.max(0, m.maxGapMs | 0), kbps: Math.max(0, m.kbps | 0), tls: m.tls ? String(m.tls).slice(0, 16) : null,
                cipher: m.cipher ? String(m.cipher).slice(0, 64) : null, resumed: m.resumed === true, at: clock() };
        } else if (m.t === 'mem' && m.rss > 0) rss = m.rss;
        else if (m.t === 'ready') c.emit('relay-ready', m);
    }

    /** Fork, wait for 'ready', start the listener (old port first), give the tokens back. */
    function spawn() {
        const t0 = clock();
        let c;
        try {
            c = fork(script, [], { env: childEnv(opts.env || process.env), execArgv: ['--max-old-space-size=' + heapMB], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        } catch (e) { return Promise.reject(err('ESPAWN', 'fork failed: ' + safeCode(e))); }
        child = c;
        childUp = false;
        c.on('message', m => onChildMessage(c, m));
        c.on('error', e => log.warn('relay process error', { code: safeCode(e) }));
        c.once('exit', () => exited.add(c));
        return new Promise((resolve, reject) => {
            let done = false;
            const fail = e => { if (done) return; done = true; clearTimeout(timer); reject(e); };
            const timer = setTimeout(() => { fail(err('ETIMEDOUT', 'relay process did not start')); try { c.kill('SIGKILL'); } catch (e) { /* gone */ } }, startTimeoutMs);
            if (timer.unref) timer.unref();
            c.once('exit', (code, signal) => { fail(err('EEXIT', 'relay process exited at start')); onExit(c, code, signal); });
            c.once('relay-ready', m => {
                if (done) return;
                // the registry goes along with 'start': the process takes the tokens back before it listens
                const now = clock();
                const restore = Array.from(entries.keys()).map(tok => {
                    const e = entries.get(tok);
                    return { token: tok, url: e.url, headers: e.headers, name: e.name, tls12: e.tls12, ageMs: Math.max(0, now - e.created) };
                });
                const o = { op: 'start', port: port, stallMs: opts.stallMs, restore: restore };
                if (opts.ca) o.ca = caText(opts.ca);
                callChild(o, startTimeoutMs).then(r => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    childUp = true;
                    port = r.port | 0;
                    startedAt = clock();
                    // revoked (or revokeAll) after the registry was copied: the process restored it, end it there
                    restore.forEach(x => { if (!entries.has(x.token)) { try { c.send({ op: 'revoke', token: x.token }); } catch (e) { /* ended */ } } });
                    log.info('relay process started', { pid: m.pid, port: port, ms: clock() - t0, restored: r.restored | 0, restarts: restarts });
                    resolve();
                }, fail);
            });
        });
    }

    function onExit(c, code, signal) {
        if (c !== child) return;
        const upS = childUp ? Math.round((clock() - startedAt) / 1000) : 0;
        const wasUp = childUp;
        child = null;
        childUp = false;
        ready = null;
        state = { tokens: entries.size, active: 0, relays: 0 };
        failCalls('ECLOSED');
        lastExit = { code: code === null ? null : code, signal: signal || null, upS: upS };
        if (closed) return;
        if (!wasUp) { log.warn('relay process exited', { code: code, signal: signal || undefined, upS: upS }); return; }   // a start failure: handled by ensure()
        if (code === 0 || signal === 'SIGTERM') {
            // asked to stop (SIGTERM, e.g. systemd stopping the unit): not a crash. Start it again only for
            // a film still relayed through it; otherwise the next film starts it.
            log.info('relay process stopped', { code: code, signal: signal || undefined, upS: upS, films: entries.size });
            if (entries.size > 0) restartAfter(backoffMs);
            return;
        }
        log.warn('relay process exited', { code: code, signal: signal || undefined, upS: upS });
        const now = clock();
        crashes = crashes.filter(t => now - t < crashWindowMs);
        crashes.push(now);
        if (crashes.length >= maxCrashes) { toCore('crashes'); return; }
        if (upS >= 60) delay = backoffMs;
        const d = delay;
        delay = Math.min(maxBackoffMs, delay * 2);
        restartAfter(d);
    }

    function restartAfter(d) {
        if (restartTimer) clearTimeout(restartTimer);
        restartTimer = setTimeout(() => { restartTimer = null; if (!closed && mode === 'child') ensure().catch(() => {}); }, d);
        if (restartTimer.unref) restartTimer.unref();
    }

    /** resolves when c has exited (at most 2 s): its port is free again */
    function exitOf(c) {
        if (!c || exited.has(c)) return Promise.resolve();
        return new Promise(resolve => {
            const t = setTimeout(resolve, 2000);
            if (t.unref) t.unref();
            c.once('exit', () => { clearTimeout(t); resolve(); });
        });
    }

    /**
     * Relaying moves into Core for the rest of this run, with the tokens Core gave out, on the process's
     * old port once the process has exited (so the running film's URL still works).
     * @param {string} reason @param {Object} [dying] a process just killed: wait for its exit
     */
    function toCore(reason, dying) {
        if (mode === 'core') return fallbackReady;
        mode = 'core';
        why = reason;
        log.warn('relay process unavailable, relaying in Core', { why: reason });
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
        if (child) { dying = child; try { child.kill('SIGKILL'); } catch (e) { /* gone */ } child = null; childUp = false; }
        fallback = makeFallback(port > 0 ? port : 0);
        const fb = fallback;
        fallbackReady = exitOf(dying).then(() => {
            if (closed) return;
            const now = clock();
            const toks = Array.from(entries.keys());
            return Promise.all(toks.map(tok => {
                const e = entries.get(tok);
                return fb.register({ url: e.url, headers: e.headers, name: e.name, tls12: e.tls12, token: tok, ageMs: Math.max(0, now - e.created) }).catch(() => entries.delete(tok));
            }));
        }).then(() => {}, () => {});
        return fallbackReady;
    }

    function ensure() {
        if (closed) return Promise.reject(err('ECLOSED', 'relay closed'));
        if (mode === 'core') return fallbackReady || Promise.resolve();
        if (childUp) return Promise.resolve();
        if (ready) return ready;
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
        const first = !wanted;
        wanted = true;
        if (!first) restarts++;
        ready = spawn().then(() => { ready = null; }, e => {
            ready = null;
            const dying = child;
            if (child) { try { child.kill('SIGKILL'); } catch (x) { /* gone */ } child = null; childUp = false; }
            log.warn('relay process did not start', { code: safeCode(e) });
            // the first start, or a restart that cannot start again: relay in Core from now on
            return toCore(first ? 'start_failed' : 'restart_failed', dying);
        });
        return ready;
    }

    function register(a) {
        if (closed) return Promise.reject(err('ECLOSED', 'relay closed'));
        if (!a || typeof a.url !== 'string') return Promise.reject(err('EINVAL', 'relay: bad upstream url'));
        return ensure().then(() => {
            const headers = Object.assign({}, a.headers || {});
            const tls12 = a.tls12 === true;
            if (mode === 'core') {
                return fallback.register({ url: a.url, headers: headers, name: a.name, tls12: tls12 }).then(r => {
                    entries.set(r.token, { url: a.url, headers: headers, name: a.name, tls12: tls12, created: clock() });
                    return r;
                });
            }
            return callChild({ op: 'register', url: a.url, headers: headers, name: a.name, tls12: tls12 }).then(r => {
                entries.set(r.token, { url: a.url, headers: headers, name: a.name, tls12: tls12, created: clock() });
                return { token: r.token, url: r.url };
            });
        });
    }

    function revoke(token) {
        const t = String(token || '');
        const had = entries.delete(t);
        if (mode === 'core' && fallback) return fallback.revoke(t) || had;
        if (child && childUp) { try { child.send({ op: 'revoke', token: t }); } catch (e) { /* ended */ } }
        return had;
    }

    function revokeAll() {
        entries.clear();
        if (fallback) fallback.revokeAll();
        if (child && childUp) { try { child.send({ op: 'revokeAll' }); } catch (e) { /* ended */ } }
    }

    function stats() {
        if (mode === 'core' && fallback) return Object.assign(fallback.stats(), { mode: 'core', restarts: restarts, why: why });
        return { mode: 'child', listening: childUp, port: childUp ? port : 0, tokens: entries.size, active: state.active, relays: state.relays, restarts: restarts,
            pid: child && childUp ? child.pid : 0, done: relaysDone, last: lastRelay, rss: rss };
    }

    /** stats() plus what only the process knows (rss, its loop stalls); never waits longer than 1 s. */
    function statsNow() {
        const base = stats();
        if (mode !== 'child' || !childUp) return Promise.resolve(base);
        return callChild({ op: 'stats' }, 1000).then(r => {
            const s = r.stats || {};
            if (s.rss > 0) base.rss = s.rss;
            if (s.loop) base.loop = s.loop;
            return base;
        }, () => base);
    }

    function close() {
        closed = true;
        if (restartTimer) clearTimeout(restartTimer);
        entries.clear();
        const fb = fallback ? fallback.close() : Promise.resolve();
        const c = child;
        if (!c) return fb;
        return Promise.all([fb, new Promise(resolve => {
            const kill = setTimeout(() => { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } resolve(); }, 2000);
            c.once('exit', () => { clearTimeout(kill); resolve(); });
            try { c.send({ op: 'close', id: 0 }); } catch (e) { try { c.kill('SIGTERM'); } catch (x) { /* gone */ } }
        })]).then(() => { failCalls('ECLOSED'); child = null; childUp = false; });
    }

    return {
        needsProxy: url => /^https:\/\//i.test(String(url || '')),
        start: () => ensure().then(() => ({ port: mode === 'core' ? fallback.stats().port : port })),
        register: register,
        revoke: revoke,
        revokeAll: revokeAll,
        stats: stats,
        statsNow: statsNow,
        mode: () => mode,
        /** for diag.status: no URLs, no tokens */
        diag: () => {
            const st = stats();
            return { mode: mode, restarts: restarts, why: why, lastExit: lastExit, rss: mode === 'child' ? rss : 0, relays: st.relays | 0, done: st.done | 0,
                last: st.last || null, stalls: { count: stalls.count, maxMs: stalls.maxMs, last: stalls.last } };
        },
        close: close,
        /** tests: the process's pid (0 when none) */
        pid: () => (child && childUp ? child.pid : 0)
    };
}

module.exports = { createRelayHost: createRelayHost, childEnv: childEnv, DEFAULT_SCRIPT: DEFAULT_SCRIPT };
