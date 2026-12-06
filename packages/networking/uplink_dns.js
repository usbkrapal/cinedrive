// SPDX-License-Identifier: MIT
'use strict';
// Name lookup through the mgu-uplink lease (Node 8 compatible, builtins only).
//
// On the car the head unit's own resolver (getaddrinfo -> /etc/resolv.conf) answers no internet
// names. mgu-uplink routes the registered uids (Core 3941, player 3942) to the internet and writes
// its DHCP lease, world-readable (0644 in a 0755 folder), to /run/mgu-uplink/lease.json while it
// is online: {interface, ip, prefix, router, dns[], leaseSeconds, updated}. Allowed processes must
// resolve names themselves through the lease's `dns` servers (IPv4 only: the uplink firewall lets
// only IPv4 out). Without a lease (desk, Docker, LAN, uplink not installed) the system resolver is
// used as before.
//
//   const u = createUplinkDns({ leasePath?, timeoutMs?, ... });
//   http.request({ lookup: u.lookup })   // same signature as dns.lookup(hostname, options, cb)
//   u.status() -> { lease, dnsServers, source: 'lease'|'system', updated?, lastError? }
//
// - IP literals answer at once; 'localhost' and *.localhost go to the system resolver.
// - The lease file is re-checked at most every `statEveryMs` (size, mtime, inode); a change (Wi-Fi
//   or hotspot switch, new `updated`) switches the servers, empties the cache and calls
//   onLeaseChange (http.js closes idle keep-alive sockets bound to the old link).
// - `dns` entries: 'a.b.c.d' or 'a.b.c.d:port' (IPv4 only); anything else is ignored.
// - Answers are cached by host for the record TTL clamped to [minTtlMs, maxTtlMs]; a failed lookup
//   may reuse an expired answer up to `staleMs` old. Concurrent lookups of one host share a query.
// - Each lease server gets its own Resolver per query: server k+1 is asked when server k failed or
//   after `serverTimeoutMs` (1.5 s) without an answer, like the player's dns.c (Node 8's c-ares would
//   wait 5 s per server). Deadline `timeoutMs` (default 4 s + 1.5 s per extra server, at most 8 s): code ETIMEOUT.
//   Errors keep the resolver's code (ENOTFOUND, ESERVFAIL, ECONNREFUSED, EREFUSED, ...), with
//   err.hostname and err.dnsSource = 'lease' | 'system'.
// - When lease DNS fails for a reason other than "no such name", the system resolver is tried once
//   with a short deadline (`systemFallbackMs`); if that fails too the lease error is returned.

const fs = require('fs'), dns = require('dns'), net = require('net');

const DEFAULT_LEASE = '/run/mgu-uplink/lease.json';
const MAX_LEASE_BYTES = 16384;
const MAX_DEADLINE_MS = 8000;          // default lease deadline cap (diag.net budgets 10 s for a lookup)
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOSTNAME = /^[A-Za-z0-9_]([A-Za-z0-9_-]{0,62})(\.[A-Za-z0-9_]([A-Za-z0-9_-]{0,62}))*\.?$/;
const NO_FALLBACK = { ENOTFOUND: 1, ENODATA: 1, ENONAME: 1, EBADNAME: 1 };

/** Lease `dns` entries -> setServers() strings (IPv4, optional :port). */
function parseDnsServers(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    list.slice(0, 8).forEach(x => {
        if (typeof x !== 'string') return;
        const s = x.trim();
        const m = /^([0-9.]{7,15})(?::(\d{1,5}))?$/.exec(s);
        if (!m || !IPV4.test(m[1])) return;
        if (m[2] !== undefined) {
            const port = Number(m[2]);
            if (!(port >= 1 && port <= 65535)) return;
            if (port !== 53) { if (out.indexOf(m[1] + ':' + port) < 0) out.push(m[1] + ':' + port); return; }
        }
        if (out.indexOf(m[1]) < 0) out.push(m[1]);
    });
    return out;
}

/** Lease JSON text -> {servers, updated} or null when it is not a usable lease. */
function parseLease(text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { return null; }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    return {
        servers: parseDnsServers(j.dns),
        updated: typeof j.updated === 'string' ? j.updated.slice(0, 40) : ''
    };
}

function dnsError(code, hostname, source, message) {
    const e = new Error((message || 'lookup failed') + ' ' + code + ' ' + hostname);
    e.code = code;
    e.errno = code;
    e.syscall = source === 'lease' ? 'queryA' : 'getaddrinfo';
    e.hostname = hostname;
    e.dnsSource = source;
    return e;
}

function safeCode(e) {
    const c = e && e.code ? String(e.code) : '';
    return /^[A-Z0-9_]{1,40}$/.test(c) ? c : 'EAI_FAIL';
}

/** Calls cb(err, address, family) or cb(err, [{address, family}]) as dns.lookup does. */
function answer(cb, all, addrs, family) {
    if (all) cb(null, addrs.map(a => ({ address: a, family: family })));
    else cb(null, addrs[0], family);
}

/**
 * @param {{leasePath?: string, timeoutMs?: number, serverTimeoutMs?: number, minTtlMs?: number, maxTtlMs?: number, staleMs?: number,
 *          maxEntries?: number, statEveryMs?: number, systemFallbackMs?: number, clock?: function(): number,
 *          fs?: Object, Resolver?: Function, systemLookup?: Function, onLeaseChange?: function(): void}} [opts]
 */
function createUplinkDns(opts) {
    opts = opts || {};
    const leasePath = opts.leasePath || DEFAULT_LEASE;
    const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 0;          // 0: 4 s + serverMs per extra server
    const serverMs = opts.serverTimeoutMs > 0 ? opts.serverTimeoutMs : 1500;
    const minTtl = opts.minTtlMs >= 0 ? opts.minTtlMs : 30000;
    const maxTtl = opts.maxTtlMs > 0 ? opts.maxTtlMs : 300000;
    const staleMs = opts.staleMs >= 0 ? opts.staleMs : 600000;
    const maxEntries = opts.maxEntries > 0 ? opts.maxEntries : 128;
    const statEveryMs = opts.statEveryMs >= 0 ? opts.statEveryMs : 1000;
    const fallbackMs = opts.systemFallbackMs >= 0 ? opts.systemFallbackMs : 1500;
    const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
    const F = opts.fs || fs;
    const Resolver = opts.Resolver || dns.Resolver;
    const systemLookup = opts.systemLookup || dns.lookup;

    let checkedAt = -Infinity, stamp = null, lease = null, resolver = null;   // resolver: lease usable
    let cache = new Map();         // host -> {addrs, at, expires}
    let inflight = new Map();      // host -> [cb(err, addrs)]
    let lastError = null;          // {code, host?, at}

    function refresh() {
        const now = clock();
        if (now - checkedAt < statEveryMs && now >= checkedAt) return;
        checkedAt = now;
        let st = null;
        try { st = F.statSync(leasePath); } catch (e) { st = null; }
        const s = st && st.isFile() && st.size <= MAX_LEASE_BYTES ? st.size + ':' + Number(st.mtime) + ':' + st.ino : null;
        if (s === stamp) return;
        let next = null;
        if (s) {
            try { next = parseLease(F.readFileSync(leasePath, 'utf8')); } catch (e) { next = null; }
        }
        const before = lease ? lease.servers.join(',') + '|' + lease.updated : '';
        const after = next ? next.servers.join(',') + '|' + next.updated : '';
        stamp = s;
        lease = next;
        if (before === after) return;
        resolver = null;
        if (lease && lease.servers.length) {
            try {
                const probe = new Resolver();             // validates the list; queries use their own
                probe.setServers(lease.servers);
                resolver = true;
            } catch (e) {
                resolver = null;
                lastError = { code: 'EBADLEASE', at: now };
            }
        }
        cache = new Map();
        inflight = new Map();      // late answers of the old link are dropped (see query())
        if (typeof opts.onLeaseChange === 'function' && before) { try { opts.onLeaseChange(); } catch (e) { /* ignore */ } }
    }

    function remember(host, addrs, ttlS) {
        const now = clock();
        const ttl = Math.max(minTtl, Math.min(maxTtl, ttlS > 0 ? ttlS * 1000 : minTtl));
        if (cache.size >= maxEntries && !cache.has(host)) cache.delete(cache.keys().next().value);
        cache.delete(host);
        cache.set(host, { addrs: addrs, at: now, expires: now + ttl });
    }

    function system(host, family, all, deadlineMs, cb) {
        let done = false, timer = null;
        const finish = (err, addrs, fam) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            cb(err, addrs, fam);
        };
        if (deadlineMs > 0) timer = setTimeout(() => finish(dnsError('ETIMEOUT', host, 'system', 'lookup timed out')), deadlineMs);
        try {
            systemLookup(host, { family: family || 0, all: true }, (err, list) => {
                if (err) { finish(dnsError(safeCode(err), host, 'system')); return; }
                const arr = Array.isArray(list) ? list : [{ address: list, family: family || 4 }];
                if (!arr.length) { finish(dnsError('ENOTFOUND', host, 'system')); return; }
                finish(null, arr.map(x => x.address), arr[0].family || 4);
            });
        } catch (e) { finish(dnsError(safeCode(e), host, 'system')); }
    }

    // One lease query per host at a time; every waiter gets the same answer. Each lease server gets its
    // own Resolver (Node 8 c-ares waits 5 s per server before it moves on, longer than our deadline):
    // server 1 is asked at once, server k+1 when server k has failed or after `serverMs` without an
    // answer (the plan of the player's dns.c); a slow server that answers later still counts. "No such
    // name" is final; other errors move on. At the end every started Resolver is cancelled, so
    // abandoned queries do not pile up (the Resolvers are never shared).
    function query(host, cb) {
        const waiting = inflight.get(host);
        if (waiting) { waiting.push(cb); return; }
        const list = [cb];
        const table = inflight;
        table.set(host, list);
        const servers = lease ? lease.servers.slice() : [];
        const deadline = timeoutMs > 0 ? timeoutMs : Math.min(MAX_DEADLINE_MS, serverMs * Math.max(0, servers.length - 1) + 4000);
        const step = Math.max(1, Math.min(serverMs, Math.floor(deadline / Math.max(1, servers.length))));
        const started = [];
        let done = false, next = 0, failed = 0, firstError = null, stepTimer = null;
        const finish = (err, addrs, ttl) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (stepTimer) clearTimeout(stepTimer);
            if (table.get(host) === list) table.delete(host);
            if (!err && table === inflight) remember(host, addrs, ttl);
            started.forEach(r => { try { if (r) r.cancel(); } catch (e) { /* ignore */ } });
            list.forEach(f => f(err, addrs));
        };
        const failOne = err => {
            if (done) return;
            failed++;
            if (!firstError || (firstError.code === 'ETIMEOUT' && err.code !== 'ETIMEOUT')) firstError = err;
            if (NO_FALLBACK[err.code]) { finish(err); return; }
            if (next < servers.length) { startNext(); return; }
            if (failed >= started.length) finish(firstError);
        };
        function startNext() {
            if (done || next >= servers.length) return;
            if (stepTimer) { clearTimeout(stepTimer); stepTimer = null; }
            const server = servers[next++];
            let r;
            try {
                r = new Resolver();
                r.setServers([server]);
            } catch (e) { started.push(null); failOne(dnsError('EBADLEASE', host, 'lease')); return; }
            started.push(r);
            if (next < servers.length) stepTimer = setTimeout(startNext, step);
            try {
                r.resolve4(host, { ttl: true }, (err, recs) => {
                    if (done) return;
                    if (err) { failOne(dnsError(safeCode(err), host, 'lease')); return; }
                    const addrs = (recs || []).map(x => (typeof x === 'string' ? x : x && x.address)).filter(a => typeof a === 'string' && IPV4.test(a));
                    if (!addrs.length) { failOne(dnsError('ENOTFOUND', host, 'lease')); return; }
                    const ttl = (recs || []).reduce((m, x) => (x && x.ttl >= 0 ? Math.min(m, x.ttl) : m), Infinity);
                    finish(null, addrs, isFinite(ttl) ? ttl : 0);
                });
            } catch (e) { failOne(dnsError(safeCode(e), host, 'lease')); }
        }
        const timer = setTimeout(() => finish(firstError && firstError.code !== 'ETIMEOUT' ? firstError : dnsError('ETIMEOUT', host, 'lease', 'query timed out')), deadline);
        if (!servers.length) { finish(dnsError('EBADLEASE', host, 'lease')); return; }
        startNext();
    }

    /**
     * dns.lookup-compatible: lookup(hostname, [options|family], cb).
     * options: {family: 0|4|6, all: bool, hints} (hints ignored for lease answers).
     */
    function lookup(hostname, options, cb) {
        if (typeof options === 'function') { cb = options; options = {}; }
        if (typeof options === 'number') options = { family: options };
        options = options || {};
        const all = options.all === true;
        const family = options.family === 4 || options.family === 6 ? options.family : 0;
        const host = String(hostname || '').replace(/^\[|\]$/g, '');
        const reply = (err, addrs, fam) => process.nextTick(() => { if (err) cb(err); else answer(cb, all, addrs, fam); });
        const ipv = net.isIP(host);
        if (ipv) { reply(null, [host], ipv); return; }
        const lower = host.toLowerCase().replace(/\.$/, '');
        refresh();
        if (!resolver || lower === 'localhost' || /\.localhost$/.test(lower) || family === 6) {
            system(host, family, all, 0, (err, addrs, fam) => {
                if (err && resolver) lastError = { code: err.code, at: clock() };
                reply(err, addrs, fam);
            });
            return;
        }
        if (!host || host.length > 253 || !HOSTNAME.test(host)) { reply(dnsError('ENOTFOUND', host, 'lease', 'bad hostname')); return; }
        const hit = cache.get(lower);
        if (hit && clock() < hit.expires && clock() >= hit.at) { reply(null, hit.addrs, 4); return; }
        query(lower, (err, addrs) => {
            if (!err) { reply(null, addrs, 4); return; }
            const old = cache.get(lower);
            if (old && clock() - old.at <= staleMs + (old.expires - old.at)) { reply(null, old.addrs, 4); return; }
            if (NO_FALLBACK[err.code]) { lastError = { code: err.code, at: clock() }; reply(err); return; }
            system(host, 4, all, fallbackMs, (e2, a2, f2) => {
                if (!e2) { reply(null, a2, f2); return; }
                lastError = { code: err.code, at: clock() };
                reply(err);
            });
        });
    }

    return {
        lookup: lookup,
        /** For diag.status: no addresses, only counts and where names come from. */
        status: () => {
            refresh();
            const out = { lease: !!lease, dnsServers: lease ? lease.servers.length : 0, source: resolver ? 'lease' : 'system' };
            if (lease && lease.updated) out.updated = lease.updated;
            if (lastError) out.lastError = { code: lastError.code, at: lastError.at };
            return out;
        },
        leasePath: leasePath,
        _cacheSize: () => cache.size
    };
}

let shared = null;
/** The process-wide instance (lease path from CINEDRIVE_UPLINK_LEASE, for desk tests only). */
function defaultUplinkDns(extra) {
    if (!shared) {
        const env = process.env.CINEDRIVE_UPLINK_LEASE;
        shared = createUplinkDns(Object.assign({ leasePath: env && env.charAt(0) === '/' ? env : DEFAULT_LEASE }, extra || {}));
    }
    return shared;
}

module.exports = {
    createUplinkDns: createUplinkDns, defaultUplinkDns: defaultUplinkDns,
    parseLease: parseLease, parseDnsServers: parseDnsServers, DEFAULT_LEASE: DEFAULT_LEASE
};
