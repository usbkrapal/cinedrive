// SPDX-License-Identifier: MIT
'use strict';
// Who is asked for the addresses of the TMDB hosts (ADR-0031). Used by Core's TMDB API and picture requests only;
// parsers, TorrServer and reports keep the normal lookup (uplink_dns.js).
//
//   const t = createTmdbDns({ mode: () => 'auto' | 'quad9', lookup, dnsStatus, quad9?, agent?, closeIdle? });
//   t.http(http)     the transport with this lookup (and, for quad9, its own keep-alive pool `agent`)
//   t.lookup         dns.lookup-compatible
//   t.changed()      the switch was changed: caches, DNS connections and idle sockets are dropped
//   t.status()       {mode, used?: 'lease'|'system'|'quad9_doh'|'quad9_plain', cause?}; cause = why Quad9 failed
//                    (then `used` is the normal lookup that stood in). No names, no addresses.
// - auto: the normal lookup, untouched. When a request then fails and the last answer for that host held only
//   0.x / 127.x addresses (a filtering resolver), the failure is reported as a DNS one, cause EDNSBLOCK.
// - quad9: names under themoviedb.org and tmdb.org are looked up at Quad9; when that fails, normally.
const { createQuad9Dns } = require('./quad9_dns');

const ZONES = /(^|\.)(themoviedb\.org|tmdb\.org)$/;
const SINK = /^(0|127)\./;

function createTmdbDns(opts) {
    const quad9 = opts.quad9 || createQuad9Dns();
    const mode = () => (opts.mode() === 'quad9' ? 'quad9' : 'auto');
    const blocked = new Map();                  // host -> its last normal answer was a sinkhole
    let used = null, cause = null, link = null, gen = 0;

    function normalStatus() {
        try { return (opts.dnsStatus && opts.dnsStatus()) || {}; } catch (e) { return {}; }
    }
    function normal(host, o, cb, g) {
        const source = normalStatus().source === 'lease' ? 'lease' : 'system';
        if (g === gen) used = source;
        opts.lookup(host, o, (err, a, family) => {
            const list = err ? [] : Array.isArray(a) ? a.map(x => x.address) : [a];
            if (g === gen) blocked.set(String(host).toLowerCase(), list.length > 0 && list.every(x => SINK.test(x)));
            if (err) cb(err); else cb(null, a, family);
        });
    }
    function lookup(hostname, o, cb) {
        if (typeof o === 'function') { cb = o; o = {}; }
        if (typeof o === 'number') o = { family: o };
        o = o || {};
        const host = String(hostname || '').toLowerCase().replace(/\.$/, ''), g = gen;
        if (!ZONES.test(host)) { opts.lookup(hostname, o, cb); return; }
        if (mode() !== 'quad9' || o.family === 6) { normal(hostname, o, cb, g); return; }
        // another Wi-Fi or hotspot: the old link's answers and failures do not count
        const st = normalStatus(), now = (st.source || '') + '|' + (st.updated || '');
        if (link !== null && link !== now) quad9.reset();
        link = now;
        quad9.resolve(host, (err, r) => {
            if (g === gen) cause = err ? err.code : null;
            if (err) { normal(hostname, o, cb, g); return; }
            if (g === gen) { used = r.via === 'doh' ? 'quad9_doh' : 'quad9_plain'; blocked.delete(host); }
            if (o.all) cb(null, r.addrs.map(a => ({ address: a, family: 4 }))); else cb(null, r.addrs[0], 4);
        });
    }
    function request(http, o) {
        const x = Object.assign({}, o, { lookup: lookup });
        if (opts.agent && mode() === 'quad9') x.agent = opts.agent;
        return http.request(x).catch(e => {
            const m = /^https:\/\/([^/:]+)/.exec(String(o.url));
            if (e && (e.code === 'ENET' || e.code === 'ETIMEDOUT') && m && blocked.get(m[1])) Object.assign(e, { code: 'ENET', dns: true, tls: false, cause: 'EDNSBLOCK' });
            throw e;
        });
    }
    return {
        lookup: lookup,
        http: http => ({ request: o => request(http, o) }),
        changed: () => {
            gen++;
            used = cause = null;
            blocked.clear();
            quad9.reset();
            if (opts.closeIdle) opts.closeIdle();
        },
        status: () => {
            const s = { mode: mode() };
            if (used) s.used = used;
            if (cause && s.mode === 'quad9') s.cause = cause;
            return s;
        }
    };
}

module.exports = { createTmdbDns: createTmdbDns };
