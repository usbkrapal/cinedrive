// SPDX-License-Identifier: MIT
'use strict';
// quad9_dns + tmdb_dns (ADR-0031): the TMDB names at a FAKE Quad9 on loopback (DoH over HTTP/2 with a FIXTURE
// certificate, and plain DNS through a FAKE Resolver). No test contacts the real Quad9.
const assert = require('assert');
const { describe, it, before, after, afterEach } = require('../../../test/run');
const Q = require('../quad9_dns');
const H = require('../http');
const { createTmdbDns } = require('../tmdb_dns');
const tmp = require('../../../test/lib/tmp');
const fakeTls = require('./fake_tls');
/** A FIXTURE certificate for one name (key and cert in memory). */
function makeCert(dnsName) { const c = fakeTls.makeFakeCert([dnsName]); if (c) tmp.rmrf(c.dir); return c; }

const API = 'api.themoviedb.org', IMG = 'image.tmdb.org';
const name = n => Buffer.concat(n.split('.').map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])).concat(Buffer.from([0])));
const u16 = n => Buffer.from([n >> 8, n & 255]);
/** FIXTURE DNS answer: recs [[owner, 'A'|'CNAME', value, ttl]]. */
function answer(q, recs, rcode) {
    return Buffer.concat([u16(0), Buffer.from([0x81, 0x80 | (rcode || 0)]), u16(1), u16(recs.length), u16(0), u16(0), name(q), u16(1), u16(1)].concat(recs.map(r => {
        const data = r[1] === 'A' ? Buffer.from(r[2].split('.').map(Number)) : name(r[2]);
        // the question's name as a compression pointer, like real servers do
        return Buffer.concat([r[0] === q ? Buffer.from([0xc0, 12]) : name(r[0]), u16(r[1] === 'A' ? 1 : 5), u16(1), u16(0), u16(r[3] || 60), u16(data.length), data]);
    })));
}
const ask = (q, h) => new Promise(resolve => q.resolve(h, (err, v) => resolve({ err: err && err.code, v: v })));
/** FAKE dns.Resolver: table host -> [addresses] | error code | undefined (never answers); log of [server, host]. */
function fakeResolver(table, log) {
    return function () {
        let server = null;
        this.setServers = s => { server = s[0]; };
        this.cancel = () => {};
        this.resolve4 = (h, o, cb) => {
            log.push([server, h]);
            const r = table[h];
            if (Array.isArray(r)) setImmediate(cb, null, r.map(a => ({ address: a, ttl: 60 })));
            else if (r) setImmediate(cb, Object.assign(new Error(r), { code: r.replace(/:.*/, '') }));
        };
        this.resolveCname = (h, cb) => { const m = /:(.*)/.exec(table[h] || ''); setImmediate(cb, m ? null : new Error('none'), m ? [m[1]] : undefined); };
    };
}
const NO_H2 = { connect: () => { throw Object.assign(new Error('off'), { code: 'ENOHTTP2' }); } };

describe('networking/quad9_dns: wire format and address filter', () => {
    it('query: one A question; answer: the CNAME chain is followed, other names are ignored, the lowest TTL counts', () => {
        assert.strictEqual(Q.encodeQuery('a.bc').toString('hex'), '000001000001000000000000' + '0161' + '026263' + '00' + '00010001');
        const r = Q.parseAnswer(answer(IMG, [[IMG, 'CNAME', 'x.cdn.test', 20], ['other.test', 'A', '198.41.0.9'], ['x.cdn.test', 'A', '198.41.0.4', 90]]), IMG);
        assert.deepStrictEqual(r, { addrs: ['198.41.0.4'], ttl: 20, cname: undefined });
        assert.strictEqual(Q.parseAnswer(answer(IMG, [[IMG, 'CNAME', 'x.cdn.test']]), IMG).cname, 'x.cdn.test');
    });
    it('error codes and damaged answers: a code, never a crash or an endless loop', () => {
        const code = b => { try { return Q.parseAnswer(b, API); } catch (e) { return e instanceof RangeError ? 'RANGE' : e.code; } };
        assert.strictEqual(code(answer(API, [], 3)), 'ENOTFOUND');
        assert.strictEqual(code(answer(API, [], 2)), 'ESERVFAIL');
        const ok = answer(API, [[API, 'A', '198.41.0.4']]);
        for (let i = 0; i < ok.length; i++) assert.ok(typeof code(ok.slice(0, i)) === 'string', 'cut at ' + i);
        const loop = Buffer.concat([ok.slice(0, 12), Buffer.from([0xc0, 12, 0, 1, 0, 1])]);
        assert.strictEqual(code(loop), 'EBADRESP');
    });
    it('only public unicast IPv4 addresses are accepted', () => {
        ['0.0.0.0', '10.1.2.3', '127.0.0.1', '100.64.0.1', '169.254.1.1', '172.16.0.1', '172.31.9.9', '192.168.1.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.5', '224.0.0.1', '255.255.255.255', '::1', 'x', undefined].forEach(a => assert.strictEqual(Q.isPublicV4(a), false, String(a)));
        ['9.9.9.9', '172.32.0.1', '100.128.0.1', '99.84.152.85', '192.0.1.1'].forEach(a => assert.strictEqual(Q.isPublicV4(a), true, a));
    });
});

describe('networking/quad9_dns: DoH over HTTP/2 (FAKE server)', () => {
    let cert, srv, port, reply, seen, conns, q;
    before(async function () {
        cert = makeCert(Q.SERVER_NAME);
        if (!cert) this.skip('openssl CLI not available');
        srv = require('http2').createSecureServer({ key: cert.key, cert: cert.cert });
        conns = [];
        srv.on('session', s => { conns.push(s); s.on('error', () => {}); });
        srv.on('stream', (st, h) => {
            const c = [];
            st.on('error', () => {});
            st.on('data', x => c.push(x));
            st.on('end', () => {
                seen.push([h[':method'], h[':path'], h['content-type'], h[':authority'], Buffer.concat(c).toString('hex')]);
                const r = reply(Buffer.concat(c));
                if (!r) return;
                st.respond({ ':status': r.status || 200, 'content-type': 'application/dns-message' });
                st.end(r.body || r);
            });
        });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        port = srv.address().port;
    });
    after(() => { if (srv) { conns.forEach(s => s.destroy()); srv.close(); } });
    afterEach(() => { if (q) q.reset(); q = null; });
    const make = (extra, log, table) => {
        seen = [];
        return Q.createQuad9Dns(Object.assign({ servers: ['127.0.0.1'], dohPort: port, ca: cert.cert, Resolver: fakeResolver(table || {}, log || []), stepsMs: [0, 300], timeoutMs: 900 }, extra || {}));
    };

    it('asks by RFC 8484 POST; the answer is cached and one connection is kept; concurrent lookups share a question', async () => {
        const log = [];
        q = make(null, log);
        reply = () => answer(API, [[API, 'A', '198.41.0.4'], [API, 'A', '10.0.0.1']]);
        const r = await Promise.all([ask(q, API), ask(q, API)]);
        assert.deepStrictEqual(r.map(x => [x.err, x.v.addrs, x.v.via]), [[null, ['198.41.0.4'], 'doh'], [null, ['198.41.0.4'], 'doh']]);
        assert.deepStrictEqual(seen, [['POST', '/dns-query', 'application/dns-message', Q.SERVER_NAME, Q.encodeQuery(API).toString('hex')]]);
        const n = conns.length;
        await ask(q, API);
        assert.strictEqual(seen.length, 1, 'cached');
        reply = () => answer(IMG, [[IMG, 'A', '198.41.0.5']]);
        assert.deepStrictEqual((await ask(q, IMG)).v.addrs, ['198.41.0.5']);
        assert.strictEqual(conns.length, n, 'same connection');
        assert.deepStrictEqual(log, [], 'no plain DNS');
        q.reset();
        reply = () => answer(API, [[API, 'A', '198.41.0.6']]);
        assert.deepStrictEqual((await ask(q, API)).v.addrs, ['198.41.0.6'], 'reset empties the cache');
        assert.strictEqual(conns.length, n + 1, 'and closes the connection');
    });
    it('a CNAME without an address is followed at Quad9 too', async () => {
        q = make();
        reply = b => (b.toString('latin1').indexOf('cdn') > 0 ? answer('x.cdn.test', [['x.cdn.test', 'A', '198.41.0.7']]) : answer(IMG, [[IMG, 'CNAME', 'x.cdn.test']]));
        const r = await ask(q, IMG);
        assert.deepStrictEqual([r.v.addrs, seen.length], [['198.41.0.7'], 2]);
    });
    it('a wrong certificate, an HTTP error, a silent server or a forged address: plain DNS at the same server', async () => {
        const table = { [API]: ['198.41.0.8'] };
        for (const x of [['certificate', { ca: undefined }, () => answer(API, [[API, 'A', '198.41.0.1']])], ['505', null, () => ({ status: 505, body: Buffer.from('no') })],
            ['silent', null, () => null], ['0.0.0.0', null, () => answer(API, [[API, 'A', '0.0.0.0']])]]) {
            const log = [];
            q = make(x[1], log, table);
            reply = x[2];
            const r = await ask(q, API);
            assert.deepStrictEqual([r.err, r.v && r.v.addrs, r.v && r.v.via, log], [null, ['198.41.0.8'], 'plain', [['127.0.0.1', API]]], x[0]);
            q.reset();
        }
    });
    it('a server certificate for another name is refused', async () => {
        const log = [], other = makeCert('other.fixture.invalid');
        const s2 = require('http2').createSecureServer({ key: other.key, cert: other.cert });
        let asked = 0;
        s2.on('stream', st => { asked++; st.on('error', () => {}); });
        s2.on('sessionError', () => {});
        await new Promise(r => s2.listen(0, '127.0.0.1', r));
        q = make({ dohPort: s2.address().port, ca: other.cert }, log, { [API]: 'ECONNREFUSED' });
        const r = await ask(q, API);
        s2.close();
        assert.ok(/ALTNAME|ECONNRESET|ETLS/.test(r.err), r.err);
        assert.strictEqual(asked, 0);
    });
});

describe('networking/quad9_dns: plain DNS and failures', () => {
    it('no HTTP/2 module: plain DNS; ENODATA with a CNAME is followed', async () => {
        const log = [], q = Q.createQuad9Dns({ servers: ['192.0.2.9'], dohPort: 1, http2: NO_H2, Resolver: fakeResolver({ [IMG]: 'ENODATA:x.cdn.test', 'x.cdn.test': ['198.41.0.4'] }, log) });
        assert.deepStrictEqual((await ask(q, IMG)).v.addrs, ['198.41.0.4']);
        assert.deepStrictEqual(log.map(x => x[1]), [IMG, 'x.cdn.test']);
    });
    it('nothing answers: ETIMEOUT inside the deadline, then at once during the pause, asked again after it', async () => {
        let now = 1000;
        const log = [], q = Q.createQuad9Dns({ servers: ['127.0.0.1'], dohPort: 1, http2: NO_H2, Resolver: fakeResolver({}, log), timeoutMs: 120, clock: () => now });
        let t = Date.now();
        assert.strictEqual((await ask(q, API)).err, 'ETIMEOUT');
        assert.ok(Date.now() - t < 1000);
        t = Date.now();
        assert.strictEqual((await ask(q, IMG)).err, 'ETIMEOUT');
        assert.ok(Date.now() - t < 80);
        assert.strictEqual(log.length, 1);
        now += 30001;
        await ask(q, IMG);
        assert.strictEqual(log.length, 2);
    });
    it('only forged answers: EBOGUS', async () => {
        const q = Q.createQuad9Dns({ servers: ['127.0.0.1'], dohPort: 1, http2: NO_H2, Resolver: fakeResolver({ [API]: ['127.0.0.1', '0.0.0.0'] }, []) });
        assert.strictEqual((await ask(q, API)).err, 'EBOGUS');
    });
});

describe('networking/tmdb_dns: who is asked', () => {
    let mode, normal, quad, q9, st, resets, t, closed;
    const start = () => {
        mode = 'quad9'; normal = []; quad = []; resets = 0; closed = 0; st = { source: 'lease', updated: 'a' };
        q9 = { err: null, addrs: ['198.41.0.4'] };
        t = createTmdbDns({ mode: () => mode, dnsStatus: () => st, agent: 'ALT', closeIdle: () => { closed++; },
            lookup: (h, o, cb) => { normal.push(h); const a = normal.sink ? '0.0.0.0' : '198.41.0.99'; if (o.all) cb(null, [{ address: a, family: 4 }]); else cb(null, a, 4); },
            quad9: { resolve: (h, cb) => { quad.push(h); if (q9.err) cb({ code: q9.err }); else cb(null, { addrs: q9.addrs, via: 'doh' }); }, reset: () => { resets++; } } });
    };
    const look = (h, o) => new Promise((resolve, reject) => t.lookup(h, o || {}, (e, a, f) => (e ? reject(e) : resolve(f ? [a, f] : a))));

    it('auto: the normal lookup only; quad9: the two TMDB zones only', async () => {
        start();
        mode = 'auto';
        assert.deepStrictEqual(await look(API), ['198.41.0.99', 4]);
        assert.deepStrictEqual([quad.length, t.status()], [0, { mode: 'auto', used: 'lease' }]);
        mode = 'quad9';
        assert.deepStrictEqual(await look(API), ['198.41.0.4', 4]);
        assert.deepStrictEqual(await look(IMG + '.', { all: true }), [{ address: '198.41.0.4', family: 4 }]);
        assert.deepStrictEqual(t.status(), { mode: 'quad9', used: 'quad9_doh' });
        for (const h of ['parser.fixture.invalid', 'themoviedb.org.fixture.invalid', 'nottmdb.org', '127.0.0.1']) await look(h);
        assert.deepStrictEqual(quad, [API, IMG]);
    });
    it('Quad9 fails: the normal lookup stands in and the cause is kept; another link forgets Quad9 answers', async () => {
        start();
        q9.err = 'ETIMEOUT';
        assert.deepStrictEqual(await look(API), ['198.41.0.99', 4]);
        assert.deepStrictEqual(t.status(), { mode: 'quad9', used: 'lease', cause: 'ETIMEOUT' });
        st = { source: 'lease', updated: 'b' };
        q9.err = null;
        await look(API);
        assert.strictEqual(resets, 1);
        t.changed();
        assert.deepStrictEqual([t.status(), resets, closed], [{ mode: 'quad9' }, 2, 1]);
    });
    it('requests: own keep-alive pool for quad9; a sinkhole answer + a failed request = DNS failure EDNSBLOCK; a working one is left alone', async () => {
        start();
        const sent = [];
        let fail = true;
        const http = t.http({ request: o => { sent.push(o); return new Promise((ok, no) => o.lookup(API, {}, () => (fail ? no(Object.assign(new Error('x'), { code: 'ENET', tls: true, cause: 'EPROTO' })) : ok('fine')))); } });
        const go = () => http.request({ url: 'https://' + API + '/3/x' }).then(v => v, e => [e.code, e.dns, e.tls, e.cause]);
        assert.deepStrictEqual(await go(), ['ENET', undefined, true, 'EPROTO']);
        mode = 'auto'; normal.sink = true;
        assert.deepStrictEqual(await go(), ['ENET', true, false, 'EDNSBLOCK']);
        fail = false;
        assert.strictEqual(await go(), 'fine');
        assert.deepStrictEqual(sent.map(o => o.agent), ['ALT', undefined, undefined]);
    });
    it('a wrong address cannot get a request: TLS is checked for the TMDB host name', async function () {
        const cert = makeCert('other.fixture.invalid');
        if (!cert) this.skip('openssl CLI not available');
        let got = 0;
        const srv = require('https').createServer({ key: cert.key, cert: cert.cert }, (req, res) => { got++; res.end('{}'); });
        srv.on('tlsClientError', () => {});
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        start();
        q9.addrs = ['127.0.0.1'];
        t = createTmdbDns({ mode: () => 'quad9', lookup: () => assert.fail('normal lookup'), quad9: { resolve: (h, cb) => cb(null, { addrs: ['127.0.0.1'], via: 'doh' }), reset: () => {} }, agent: H.agents.alt });
        const e = await t.http(H).request({ url: 'https://' + API + ':' + srv.address().port + '/3/x?api_key=FIXTURE', ca: cert.cert }).then(() => null, x => x);
        srv.close();
        assert.ok(e && e.tls === true && e.cause === 'ERR_TLS_CERT_ALTNAME_INVALID', e && e.message);
        assert.strictEqual(got, 0);
    });
});
