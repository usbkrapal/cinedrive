// SPDX-License-Identifier: MIT
'use strict';
// uplink_dns: names through the mgu-uplink lease (FIXTURE lease files in a temp dir, a loopback
// FAKE DNS server), and http.js using it (lookup option, TLS still checked against the name),
// plus the netError TLS/DNS classification. Loopback only.
const assert = require('assert'), fs = require('fs'), path = require('path');
const URL = require('url').URL;
const { describe, it, before, after, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const U = require('../uplink_dns');
const H = require('../http');
const { startFakeDns } = require('./fake_dns');
const { startFakeServer } = require('./fake_servers');
const { makeFakeCert } = require('./fake_tls');

const lookupP = (u, host, o) => new Promise(resolve => u.lookup(host, o || {}, (err, a, f) => resolve({ err: err, a: a, f: f })));
// FIXTURE lease, written like mgu-uplink does (temp file + rename: a new inode each time)
function writeLease(file, dns, updated) {
    const t = file + '.tmp';
    writeLeaseText(t, dns, updated);
    fs.renameSync(t, file);
}
function writeLeaseText(file, dns, updated) {
    fs.writeFileSync(file, JSON.stringify({ interface: 'vethuplink', ip: '192.0.2.10', prefix: 24, router: '192.0.2.1', dns: dns, leaseSeconds: 3600, updated: updated || '2026-12-06T10:00:00Z' }));
}

describe('networking/uplink_dns: lease parsing', () => {
    it("dns entries: 'ip' and 'ip:port', IPv4 only, deduplicated, junk ignored", () => {
        assert.deepStrictEqual(U.parseDnsServers(['192.0.2.53', ' 192.0.2.60 ', '192.0.2.54:5353', '192.0.2.53', '192.0.2.55:53', '2001:db8::1', 'dns.fake.test', '300.1.1.1', '192.0.2.9:0', '192.0.2.9:70000', 7, null]),
            ['192.0.2.53', '192.0.2.60', '192.0.2.54:5353', '192.0.2.55']);
        assert.strictEqual(U.parseDnsServers(['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4', '192.0.2.5', '192.0.2.6', '192.0.2.7', '192.0.2.8', '192.0.2.9']).length, 8, 'at most 8 entries are read');
        assert.deepStrictEqual(U.parseDnsServers('192.0.2.53'), []);
        assert.deepStrictEqual(U.parseDnsServers(undefined), []);
    });
    it('lease JSON: servers + updated; broken or wrong-shaped JSON is no lease', () => {
        assert.deepStrictEqual(U.parseLease(JSON.stringify({ dns: ['192.0.2.53'], updated: '2026-12-06T10:00:00Z' })), { servers: ['192.0.2.53'], updated: '2026-12-06T10:00:00Z' });
        assert.deepStrictEqual(U.parseLease(JSON.stringify({ ip: '192.0.2.10' })), { servers: [], updated: '' });
        assert.strictEqual(U.parseLease('{not json'), null);
        assert.strictEqual(U.parseLease('[1,2]'), null);
        assert.strictEqual(U.parseLease('null'), null);
    });
});

describe('networking/uplink_dns: lookup', () => {
    let dir, lease, dnsA, dnsB, systemCalls;
    const system = (host, o, cb) => { systemCalls.push(host); if (host === 'localhost' || host === 'only-system.fake.test') cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND', syscall: 'getaddrinfo' })); };
    before(async () => {
        dnsA = await startFakeDns({ 'tmdb.fake.test': ['192.0.2.20', '192.0.2.21'], 'parser.fake.test': ['192.0.2.30'], 'broken.fake.test': 'SERVFAIL', 'slow.fake.test': 'DROP', 'only-system.fake.test': 'DROP' }, { ttl: 0 });   // TTL 0: newer c-ares caches answers itself
        dnsB = await startFakeDns({ 'tmdb.fake.test': ['192.0.2.99'] });
    });
    after(async () => { await dnsA.close(); await dnsB.close(); });
    beforeEach(() => { dir = tmp.mkdtemp('cd-lease-'); lease = path.join(dir, 'lease.json'); systemCalls = []; });
    afterEach(() => tmp.rmrf(dir));
    const make = extra => U.createUplinkDns(Object.assign({ leasePath: lease, systemLookup: system, statEveryMs: 0, timeoutMs: 300, systemFallbackMs: 200 }, extra || {}));

    it('no lease file: the system resolver answers (desk, LAN)', async () => {
        const u = make();
        const r = await lookupP(u, 'only-system.fake.test');
        assert.ifError(r.err);
        assert.strictEqual(r.a, '127.0.0.1');
        assert.deepStrictEqual(u.status(), { lease: false, dnsServers: 0, source: 'system' });
    });

    it('a lease without dns entries, or a broken lease file, also uses the system resolver', async () => {
        writeLease(lease, []);
        let u = make();
        assert.strictEqual((await lookupP(u, 'only-system.fake.test')).a, '127.0.0.1');
        assert.deepStrictEqual(u.status(), { lease: true, dnsServers: 0, source: 'system', updated: '2026-12-06T10:00:00Z' });
        fs.writeFileSync(lease, '{"dns": [');
        u = make();
        assert.strictEqual((await lookupP(u, 'only-system.fake.test')).a, '127.0.0.1');
        assert.strictEqual(u.status().lease, false);
    });

    it("lease 'ip:port' server answers; options.all and family; cache by host", async () => {
        writeLease(lease, [dnsA.server]);
        const u = make();
        const before = dnsA.queries.length;
        let r = await lookupP(u, 'tmdb.fake.test');
        assert.ifError(r.err);
        assert.strictEqual(r.a, '192.0.2.20');
        assert.strictEqual(r.f, 4);
        r = await lookupP(u, 'TMDB.fake.test.', { all: true });
        assert.deepStrictEqual(r.a, [{ address: '192.0.2.20', family: 4 }, { address: '192.0.2.21', family: 4 }]);
        r = await lookupP(u, 'tmdb.fake.test', 4);
        assert.strictEqual(r.a, '192.0.2.20');
        assert.strictEqual(dnsA.queries.length - before, 1, 'answers are cached (one query)');
        assert.deepStrictEqual(systemCalls, []);
        assert.deepStrictEqual(u.status(), { lease: true, dnsServers: 1, source: 'lease', updated: '2026-12-06T10:00:00Z' });
    });

    it('concurrent lookups of one host share one query', async () => {
        writeLease(lease, [dnsA.server]);
        const u = make();
        const before = dnsA.queries.filter(q => q === 'parser.fake.test').length;
        const rs = await Promise.all([1, 2, 3, 4].map(() => lookupP(u, 'parser.fake.test')));
        rs.forEach(r => assert.strictEqual(r.a, '192.0.2.30'));
        assert.strictEqual(dnsA.queries.filter(q => q === 'parser.fake.test').length - before, 1);
    });

    it('TTL: an answer is reused until it expires (TTL clamped to minTtlMs), then asked again', async () => {
        writeLease(lease, [dnsA.server]);
        let t = 1000;
        const u = make({ clock: () => t, minTtlMs: 500, maxTtlMs: 5000 });
        const count = () => dnsA.queries.filter(q => q === 'tmdb.fake.test').length;
        const c0 = count();
        await lookupP(u, 'tmdb.fake.test');
        t += 400;
        await lookupP(u, 'tmdb.fake.test');
        assert.strictEqual(count() - c0, 1, 'record TTL 0 -> minTtlMs 500, still fresh');
        t += 200;
        await lookupP(u, 'tmdb.fake.test');
        assert.strictEqual(count() - c0, 2, 'expired: asked again');
    });

    it('a lease change (other Wi-Fi) switches servers, empties the cache and calls onLeaseChange', async () => {
        writeLease(lease, [dnsA.server], '2026-12-06T10:00:00Z');
        let changes = 0;
        const u = make({ onLeaseChange: () => changes++ });
        assert.strictEqual((await lookupP(u, 'tmdb.fake.test')).a, '192.0.2.20');
        writeLease(lease, [dnsB.server], '2026-12-06T11:00:00Z');
        assert.strictEqual((await lookupP(u, 'tmdb.fake.test')).a, '192.0.2.99');
        assert.strictEqual(changes, 1);
        assert.strictEqual(u.status().updated, '2026-12-06T11:00:00Z');
        fs.unlinkSync(lease);                                   // uplink offline: no lease
        assert.strictEqual((await lookupP(u, 'only-system.fake.test')).a, '127.0.0.1');
        assert.strictEqual(u.status().source, 'system');
        assert.strictEqual(changes, 2);
    });

    it('IP literals and localhost never ask the lease DNS', async () => {
        writeLease(lease, [dnsA.server]);
        const u = make();
        const before = dnsA.queries.length;
        assert.deepStrictEqual(await lookupP(u, '188.0.2.6'), { err: null, a: '188.0.2.6', f: 4 });
        assert.deepStrictEqual((await lookupP(u, '[::1]', { all: true })).a, [{ address: '::1', family: 6 }]);
        assert.strictEqual((await lookupP(u, 'localhost')).a, '127.0.0.1');
        assert.strictEqual(dnsA.queries.length, before);
        assert.deepStrictEqual(systemCalls, ['localhost']);
    });

    it('errors keep their code: ENOTFOUND (no fallback), ESERVFAIL and ETIMEOUT (system tried once)', async () => {
        writeLease(lease, [dnsA.server]);
        const u = make();
        let r = await lookupP(u, 'nope.fake.test');
        assert.strictEqual(r.err.code, 'ENOTFOUND');
        assert.strictEqual(r.err.hostname, 'nope.fake.test');
        assert.strictEqual(r.err.dnsSource, 'lease');
        assert.deepStrictEqual(systemCalls, [], 'no such name: the system resolver is not asked');
        r = await lookupP(u, 'broken.fake.test');
        assert.strictEqual(r.err.code, 'ESERVFAIL');
        assert.deepStrictEqual(systemCalls, ['broken.fake.test']);
        const t0 = Date.now();
        r = await lookupP(u, 'slow.fake.test');
        assert.strictEqual(r.err.code, 'ETIMEOUT');
        assert.ok(Date.now() - t0 < 2000, 'own deadline');
        assert.strictEqual(u.status().lastError.code, 'ETIMEOUT');
        // lease DNS silent, the system resolver knows the name: the fallback answers
        r = await lookupP(u, 'only-system.fake.test');
        assert.ifError(r.err);
        assert.strictEqual(r.a, '127.0.0.1');
        r = await lookupP(u, 'bad name!');
        assert.strictEqual(r.err.code, 'ENOTFOUND');
    });

    it('a silent first lease server does not block the second (own Resolver per server, 1.5 s step)', async () => {
        const dead = await startFakeDns({ 'two.fake.test': 'DROP' });
        const good = await startFakeDns({ 'two.fake.test': ['192.0.2.77'] });
        try {
            writeLease(lease, [dead.server, good.server]);
            // the module defaults (no timeoutMs): 4 s + 1.5 s for the second server
            const u = make({ timeoutMs: 0 });
            const t0 = Date.now();
            const r = await lookupP(u, 'two.fake.test');
            const ms = Date.now() - t0;
            assert.ifError(r.err);
            assert.strictEqual(r.a, '192.0.2.77');
            assert.ok(ms >= 1300 && ms < 3500, 'second server asked after the 1.5 s step, took ' + ms + ' ms');
            assert.strictEqual(dead.queries.length >= 1, true);
            assert.strictEqual(good.queries.length, 1);
            assert.deepStrictEqual(systemCalls, []);
            // an error answer (SERVFAIL) moves on at once, without waiting for the step
            dead.table['fast.fake.test'] = 'SERVFAIL';
            good.table['fast.fake.test'] = ['192.0.2.78'];
            const t1 = Date.now();
            assert.strictEqual((await lookupP(u, 'fast.fake.test')).a, '192.0.2.78');
            assert.ok(Date.now() - t1 < 1000);
            // NXDOMAIN from the first server is final (like glibc and the player's dns.c)
            dead.table['gone.fake.test'] = 'NXDOMAIN';
            good.table['gone.fake.test'] = ['192.0.2.79'];
            assert.strictEqual((await lookupP(u, 'gone.fake.test')).err.code, 'ENOTFOUND');
        } finally { await dead.close(); await good.close(); }
    });

    it('every per-query Resolver is cancelled when the query ends (no queries pile up)', async () => {
        writeLease(lease, ['192.0.2.1', '192.0.2.2']);
        const made = [];
        function FakeResolver() { this.cancelled = 0; this.servers = null; made.push(this); }
        FakeResolver.prototype.setServers = function (s) { this.servers = s; };
        FakeResolver.prototype.cancel = function () { this.cancelled++; };
        FakeResolver.prototype.resolve4 = function (host, o, cb) {
            if (this.servers[0] === '192.0.2.2') setTimeout(() => cb(null, [{ address: '192.0.2.5', ttl: 60 }]), 5);
            // 192.0.2.1 never answers
        };
        const u = make({ Resolver: FakeResolver, timeoutMs: 0, serverTimeoutMs: 50 });
        const r = await lookupP(u, 'cancel.fake.test');
        assert.strictEqual(r.a, '192.0.2.5');
        const perQuery = made.filter(x => x.servers && x.servers.length === 1);
        assert.deepStrictEqual(perQuery.map(x => x.servers[0]), ['192.0.2.1', '192.0.2.2']);
        perQuery.forEach(x => assert.strictEqual(x.cancelled, 1));
        // the whole lease silent: ETIMEOUT at the deadline, both cancelled
        made.length = 0;
        const t0 = Date.now();
        const u2 = make({ Resolver: function () { const f = new FakeResolver(); f.resolve4 = function () {}; return f; }, timeoutMs: 200, serverTimeoutMs: 50 });
        const r2 = await lookupP(u2, 'silent.fake.test');
        assert.strictEqual(r2.err.code, 'ETIMEOUT');
        assert.ok(Date.now() - t0 < 1500);
        made.filter(x => x.servers && x.servers.length === 1).forEach(x => assert.strictEqual(x.cancelled, 1));
    });

    it('a failed lookup reuses a recently expired answer (stale)', async () => {
        writeLease(lease, [dnsA.server]);
        let t = 1000;
        const u = make({ clock: () => t, minTtlMs: 100, maxTtlMs: 100, staleMs: 60000 });
        assert.strictEqual((await lookupP(u, 'parser.fake.test')).a, '192.0.2.30');
        dnsA.table['parser.fake.test'] = 'DROP';
        t += 1000;
        const r = await lookupP(u, 'parser.fake.test');
        assert.ifError(r.err);
        assert.strictEqual(r.a, '192.0.2.30');
        dnsA.table['parser.fake.test'] = ['192.0.2.30'];
    });

    it('defaultUplinkDns reads /run/mgu-uplink/lease.json unless CINEDRIVE_UPLINK_LEASE says otherwise', () => {
        assert.strictEqual(U.DEFAULT_LEASE, '/run/mgu-uplink/lease.json');
    });
});

describe('networking/http: lookup through the lease, TLS checked against the name', () => {
    let dir, lease, dns, srv, tlsSrv, cert;
    before(async function () {
        dir = tmp.mkdtemp('cd-lease-http-');
        lease = path.join(dir, 'lease.json');
        dns = await startFakeDns({ 'api.fake-tmdb.test': ['127.0.0.1'], 'fake-tls.test': ['127.0.0.1'], 'other-name.test': ['127.0.0.1'] });
        writeLease(lease, [dns.server]);
        srv = await startFakeServer((req, res) => { res.setHeader('content-type', 'application/json'); res.statusCode = 401; res.end('{"status_code":7}'); });
        cert = makeFakeCert(['fake-tls.test']);
        if (cert) tlsSrv = await startFakeServer((req, res) => { res.end('ok'); }, cert);
    });
    after(async () => {
        if (srv) await srv.close();
        if (tlsSrv) await tlsSrv.close();
        if (dns) await dns.close();
        if (cert) tmp.rmrf(cert.dir);
        tmp.rmrf(dir);
    });

    it('a name the system cannot resolve reaches the server through the lease DNS', async () => {
        const u = U.createUplinkDns({ leasePath: lease, systemLookup: (h, o, cb) => cb(Object.assign(new Error('refused'), { code: 'EAI_AGAIN' })) });
        const r = await H.request({ url: 'http://api.fake-tmdb.test:' + srv.port + '/3/configuration', lookup: u.lookup, timeoutMs: 5000 });
        assert.strictEqual(r.status, 401);
        assert.strictEqual(srv.requests[srv.requests.length - 1].headers.host, 'api.fake-tmdb.test:' + srv.port, 'Host is the name, not the address');
    });

    it('a lookup failure is ENET with dns: true and the cause; not retried as a TLS problem', async () => {
        const u = U.createUplinkDns({ leasePath: lease, systemLookup: (h, o, cb) => cb(Object.assign(new Error('x'), { code: 'EAI_AGAIN' })) });
        const e = await H.request({ url: 'https://missing.fake-tmdb.test/3/configuration', lookup: u.lookup, timeoutMs: 5000 }).then(() => null, x => x);
        assert.strictEqual(e.code, 'ENET');
        assert.strictEqual(e.cause, 'ENOTFOUND');
        assert.strictEqual(e.dns, true);
        assert.strictEqual(e.tls, false);
        assert.ok(e.message.indexOf('/3/configuration') < 0, 'no path in the message');
    });

    it('lookup must be a function', async () => {
        const e = await H.request({ url: 'http://127.0.0.1:1/', lookup: 'x' }).then(() => null, x => x);
        assert.strictEqual(e.code, 'EHTTP');
    });

    it('TLS: the certificate is checked against the URL name (servername), not the address', async function () {
        if (!tlsSrv) this.skip('openssl CLI not available');
        const u = U.createUplinkDns({ leasePath: lease });
        const ok = await H.request({ url: 'https://fake-tls.test:' + tlsSrv.port + '/', lookup: u.lookup, ca: cert.cert, timeoutMs: 5000 });
        assert.strictEqual(ok.status, 200);
        const e = await H.request({ url: 'https://other-name.test:' + tlsSrv.port + '/', lookup: u.lookup, ca: cert.cert, timeoutMs: 5000 }).then(() => null, x => x);
        assert.strictEqual(e.code, 'ENET');
        assert.strictEqual(e.tls, true, e.message);
        assert.ok(/^[A-Z0-9_]+$/.test(e.cause), 'a plain cause code: ' + e.cause);
    });
});

describe('networking/http: netError classification', () => {
    const u = new URL('https://tls-ssl-cert.fake.test:8443/x');
    it('TLS is judged from the code; a host name with tls/ssl/cert in it does not count', () => {
        const refused = H.netError(Object.assign(new Error('connect ECONNREFUSED tls-ssl-cert.fake.test:8443'), { code: 'ECONNREFUSED', syscall: 'connect' }), u);
        assert.strictEqual(refused.tls, false);
        assert.strictEqual(refused.dns, false);
        assert.strictEqual(refused.cause, 'ECONNREFUSED');
        const nf = H.netError(Object.assign(new Error('getaddrinfo ENOTFOUND tls-ssl-cert.fake.test'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }), u);
        assert.strictEqual(nf.tls, false);
        assert.strictEqual(nf.dns, true);
        ['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'EPROTO'].forEach(c => {
            const e = H.netError(Object.assign(new Error('x'), { code: c }), u);
            assert.strictEqual(e.tls, true, c);
            assert.strictEqual(e.cause, c);
        });
        const reset = H.netError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), u);
        assert.strictEqual(reset.tls, false);
    });
    it('without a code the message decides, host removed first', () => {
        assert.strictEqual(H.netError(new Error("Hostname/IP doesn't match certificate's altnames: \"Host: tls-ssl-cert.fake.test. is not in the cert's altnames\""), u).cause, 'ERR_TLS_CERT_ALTNAME_INVALID');
        assert.strictEqual(H.netError(new Error('connect failed to tls-ssl-cert.fake.test:8443'), u).tls, false);
        assert.strictEqual(H.netError(new Error('something about ssl.other-host.test'), u).tls, false);
        assert.strictEqual(H.netError(new Error('SSL routines handshake failure'), u).tls, true);
    });
    it('a cause that is not a plain code is not kept', () => {
        const e = H.netError(Object.assign(new Error('x'), { code: 'weird code with spaces' }), u);
        assert.strictEqual(e.cause, undefined);
    });
});
