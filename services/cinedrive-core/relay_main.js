// SPDX-License-Identifier: MIT
'use strict';
// cinedrive-core's https relay process (ADR-0034). Core forks it (packages/core/relay_host.js) with the
// same node, the same uid and an environment built from scratch; it is not started by anything else.
// It runs packages/core/stream_proxy.js (ADR-0029) with packages/networking/http.js, so the bytes of
// an https film never wait for Core's event loop (fsync, picture decoding, JSON, settings, reports).
//
// Talks to Core only over the fork's IPC channel (a private socketpair): tokens and the TorrServer's
// Authorization header arrive there, never in argv or the environment. Listens on 127.0.0.1 only.
// Ends when Core does: the channel closes ('disconnect') -> relays end, exit 0.
//
// Core -> relay: {op:'start', id, port, ca?, stallMs?, restore?: [{token, url, headers, name, tls12, ageMs}]}
//                                                         -> {t:'reply', id, ok, port, restored}
//                {op:'register', id, url, headers, name?, token?, ageMs?, tls12?} -> {t:'reply', id, ok, token, url} | {ok:false, code}
//                {op:'revoke', token} {op:'revokeAll'}
//                {op:'stats', id}                         -> {t:'reply', id, ok, stats}
//                {op:'close', id}                         -> {t:'reply', id, ok}, then exit
// relay -> Core: {t:'ready', pid, node} once; {t:'log', line} (a redacted log line, Core logs it again);
//                {t:'ended', token, why}; {t:'state', tokens, active, relays}; {t:'stall', ms, relays};
//                {t:'relay', result, status, bytes, ms, maxGapMs, kbps, tls, cipher, resumed} per finished relay;
//                {t:'mem', rss} every 30 s
// Every log line is built by packages/log (no URLs, tokens or headers: stream_proxy logs codes only).

const { createStreamProxy } = require('../../packages/core/stream_proxy');
const { createLoopMonitor } = require('../../packages/log/loop_monitor');
const { createLogger } = require('../../packages/log/log');

function send(m) {
    if (!process.connected) return;
    try { process.send(m); } catch (e) { /* Core is gone: 'disconnect' ends us */ }
}

const log = createLogger({ name: 'relay', sink: line => send({ t: 'log', line: line }) });
let proxy = null, monitor = null, closing = false;
let relaysNow = 0;

function reply(id, data) { send(Object.assign({ t: 'reply', id: id }, data)); }
function codeOf(e) { const c = e && e.code ? String(e.code) : ''; return /^[A-Z0-9_]{1,40}$/.test(c) ? c : 'error'; }

function shutdown(code) {
    if (closing) return;
    closing = true;
    if (monitor) monitor.stop();
    const done = () => process.exit(code);
    const t = setTimeout(done, 1500);
    Promise.resolve(proxy ? proxy.close() : null).then(() => { clearTimeout(t); done(); }, () => { clearTimeout(t); done(); });
}

function onMessage(m) {
    if (!m || typeof m !== 'object' || closing) return;
    const id = m.id;
    if (m.op === 'start') {
        if (!proxy) {
            const o = { log: log, port: m.port | 0, onEvent: (name, data) => {
                if (name === 'state') relaysNow = data.relays;
                send(Object.assign({ t: name }, data));
            } };
            if (m.ca) o.ca = m.ca;
            proxy = createStreamProxy(o);
            monitor = createLoopMonitor({ log: log, thresholdMs: m.stallMs > 0 ? m.stallMs : 500, fields: () => ({ relays: relaysNow }),
                onStall: s => send({ t: 'stall', ms: s.ms, relays: relaysNow }) });
            monitor.start();
            // memory for Core's diagnostics (diag.status relay.rssMB): now and every 30 s
            const mem = () => send({ t: 'mem', rss: process.memoryUsage().rss });
            mem();
            const mt = setInterval(mem, 30000);
            if (mt.unref) mt.unref();
        }
        // a restarted relay takes its tokens back before it listens: the player's reconnect never sees 404
        const restored = proxy.restore(m.restore);
        proxy.start().then(r => reply(id, { ok: true, port: r.port, restored: restored }), e => reply(id, { ok: false, code: codeOf(e) }));
        return;
    }
    if (!proxy) { if (id !== undefined) reply(id, { ok: false, code: 'ENOTSTARTED' }); return; }
    if (m.op === 'register') {
        const a = { url: m.url, headers: m.headers || {}, name: m.name };
        if (m.token) a.token = m.token;
        if (m.ageMs > 0) a.ageMs = m.ageMs;
        if (m.tls12 === true) a.tls12 = true;
        proxy.register(a).then(r => reply(id, { ok: true, token: r.token, url: r.url }), e => reply(id, { ok: false, code: codeOf(e) }));
    } else if (m.op === 'revoke') proxy.revoke(m.token);
    else if (m.op === 'revokeAll') proxy.revokeAll();
    else if (m.op === 'stats') {
        const st = proxy.stats();
        st.rss = process.memoryUsage().rss;
        st.loop = monitor ? monitor.stats() : null;
        reply(id, { ok: true, stats: st });
    } else if (m.op === 'close') {
        reply(id, { ok: true });
        shutdown(0);
    }
}

process.on('message', onMessage);
process.on('disconnect', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', e => {
    log.fatal('relay process failed', { code: codeOf(e) });
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 50);
});
if (!process.connected) {
    // started by hand: there is nobody to serve
    process.stderr.write('relay_main.js is started by cinedrive-core only\n');
    process.exit(64);
}
send({ t: 'ready', pid: process.pid, node: process.version });
