// SPDX-License-Identifier: MIT
// Rate limits and de-duplication in one Durable Object ("ReportGate", binding REPORT_GATE, README
// "Rate limits"): per client network per UTC hour and for everyone per UTC day, plus "already sent"
// and "being sent" report ids.
//
// Why a Durable Object: a DO is a single instance with a single JS thread. The whole check-and-count
// runs synchronously on the in-memory copy of the state (no await between reading and writing), so
// concurrent requests are counted one by one and no burst can overshoot a limit. (Workers KV, used
// before, has no atomic increment and is eventually consistent: a parallel burst passed in full.)
// The Workers Rate Limiting binding only supports 10 s / 60 s periods, so it cannot hold hour/day caps.
//
// Client addresses are never stored: the key is HMAC-SHA256(network) keyed with a Worker secret, cut to
// 16 hex. IPv6 clients are keyed by their /64 (one subscriber usually owns a whole /64), IPv4 by address.

export const DEFAULT_LIMITS = { perIpHour: 5, globalDay: 50 };
export const SEEN_TTL_S = 7 * 86400;
export const PENDING_TTL_S = 120;
const HOUR = 3600, DAY = 86400;

export function limitsFrom(env) {
    const n = (v, d) => { const x = parseInt(v, 10); return x > 0 ? x : d; };
    return { perIpHour: n(env.RL_PER_IP_HOUR, DEFAULT_LIMITS.perIpHour), globalDay: n(env.RL_GLOBAL_DAY, DEFAULT_LIMITS.globalDay) };
}

/** Expands an IPv6 text form into 8 numbers; null when it is not IPv6. */
function v6Groups(ip) {
    let s = String(ip).trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    if (s.indexOf(':') < 0) return null;
    const v4 = s.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (v4) {
        const o = v4[2].split('.').map(Number);
        if (o.some(x => x > 255)) return null;
        s = v4[1] + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
    if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
    const all = head.concat(new Array(fill).fill('0'), tail);
    if (all.length !== 8 || all.some(g => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
    return all.map(g => parseInt(g, 16));
}

/**
 * The network a limit applies to: IPv4 address, IPv4 inside an IPv4-mapped IPv6 address, or the /64
 * prefix of an IPv6 address (a client can pick any of 2^64 addresses in its own /64).
 */
export function clientNetwork(ip) {
    const g = v6Groups(ip);
    if (!g) return 'v4:' + String(ip || 'unknown').trim();
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
        return 'v4:' + [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
    }
    return 'v6:' + g.slice(0, 4).map(x => x.toString(16)).join(':') + '::/64';
}

export async function hashIp(ip, secret) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode('cinedrive-rl:' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(clientNetwork(ip))));
    let hex = '';
    for (let i = 0; i < 8; i++) hex += mac[i].toString(16).padStart(2, '0');
    return hex;
}

function emptyState() { return { hour: -1, ip: {}, day: -1, dayN: 0, seen: {}, pending: {} }; }

/**
 * Pure state step (synchronous: this is what makes the DO atomic). Mutates `st`.
 * reserve → {ok:true} | {ok:false, dup:true} | {ok:false, scope:'ip'|'global'|'busy', retryAfter}
 */
export function reserve(st, req, limits) {
    const now = Math.floor(req.now / 1000), hour = Math.floor(now / HOUR), day = Math.floor(now / DAY);
    for (const id of Object.keys(st.seen)) if (now - st.seen[id] > SEEN_TTL_S) delete st.seen[id];
    for (const id of Object.keys(st.pending)) if (now - st.pending[id] > PENDING_TTL_S) delete st.pending[id];
    if (st.hour !== hour) { st.hour = hour; st.ip = {}; }
    if (st.day !== day) { st.day = day; st.dayN = 0; }
    if (st.seen[req.id] !== undefined) return { ok: false, dup: true };
    if (st.pending[req.id] !== undefined) return { ok: false, scope: 'busy', retryAfter: 60 };
    const ipN = st.ip[req.ipHash] || 0;
    if (ipN >= limits.perIpHour) return { ok: false, scope: 'ip', retryAfter: (hour + 1) * HOUR - now };
    if (st.dayN >= limits.globalDay) return { ok: false, scope: 'global', retryAfter: (day + 1) * DAY - now };
    st.ip[req.ipHash] = ipN + 1;
    st.dayN += 1;
    st.pending[req.id] = now;
    return { ok: true };
}

/** After the Telegram call: sent → remembered for SEEN_TTL_S; not sent → may be retried (the quota stays used). */
export function finish(st, req) {
    delete st.pending[req.id];
    if (req.sent) st.seen[req.id] = Math.floor(req.now / 1000);
    return { ok: true };
}

/**
 * Durable Object class (classic fetch interface, so it needs no `cloudflare:workers` import and runs in
 * plain Node tests with a FAKE state). One instance (name "global") serves all requests: the volume is
 * at most RL_GLOBAL_DAY sends per day.
 */
export class ReportGate {
    constructor(ctx, env) {
        this.ctx = ctx;
        this.env = env;
        this.st = null;
        this.ready = ctx.blockConcurrencyWhile(async () => {
            this.st = (await ctx.storage.get('state')) || emptyState();
        });
    }

    async fetch(request) {
        await this.ready;
        const url = new URL(request.url);
        const body = await request.json();
        let out;
        // From here to the put(): no await, so no other request can interleave.
        if (url.pathname === '/reserve') out = reserve(this.st, body, limitsFrom(this.env || {}));
        else if (url.pathname === '/finish') out = finish(this.st, body);
        else return new Response('not found', { status: 404 });
        await this.ctx.storage.put('state', this.st);
        return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
    }
}

/** Calls the single global gate object. */
export async function gateCall(ns, op, body) {
    const stub = ns.get(ns.idFromName('global'));
    const res = await stub.fetch('https://gate/' + op, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error('gate ' + op + ' HTTP ' + res.status);
    return res.json();
}
