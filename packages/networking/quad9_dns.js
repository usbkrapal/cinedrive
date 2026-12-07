// SPDX-License-Identifier: MIT
'use strict';
// Name lookup at Quad9 for the TMDB hosts only (ADR-0031, setting tmdb.dns = 'quad9'). Node 8, builtins only.
//
//   const q = createQuad9Dns({});
//   q.resolve('api.themoviedb.org', cb(err, {addrs: ['a.b.c.d', ...], ttl, via: 'doh'|'plain'}))
//   q.reset()   empties the cache, forgets the last failure, closes the DNS connections (switch or link changed)
//
// - DNS over HTTPS first (RFC 8484, POST /dns-query), to 9.9.9.9 and 149.112.112.112 by address, certificate
//   checked for dns.quad9.net. Quad9 answers DoH over HTTP/2 only (HTTP/1.1 gets 505, measured 2026-12-07), so
//   this uses Node's http2 module (8.16.2 has it; it prints one ExperimentalWarning there).
// - Then plain DNS (port 53) at the same two servers. The plan of one lookup: DoH server 1 at once, DoH
//   server 2 after 1 s, plain 1 after 2 s, plain 2 after 2.7 s; the next step starts earlier when everything
//   started so far has failed. The first usable answer wins, the whole lookup ends after 4 s (ETIMEOUT).
// - CNAME targets: Quad9 sends the whole chain; a chain without an address is followed here, at Quad9 too.
// - Addresses that cannot be TMDB (0.x, 127.x, private, link-local, test, multicast: a forged or filtered
//   answer) are dropped; an answer with nothing else counts as a failure (EBOGUS).
// - Cache by TTL within 30 s..5 min; one lookup per name at a time. After a failure the next lookups fail at
//   once for `pauseMs` (30 s), so every request does not wait again; the caller then uses the normal lookup.
const dns = require('dns'), tls = require('tls'), net = require('net');

const SERVERS = ['9.9.9.9', '149.112.112.112'], SERVER_NAME = 'dns.quad9.net';
const MAX_REPLY = 8192, MAX_CHAIN = 6, IDLE_MS = 15000;

function coded(code) { return Object.assign(new Error(code), { code: code }); }
function dnsError(code, host) {
    return Object.assign(new Error('Quad9 lookup failed ' + code + ' ' + host), { code: code, errno: code, syscall: 'queryA', hostname: host, dnsSource: 'quad9' });
}
function safeCode(e, or) { const c = String((e && e.code) || ''); return /^[A-Z0-9_]{1,40}$/.test(c) ? c : or; }

/** A public unicast IPv4 address (the only kind TMDB can have). */
function isPublicV4(a) {
    if (net.isIP(String(a)) !== 4) return false;
    const p = a.split('.').map(Number), x = p[0], y = p[1], z = p[2];
    return !(x === 0 || x === 10 || x === 127 || x >= 224 || (x === 100 && y >= 64 && y < 128) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y < 32) ||
        (x === 192 && y === 168) || (x === 192 && y === 0 && (z === 0 || z === 2)) || (x === 198 && (y === 18 || y === 19)) || (x === 198 && y === 51 && z === 100) || (x === 203 && y === 0 && z === 113));
}

/** One A question, id 0 (RFC 8484 §4.1). */
function encodeQuery(host) {
    const labels = host.split('.').map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, 'latin1')]));
    return Buffer.concat([Buffer.from([0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0])].concat(labels, Buffer.from([0, 0, 1, 0, 1])));
}

/** @returns {{name: string, next: number}} the name at `at`, compression pointers followed (bounded) */
function readName(b, at) {
    const out = [];
    let next = -1;
    for (let i = 0; i < 64; i++) {
        if (at + 1 >= b.length && b[at] !== 0) break;
        const n = b[at];
        if (n >= 192) {
            if (next < 0) next = at + 2;
            at = b.readUInt16BE(at) & 0x3fff;
        } else if (n === 0) return { name: out.join('.').toLowerCase(), next: next < 0 ? at + 1 : next };
        else {
            if (n > 63 || at + 1 + n > b.length) break;
            out.push(b.toString('latin1', at + 1, at + 1 + n));
            at += 1 + n;
        }
    }
    throw coded('EBADRESP');
}

/** DNS answer -> {addrs, ttl, cname?} for `host`, following the CNAMEs inside it. Throws {code}. */
function parseAnswer(b, host) {
    if (b.length < 12 || !(b[2] & 0x80)) throw coded('EBADRESP');
    const rcode = b[3] & 15;
    if (rcode) throw coded({ 2: 'ESERVFAIL', 3: 'ENOTFOUND', 5: 'EREFUSED' }[rcode] || 'EBADRESP');
    const cnames = new Map(), as = [];
    let at = 12;
    for (let i = b.readUInt16BE(4); i > 0; i--) at = readName(b, at).next + 4;
    for (let i = b.readUInt16BE(6); i > 0; i--) {
        const n = readName(b, at), data = n.next + 10;
        if (data > b.length) throw coded('EBADRESP');
        const type = b.readUInt16BE(n.next), ttl = b.readUInt32BE(n.next + 4), len = b.readUInt16BE(n.next + 8);
        if (data + len > b.length) throw coded('EBADRESP');
        if (type === 5) cnames.set(n.name, { to: readName(b, data).name, ttl: ttl });
        else if (type === 1 && len === 4) as.push({ name: n.name, ttl: ttl, a: [b[data], b[data + 1], b[data + 2], b[data + 3]].join('.') });
        at = data + len;
    }
    let name = host, ttl = Infinity;
    for (let i = 0; i < 16 && cnames.has(name); i++) { ttl = Math.min(ttl, cnames.get(name).ttl); name = cnames.get(name).to; }
    const mine = as.filter(r => r.name === name);
    mine.forEach(r => { ttl = Math.min(ttl, r.ttl); });
    return { addrs: mine.map(r => r.a), ttl: isFinite(ttl) ? ttl : 0, cname: !mine.length && name !== host ? name : undefined };
}

/**
 * @param {{servers?: string[], dohPort?: number, ca?: *, Resolver?: Function, http2?: Object, clock?: function(): number,
 *          timeoutMs?: number, stepsMs?: number[], pauseMs?: number, accept?: function(string): boolean}} [opts] all for tests
 */
function createQuad9Dns(opts) {
    opts = opts || {};
    const servers = opts.servers || SERVERS, clock = opts.clock || Date.now, Resolver = opts.Resolver || dns.Resolver;
    const timeoutMs = opts.timeoutMs || 4000, pauseMs = opts.pauseMs === undefined ? 30000 : opts.pauseMs, accept = opts.accept || isPublicV4;
    const steps = opts.stepsMs || [0, 1000, 2000, 2700];
    let cache = new Map(), inflight = new Map(), sessions = new Map(), failed = null;

    function dropSession(server, s) {
        if (sessions.get(server) === s) sessions.delete(server);
        try { s.destroy(); } catch (e) { /* gone */ }
        try { s.cdSocket.destroy(); } catch (e) { /* gone */ }
    }
    function session(server) {
        let s = sessions.get(server);
        if (s && !s.destroyed && !s.closed) return s;
        const http2 = opts.http2 || require('http2');
        const socket = tls.connect({ host: server, port: opts.dohPort || 443, servername: SERVER_NAME, ALPNProtocols: ['h2'], ecdhCurve: 'auto', rejectUnauthorized: true, ca: opts.ca });
        // the socket's own code (ECONNREFUSED, CERT_...) says more than the session's
        socket.on('error', e => { if (s) s.cdError = safeCode(e, 'ETLS'); });
        s = http2.connect('https://' + SERVER_NAME, { createConnection: () => socket });
        s.cdSocket = socket;
        sessions.set(server, s);
        const forget = () => { if (sessions.get(server) === s) sessions.delete(server); };
        s.on('error', forget);
        s.on('goaway', forget);
        s.on('close', forget);
        s.setTimeout(IDLE_MS, () => dropSession(server, s));
        socket.unref();
        return s;
    }

    /** One DoH question. cb(err, {addrs, ttl, cname}) once, unless the returned function aborts it. */
    function askDoh(server, host, cb) {
        let s = null, over = false;
        const end = (err, r) => { if (over) return; over = true; cb(err, r); };
        try {
            s = session(server);
            const body = encodeQuery(host), chunks = [];
            let status = 0, size = 0;
            const req = s.request({ ':method': 'POST', ':authority': SERVER_NAME, ':path': '/dns-query', 'content-type': 'application/dns-message', accept: 'application/dns-message', 'content-length': body.length });
            // a moment later: the socket's own error may come after the stream's
            const fail = e => setImmediate(() => end(coded(s.cdError || safeCode(e, 'ECONNRESET'))));
            req.on('response', h => { status = h[':status']; });
            req.on('data', c => { size += c.length; if (size > MAX_REPLY) { end(coded('EBADRESP')); dropSession(server, s); } else chunks.push(c); });
            req.on('end', () => {
                if (!status) { fail(); return; }
                if (status !== 200) { end(coded('EDOH' + status)); return; }
                let r;
                try { r = parseAnswer(Buffer.concat(chunks), host); } catch (e) { end(coded(e instanceof RangeError ? 'EBADRESP' : safeCode(e, 'EBADRESP'))); return; }
                end(null, r);
            });
            req.on('error', fail);
            req.on('close', () => fail());
            req.end(body);
        } catch (e) { setImmediate(() => end(coded(safeCode(e, 'ENOHTTP2')))); }
        // a server that did not answer in time gets a fresh connection next time
        return () => { if (over) return; over = true; if (s) dropSession(server, s); };
    }

    function askPlain(server, host, cb) {
        let r = null, over = false;
        const end = (err, v) => { if (over) return; over = true; cb(err, v); };
        try {
            r = new Resolver();
            r.setServers([server]);
            r.resolve4(host, { ttl: true }, (err, recs) => {
                if (over) return;
                if (!err && recs && recs.length) { end(null, { addrs: recs.map(x => x.address), ttl: recs.reduce((m, x) => Math.min(m, x.ttl), 300) }); return; }
                if (err && err.code !== 'ENODATA') { end(coded(safeCode(err, 'EAI_FAIL'))); return; }
                r.resolveCname(host, (e2, names) => { if (e2 || !names || !names.length) end(coded('ENODATA')); else end(null, { addrs: [], ttl: 0, cname: String(names[0]).toLowerCase() }); });
            });
        } catch (e) { setImmediate(() => end(coded(safeCode(e, 'EAI_FAIL')))); }
        return () => { if (over) return; over = true; try { r.cancel(); } catch (e) { /* ignore */ } };
    }

    /** One server asked one way, CNAMEs followed there. Returns an abort function. */
    function attempt(ask, server, host, cb) {
        let stop = null, left = MAX_CHAIN;
        const go = name => {
            stop = ask(server, name, (err, r) => {
                if (err) { cb(err); return; }
                const good = r.addrs.filter(accept);
                if (good.length) cb(null, good, r.ttl);
                else if (r.addrs.length) cb(coded('EBOGUS'));
                else if (r.cname && --left > 0) go(r.cname);
                else cb(coded('ENODATA'));
            });
        };
        go(host);
        return () => stop();
    }

    function query(host, cb) {
        const waiting = inflight.get(host);
        if (waiting) { waiting.push(cb); return; }
        const list = [cb], table = inflight;
        table.set(host, list);
        const plan = servers.map(s => [askDoh, s, 'doh']).concat(servers.map(s => [askPlain, s, 'plain']));
        const stops = [], started = Date.now();
        let next = 0, open = 0, done = false, first = null, stepTimer = null;
        const finish = (err, v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearTimeout(stepTimer);
            stops.forEach(f => f());
            if (table === inflight) {                         // else reset() came in between: the old link's answer
                table.delete(host);
                if (err) failed = { code: err.code, at: clock() };
                else {
                    failed = null;
                    if (cache.size >= 64) cache.clear();
                    cache.set(host, { v: v, at: clock(), until: clock() + Math.max(30000, Math.min(300000, v.ttl * 1000)) });
                }
            }
            list.forEach(f => f(err, v));
        };
        function start() {
            clearTimeout(stepTimer);
            if (done || next >= plan.length) return;
            const p = plan[next++];
            open++;
            if (next < plan.length) stepTimer = setTimeout(start, Math.max(0, steps[next] - (Date.now() - started)));
            stops.push(attempt(p[0], p[1], host, (err, addrs, ttl) => {
                if (done) return;
                if (!err) { finish(null, { addrs: addrs, ttl: ttl, via: p[2] }); return; }
                open--;
                // a forged answer says more than "no connection"; otherwise the first cause stays
                if (!first || err.code === 'EBOGUS') first = err.code;
                if (open) return;
                if (next < plan.length) start(); else finish(dnsError(first, host));
            }));
        }
        const timer = setTimeout(() => finish(dnsError(first === 'EBOGUS' ? first : 'ETIMEOUT', host)), timeoutMs);
        start();
    }

    return {
        resolve: (host, cb) => {
            const hit = cache.get(host), now = clock();
            if (hit && now >= hit.at && now < hit.until) { process.nextTick(cb, null, hit.v); return; }
            if (failed && now >= failed.at && now - failed.at < pauseMs) { process.nextTick(cb, dnsError(failed.code, host)); return; }
            query(host, cb);
        },
        reset: () => {
            cache = new Map(); inflight = new Map(); failed = null;
            Array.from(sessions.keys()).forEach(k => dropSession(k, sessions.get(k)));
        }
    };
}

module.exports = { createQuad9Dns: createQuad9Dns, isPublicV4: isPublicV4, encodeQuery: encodeQuery, parseAnswer: parseAnswer, SERVERS: SERVERS, SERVER_NAME: SERVER_NAME };
