// SPDX-License-Identifier: MIT
'use strict';
// Contract 1.1 network diagnostics: the low-level cause travels from the transport through the
// providers to settings.test (dns / tls / unreachable + cause, clockSuspect), to error codes, to
// net.state (reason, cause, cached) and to diag.status / diag.net. No network: the transport is a
// stub that fails the way packages/networking/http.js does.
const assert = require('assert'), path = require('path');
const URL = require('url').URL;
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createCore } = require('../core_service');
const { createNetState } = require('../net_state');
const { createCatalog } = require('../../catalog/catalog_service');
const { clockBehind, clockSuspect, BUILD_FLOOR } = require('../clock_floor');
const { toIpcError } = require('../core_errors');
const { fromTransport } = require('../../providers/common/provider_errors');
const { netError } = require('../../networking/http');
const { connectIpc } = require('../../ipc/ipc_client');
const { createLogger, createMemorySink } = require('../../log/log');

const FAKE_TMDB_KEY = 'FIXTURE0fake0tmdb0key0000000000000';
const FAKE_PARSER_KEY = 'FIXTUREfakeParserKey123';
const PARSER_URL = 'http://fake-jackett.invalid:9117';

/** A transport failure as http.js builds it, for a system error {code, syscall, message}. */
function transportFail(sys, url) { return netError(Object.assign(new Error(sys.message || sys.code), sys), new URL(url || 'https://api.themoviedb.org/3/x')); }
const ENOTFOUND = { code: 'ENOTFOUND', syscall: 'getaddrinfo', message: 'getaddrinfo ENOTFOUND api.themoviedb.org api.themoviedb.org:443' };

describe('core: clock floor', () => {
    it('BUILD_FLOOR parses and is not in the future', () => {
        const f = Date.parse(BUILD_FLOOR);
        assert.ok(isFinite(f));
        assert.ok(f <= Date.now(), 'BUILD_FLOOR must not be in the future');
    });
    it('clockBehind / clockSuspect', () => {
        const f = Date.parse(BUILD_FLOOR);
        assert.strictEqual(clockBehind(f - 1), true);
        assert.strictEqual(clockBehind(f + 1), false);
        assert.strictEqual(clockSuspect('CERT_HAS_EXPIRED', f - 1), true);
        assert.strictEqual(clockSuspect('CERT_HAS_EXPIRED', f + 1), false, 'an expired certificate with a sane clock is the server');
        assert.strictEqual(clockSuspect('CERT_NOT_YET_VALID', f + 1), true, 'not yet valid is the clock');
        assert.strictEqual(clockSuspect('ENOTFOUND', f - 1), false);
        assert.strictEqual(clockSuspect(null, f - 1), false);
    });
});

describe('core: cause propagation (transport -> provider -> ipc)', () => {
    it('fromTransport keeps the plain cause code and the tls / dns flags', () => {
        const dnsErr = fromTransport(transportFail(ENOTFOUND), 'GET x');
        assert.strictEqual(dnsErr.code, 'NETWORK');
        assert.strictEqual(dnsErr.causeCode, 'ENOTFOUND');
        assert.strictEqual(dnsErr.dns, true);
        assert.strictEqual(dnsErr.tls, false);
        const tlsErr = fromTransport(transportFail({ code: 'CERT_HAS_EXPIRED', message: 'certificate has expired' }), 'GET x');
        assert.strictEqual(tlsErr.causeCode, 'CERT_HAS_EXPIRED');
        assert.strictEqual(tlsErr.tls, true);
        assert.strictEqual(tlsErr.dns, false);
        const odd = fromTransport(Object.assign(new Error('x'), { code: 'ENET', cause: 'has spaces / and a url http://x' }), 'GET x');
        assert.strictEqual(odd.causeCode, 'ENET', 'a cause that is not a plain code is not kept');
        assert.strictEqual(fromTransport(Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), 'GET x').causeCode, 'ETIMEDOUT');
    });
    it('toIpcError: dns / tls / unreachable', () => {
        assert.strictEqual(toIpcError(fromTransport(transportFail(ENOTFOUND), 'x'), 'tmdb').ipcCode, 'dns');
        assert.strictEqual(toIpcError(fromTransport(transportFail({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }), 'x'), 'tmdb').ipcCode, 'tls');
        assert.strictEqual(toIpcError(fromTransport(transportFail({ code: 'ECONNREFUSED', syscall: 'connect' }), 'x'), 'tmdb').ipcCode, 'unreachable');
        assert.strictEqual(toIpcError(transportFail({ code: 'EAI_AGAIN', syscall: 'getaddrinfo' }), 'images').ipcCode, 'dns');
        const e = toIpcError(transportFail({ code: 'CERT_NOT_YET_VALID' }), 'images');
        assert.strictEqual(e.ipcCode, 'tls');
        assert.strictEqual(e.ipcDetail, 'images');
    });
});

describe('core: net state (cached, reason, cause)', () => {
    it('reason/cause while offline; cached once a stale answer is served; cleared when ok', () => {
        let t = 1000;
        const seen = [];
        const net = createNetState({ clock: () => t, onChange: v => seen.push(v) });
        assert.deepStrictEqual(net.view(), { state: 'unknown', tmdb: 'unknown', since: 1000, cached: false });
        t = 2000;
        net.tmdb('offline', fromTransport(transportFail(ENOTFOUND), 'x'));
        assert.deepStrictEqual(net.view(), { state: 'offline', tmdb: 'offline', since: 2000, cached: false, reason: 'dns', cause: 'ENOTFOUND' });
        net.servedFromCache();
        net.servedFromCache();
        assert.strictEqual(net.view().cached, true);
        assert.strictEqual(seen.length, 2, 'one event for offline, one for cached');
        net.tmdb('offline', fromTransport(transportFail({ code: 'CERT_NOT_YET_VALID' }), 'x'));
        assert.strictEqual(net.view().reason, 'tls');
        assert.strictEqual(net.view().clockSuspect, true);
        assert.strictEqual(net.view().cached, true, 'same state: cached stays');
        net.tmdb('ok');
        assert.deepStrictEqual(net.view(), { state: 'ok', tmdb: 'ok', since: 2000, cached: false });
        net.servedFromCache();
        assert.strictEqual(net.view().cached, false, 'cached is only meaningful while offline/degraded');
    });
    it('per-service last failure for diag.status', () => {
        let t = 5;
        const net = createNetState({ clock: () => t });
        net.fail('parser', transportFail({ code: 'ECONNREFUSED', syscall: 'connect' }, PARSER_URL));
        net.fail('nonsense', new Error('x'));
        t = 9;
        net.ok('parser');
        net.fail('tmdb', Object.assign(new Error('t'), { code: 'ETIMEDOUT' }));
        assert.deepStrictEqual(net.errors(), {
            parser: { kind: 'unreachable', cause: 'ECONNREFUSED', at: 5, okAt: 9 },
            tmdb: { kind: 'timeout', cause: 'ETIMEDOUT', at: 9 }
        });
    });
});

describe('core: catalog marks cached answers (banner truth)', () => {
    function catalogWith(cacheHit) {
        const net = createNetState({});
        const settings = { tmdbKey: () => FAKE_TMDB_KEY, value: () => '' };
        const cache = { get: () => cacheHit, put: () => {} };
        const http = { request: () => Promise.reject(transportFail(ENOTFOUND)) };
        return { net: net, cat: createCatalog({ settings: settings, http: http, cache: cache, net: net }) };
    }
    it('no cache: error dns "tmdb", net.state offline, cached false', async () => {
        const c = catalogWith(null);
        const e = await c.cat.row('popular_movie', 1).then(() => null, x => x);
        assert.strictEqual(e.ipcCode, 'dns');
        assert.strictEqual(e.ipcDetail, 'tmdb');
        assert.strictEqual(c.net.view().state, 'offline');
        assert.strictEqual(c.net.view().cached, false);
        assert.strictEqual(c.net.view().reason, 'dns');
    });
    it('stale cache: the cached answer is served and net.state says cached', async () => {
        const value = { page: 1, totalPages: 1, totalResults: 0, items: [] };
        const c = catalogWith({ fresh: () => false, value: value, ageMs: 1000 });
        assert.strictEqual(await c.cat.row('popular_movie', 1), value);
        assert.strictEqual(c.net.view().cached, true);
        assert.strictEqual(c.net.view().state, 'offline');
    });
});

describe('core: settings.test statuses and diagnostics over core.sock', () => {
    let dir, sock, core, client, sink, failWith;
    const http = { request: o => failWith(o) };
    beforeEach(() => { dir = tmp.mkdtemp('cd-netdiag-'); sock = path.join(dir, 'core.sock'); });
    afterEach(async () => {
        if (client) client.close();
        client = null;
        if (core) await core.stop();
        core = null;
        tmp.rmrf(dir);
    });
    async function boot(extra) {
        sink = createMemorySink();
        core = createCore(Object.assign({
            stateDir: path.join(dir, 'state'), socketPath: sock, allowAnyPeer: true, version: '0.1.1-test', http: http,
            builtinTmdbKey: FAKE_TMDB_KEY, dnsStatus: () => ({ lease: true, dnsServers: 2, source: 'lease', updated: '2026-12-06T10:00:00Z', lastError: { code: 'ETIMEOUT', at: 7 } }),
            log: createLogger({ name: 'core', level: 'TRACE', sink: sink })
        }, extra || {}));
        await core.start();
        client = await connectIpc({ path: sock, app: 'test' });
        await client.request('settings.set', { values: {
            parsers: [{ entryId: 'jk', type: 'jackett', name: 'FIXTURE Jackett', url: PARSER_URL, apiKey: FAKE_PARSER_KEY, enabled: true, priority: 0 }]
        } });
    }
    const test = (kind, entryId) => client.request('settings.test', entryId ? { kind: kind, entryId: entryId } : { kind: kind });

    it('tmdb and parser: dns / tls / unreachable with the cause in detail and cause', async () => {
        await boot();
        failWith = o => Promise.reject(transportFail(ENOTFOUND, o.url));
        let r = await test('tmdb');
        assert.deepStrictEqual(r, { kind: 'tmdb', status: 'dns', cause: 'ENOTFOUND', detail: 'ENOTFOUND' });
        r = await test('parser', 'jk');
        assert.strictEqual(r.status, 'dns');
        assert.strictEqual(r.cause, 'ENOTFOUND');
        failWith = o => Promise.reject(transportFail({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', message: 'unable to verify the first certificate' }, o.url));
        r = await test('tmdb');
        assert.strictEqual(r.status, 'tls');
        assert.strictEqual(r.detail, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE');
        assert.ok(!r.clockSuspect);
        failWith = o => Promise.reject(transportFail({ code: 'ECONNREFUSED', syscall: 'connect', message: 'connect ECONNREFUSED 10.0.0.1:9117' }, o.url));
        r = await test('parser', 'jk');
        assert.deepStrictEqual(r, { kind: 'parser', entryId: 'jk', status: 'unreachable', cause: 'ECONNREFUSED', detail: 'ECONNREFUSED' });
        failWith = () => Promise.reject(Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }));
        r = await test('tmdb');
        assert.strictEqual(r.status, 'timeout');
        failWith = () => Promise.resolve({ status: 401, headers: {}, body: Buffer.from('{}'), url: 'https://api.themoviedb.org/3/configuration' });
        assert.strictEqual((await test('tmdb')).status, 'auth');
        // the WARN line of the parser test now names the cause, never the key
        const lines = sink.lines.join('\n');
        assert.ok(/provider request failed/.test(lines) && /ECONNREFUSED/.test(lines), 'parser-test failures are logged with their cause');
        assert.ok(lines.indexOf(FAKE_PARSER_KEY) < 0 && lines.indexOf(FAKE_TMDB_KEY) < 0, 'no key in the log');
    });

    it('certificate not yet valid -> tls + clockSuspect; diag.status shows the clock and the lease', async () => {
        await boot();
        failWith = o => Promise.reject(transportFail({ code: 'CERT_NOT_YET_VALID', message: 'certificate is not yet valid' }, o.url));
        const r = await test('tmdb');
        assert.strictEqual(r.status, 'tls');
        assert.strictEqual(r.cause, 'CERT_NOT_YET_VALID');
        assert.strictEqual(r.clockSuspect, true);
        const d = await client.request('diag.status', {});
        assert.strictEqual(d.net.state, 'offline');
        assert.strictEqual(d.net.reason, 'tls');
        assert.strictEqual(d.net.clockSuspect, true);
        assert.strictEqual(d.net.lease, true);
        assert.strictEqual(d.net.dnsServers, 2);
        assert.strictEqual(d.net.dnsSource, 'lease');
        assert.deepStrictEqual(d.net.dnsError, { cause: 'ETIMEOUT', at: 7 });
        assert.strictEqual(d.net.errors.tmdb.kind, 'tls');
        assert.strictEqual(d.net.errors.tmdb.cause, 'CERT_NOT_YET_VALID');
        assert.strictEqual(d.net.buildFloor, BUILD_FLOOR.slice(0, 10));
        assert.ok(JSON.stringify(d).indexOf('themoviedb') < 0 && JSON.stringify(d).indexOf('invalid') < 0, 'no host names in diag.status');
    });

    it('a clock behind the build turns an expired certificate into clockSuspect', async () => {
        await boot({ clock: () => Date.parse(BUILD_FLOOR) - 86400000 });
        failWith = o => Promise.reject(transportFail({ code: 'CERT_HAS_EXPIRED' }, o.url));
        const r = await test('tmdb');
        assert.strictEqual(r.clockSuspect, true);
        assert.strictEqual((await client.request('diag.status', {})).net.clockBehind, true);
    });

    it('catalog failure -> error dns; net.state event carries reason and cause', async () => {
        await boot();
        failWith = o => Promise.reject(transportFail(ENOTFOUND, o.url));
        const evs = [];
        client.on('event', (n, m) => { if (n === 'net.state') evs.push(m); });
        const e = await client.request('catalog.row', { rowId: 'popular_movie' }).then(() => null, x => x);
        assert.strictEqual(e.code, 'dns');
        assert.strictEqual(e.detail, 'tmdb');
        await new Promise(r => setTimeout(r, 50));
        const last = evs[evs.length - 1];
        assert.strictEqual(last.state, 'offline');
        assert.strictEqual(last.reason, 'dns');
        assert.strictEqual(last.cause, 'ENOTFOUND');
        assert.strictEqual(last.cached, false);
    });

    it('diag.net: lease lookup + one HTTPS request without the key (401 = reachable)', async () => {
        const seen = [];
        await boot({ lookup: (h, o, cb) => { seen.push(h); cb(null, [{ address: '192.0.2.7', family: 4 }, { address: '192.0.2.8', family: 4 }]); } });
        let sent = null;
        failWith = o => { sent = o; return Promise.resolve({ status: 401, headers: {}, body: Buffer.alloc(0), url: o.url }); };
        const r = await client.request('diag.net', {});
        assert.deepStrictEqual(seen, ['api.themoviedb.org']);
        assert.strictEqual(r.target, 'tmdb');
        assert.strictEqual(r.dns.ok, true);
        assert.strictEqual(r.dns.source, 'lease');
        assert.strictEqual(r.dns.addresses, 2);
        assert.strictEqual(r.https.ok, true);
        assert.strictEqual(r.https.status, 401);
        assert.ok(sent.url.indexOf(FAKE_TMDB_KEY) < 0 && JSON.stringify(sent.headers).indexOf(FAKE_TMDB_KEY) < 0, 'the key is never sent');
        assert.ok(JSON.stringify(r).indexOf('themoviedb') < 0, 'no host in the reply');
    });

    it('diag.net keeps its time budget: one HTTPS attempt (retry: false), a silent lookup or host ends as ETIMEOUT / ETIMEDOUT', async () => {
        let answer = false;
        await boot({ diagNetMs: { dns: 150, https: 200, total: 400 }, lookup: (h, o, cb) => { if (answer) cb(null, [{ address: '192.0.2.7', family: 4 }]); } });
        let sent = null, aborted = false;
        failWith = o => { sent = o; return new Promise((resolve, reject) => o.signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('canceled'), { code: 'ECANCELED' })); })); };
        let t0 = Date.now();
        let r = await client.request('diag.net', {});
        assert.strictEqual(r.dns.ok, false);
        assert.strictEqual(r.dns.cause, 'ETIMEOUT');
        assert.ok(Date.now() - t0 < 1500);
        answer = true;
        t0 = Date.now();
        r = await client.request('diag.net', {});
        assert.strictEqual(r.dns.ok, true);
        assert.strictEqual(r.https.ok, false);
        assert.strictEqual(r.https.cause, 'ETIMEDOUT');
        assert.ok(Date.now() - t0 < 1500, 'answered inside the budget');
        assert.strictEqual(sent.retry, false, 'one attempt, no retries');
        assert.ok(sent.timeoutMs <= 200);
        assert.strictEqual(aborted, true, 'the request is aborted when the budget is spent');
    });

    it('diag.net: lookup failure and TLS failure', async () => {
        let fail = true;
        await boot({ lookup: (h, o, cb) => (fail ? cb(Object.assign(new Error('x'), { code: 'ENOTFOUND' })) : cb(null, [{ address: '192.0.2.7', family: 4 }])) });
        failWith = o => Promise.reject(transportFail({ code: 'CERT_NOT_YET_VALID' }, o.url));
        let r = await client.request('diag.net', {});
        assert.strictEqual(r.dns.ok, false);
        assert.strictEqual(r.dns.cause, 'ENOTFOUND');
        assert.strictEqual(r.https.ok, false);
        fail = false;
        r = await client.request('diag.net', {});
        assert.strictEqual(r.dns.ok, true);
        assert.strictEqual(r.https.ok, false);
        assert.strictEqual(r.https.tls, true);
        assert.strictEqual(r.https.cause, 'CERT_NOT_YET_VALID');
        assert.strictEqual(r.clockSuspect, true);
    });
});
