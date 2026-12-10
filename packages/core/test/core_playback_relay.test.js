// SPDX-License-Identifier: MIT
'use strict';
// https TorrServer -> Core's loopback relay -> http-only player, wired into playback.prepare (ADR-0029).
// The contract MOCK TorrServer behind a FAKE TLS front (throwaway certificate given as `ca`), a FAKE
// player-ctl connection that records session.open, FIXTURE credentials. The real player and a real
// TorrServer over TLS are covered by tests/e2e/real_chain (phase https).
const assert = require('assert'), fs = require('fs'), http = require('http'), https = require('https'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { makeFakeCert } = require('../../networking/test/fake_tls');
const H = require('../../networking/http');
const { checkValue } = require('../../ipc/ipc_schema');
const api = require('../../core_api/schemas');
const { createStreamProxy } = require('../stream_proxy');
const { createPlayback } = require('../core_playback');
const { createCore } = require('../core_service');

const HASH = '1111111111111111111111111111111111111111';
const CRED = { user: 'fixture-user', pass: 'FIXTURE-fake-password-relay' };
const SIZE = 300000;
const wait = ms => new Promise(r => setTimeout(r, ms));
const RELAY_URL = /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}\/[A-Za-z0-9._-]+$/;

function ctx() { return { signal: { aborted: false, addEventListener: () => {}, removeEventListener: () => {} }, event: () => {} }; }
function rejects(p) { return p.then(() => { throw new assert.AssertionError({ message: 'expected a rejection' }); }, e => { if (e instanceof assert.AssertionError) throw e; return e; }); }
function get(url, range) {
    return new Promise((resolve, reject) => {
        const u = new (require('url').URL)(url);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, headers: range ? { Range: range } : {}, agent: false }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
    });
}

describe('core playback: an https TorrServer is relayed to the http-only player (ADR-0029)', () => {
    let cert, dir, ts, front, origin, media;
    const open = [];
    before(async function () {
        cert = makeFakeCert();
        if (!cert) this.skip('openssl CLI not available');
        dir = tmp.mkdtemp('cd-relay-');
        media = Buffer.alloc(SIZE);
        for (let i = 0; i < SIZE; i++) media[i] = (i * 13 + (i >> 8)) & 0xff;
        fs.writeFileSync(path.join(dir, 'fixture_media.bin'), media);
        ts = await startMock('torrserver', { user: CRED.user, pass: CRED.pass, readyAfter: 0, streamFile: path.join(dir, 'fixture_media.bin') });
        const to = new (require('url').URL)(ts.origin);
        front = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
            const q = http.request({ hostname: to.hostname, port: to.port, path: req.url, method: req.method, headers: req.headers, agent: false }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
            q.on('error', () => res.destroy());
            req.pipe(q);
        });
        await new Promise(r => front.listen(0, '127.0.0.1', r));
        origin = 'https://127.0.0.1:' + front.address().port;
    });
    after(async () => {
        for (const s of open) { s.pb.close(); await s.proxy.close(); }
        H.destroyAgents();
        if (front) front.close();
        if (ts) await ts.close();
        if (dir) tmp.rmrf(dir);
        if (cert) tmp.rmrf(cert.dir);
    });

    function make(name, over) {
        const s = { entry: { entryId: 'ts-relay', url: origin, user: CRED.user, password: CRED.pass }, sent: [], lines: [], fail: null };
        const mk = (msg, f) => s.lines.push({ msg: msg, f: f });
        const log = { debug: mk, info: mk, warn: mk, error: mk };
        log.child = () => log;
        const rec = { result: { uri: { magnet: 'magnet:?xt=urn:btih:' + HASH } }, media: { tmdbType: 'movie', tmdbId: 900001, title: 'FIXTURE film' } };
        const fakeCtl = { closed: false, hello: { caps: [] }, close: () => {}, openSession: a => { s.sent.push(JSON.parse(JSON.stringify(a))); return s.fail ? Promise.reject(s.fail) : Promise.resolve({}); } };
        s.proxy = createStreamProxy({ log: log, ca: cert.cert });
        s.pb = createPlayback(Object.assign({
            settings: { primaryTorrServer: () => s.entry, value: () => undefined }, sources: { get: () => rec }, library: { progressOf: () => undefined }, history: null,
            http: { request: o => H.request(Object.assign({ ca: cert.cert }, o)) }, stateDir: path.join(dir, name), playerCtlPath: path.join(dir, 'FAKE-ctl.sock'), log: log,
            connectCtl: () => Promise.resolve(fakeCtl), pollMs: 1, preloadIntervalMs: 1, preloadStallMs: 500, streamProxy: s.proxy
        }, over || {}));
        s.pb.open();
        open.push(s);
        return s;
    }
    const args = { sourceId: 'FIXTURE-src', item: { tmdbType: 'movie', tmdbId: 900001 }, fileIndex: 3 };

    it('the player gets a loopback http URL without credentials; Range passes through; lastPrepare.relay', async function () {
        this.timeout(15000);
        const s = make('ok');
        assert.ok((await s.pb.probe(s.entry)).version, 'the settings test accepts the https address');
        assert.strictEqual((await s.pb.prepare(args, ctx())).status, 'ready');
        assert.ok(RELAY_URL.test(s.sent[0].url), 'a loopback http URL');
        assert.strictEqual(s.sent[0].auth, undefined);
        const r = await get(s.sent[0].url, 'bytes=1000-');
        assert.strictEqual(r.status, 206);
        assert.strictEqual(r.headers['content-range'], 'bytes 1000-' + (SIZE - 1) + '/' + SIZE);
        assert.ok(r.body.equals(media.slice(1000)), 'the same bytes');
        const d = s.pb.diag();
        assert.strictEqual(d.lastPrepare.relay, true);
        assert.ok(checkValue(api.METHODS['diag.status'].reply.fields.player, d, 'player').ok);
        const all = JSON.stringify(d) + JSON.stringify(s.lines.filter(l => l.msg.indexOf('provider request') < 0));
        [CRED.pass, HASH, /\/s\/([0-9a-f]{64})/.exec(s.sent[0].url)[1]].forEach(x => assert.ok(all.indexOf(x) < 0, 'leaked a secret'));
    });

    it('ADR-0034: setting torrserver.tls12 pins the relay to TLS 1.2 (prepare log and the relay line say so)', async function () {
        this.timeout(15000);
        const entry = { entryId: 'ts-relay', url: origin, user: CRED.user, password: CRED.pass };
        const s = make('tls12', { settings: { primaryTorrServer: () => entry, value: k => (k === 'torrserver.tls12' ? true : undefined) } });
        assert.strictEqual((await s.pb.prepare(args, ctx())).status, 'ready');
        const r = await get(s.sent[0].url, 'bytes=0-');
        assert.strictEqual(r.status, 206);
        for (let i = 0; i < 50 && !s.lines.some(l => l.msg === 'stream proxy relay'); i++) await wait(20);
        const rel = s.lines.filter(l => l.msg === 'stream proxy relay').pop();
        assert.strictEqual(rel.f.tls, 'TLSv1.2');
        assert.strictEqual(s.lines.filter(l => l.msg === 'playback prepare').pop().f.tls12, true);
    });

    it('the next prepare keeps the replaced session readable; the next but one ends it at once', async function () {
        this.timeout(15000);
        const s = make('rotate');
        await s.pb.prepare(args, ctx());
        await s.pb.prepare(args, ctx());
        // the player still reads the old session until the UI opens the new one
        const old = await get(s.sent[0].url, 'bytes=1000-');
        assert.strictEqual(old.status, 206);
        assert.ok(old.body.equals(media.slice(1000)), 'the same bytes');
        assert.strictEqual((await get(s.sent[1].url, 'bytes=0-')).status, 206);
        assert.strictEqual(s.proxy.stats().tokens, 2);
        await s.pb.prepare(args, ctx());
        assert.strictEqual((await get(s.sent[0].url, 'bytes=0-')).status, 404);
        assert.strictEqual((await get(s.sent[1].url, 'bytes=0-')).status, 206);
        assert.strictEqual((await get(s.sent[2].url, 'bytes=0-')).status, 206);
        assert.strictEqual(s.proxy.stats().tokens, 2);
    });

    it('the replaced token ends after its grace period, which by default is longer than the session TTL', async function () {
        this.timeout(15000);
        const s = make('grace', { relayGraceMs: 50 });
        await s.pb.prepare(args, ctx());
        await s.pb.prepare(args, ctx());
        for (let i = 0; i < 200 && s.proxy.stats().tokens > 1; i++) await wait(20);
        assert.strictEqual((await get(s.sent[0].url, 'bytes=0-')).status, 404);
        await wait(150);
        assert.strictEqual((await get(s.sent[1].url, 'bytes=0-')).status, 206, 'the current token has no grace timer');
        // the default delay: record the timers set while a token is replaced
        const d = make('grace-default');
        await d.pb.prepare(args, ctx());
        const real = global.setTimeout, delays = [];
        global.setTimeout = function (fn, ms) { if (fn && fn.name === 'endPrevRelay') delays.push(ms); return real.apply(this, arguments); };
        try { await d.pb.prepare(args, ctx()); } finally { global.setTimeout = real; }
        assert.strictEqual(delays.length, 1);
        assert.ok(delays[0] > api.LIMITS.sessionTtlMs, 'grace ' + delays[0] + ' ms');
    });

    it('a TorrServer change and close() end the current and the replaced token at once', async function () {
        this.timeout(15000);
        const s = make('revoke');
        await s.pb.prepare(args, ctx());
        await s.pb.prepare(args, ctx());
        assert.strictEqual(s.proxy.stats().tokens, 2);
        // switched to a plain-http server: direct URL + auth as before, nothing left in the relay
        s.entry = { entryId: 'ts-http', url: ts.origin, user: CRED.user, password: CRED.pass };
        await s.pb.prepare(args, ctx());
        assert.strictEqual(s.sent[2].url.indexOf(ts.origin + '/stream/'), 0);
        assert.deepStrictEqual(s.sent[2].auth, { user: CRED.user, password: CRED.pass });
        assert.strictEqual(s.pb.diag().lastPrepare.relay, undefined);
        assert.strictEqual(s.proxy.stats().tokens, 0);
        s.entry = { entryId: 'ts-relay', url: origin, user: CRED.user, password: CRED.pass };
        await s.pb.prepare(args, ctx());
        assert.strictEqual(s.proxy.stats().tokens, 1);
        await s.pb.prepare(args, ctx());
        assert.strictEqual(s.proxy.stats().tokens, 2);
        s.pb.close();
        assert.strictEqual(s.proxy.stats().tokens, 0);
    });

    it('a failed session.open ends only its own token; a relay that cannot start is `upstream` / relay', async function () {
        this.timeout(15000);
        const s = make('fail');
        await s.pb.prepare(args, ctx());
        s.fail = Object.assign(new Error('FIXTURE'), { code: 'bad_request' });
        assert.strictEqual((await rejects(s.pb.prepare(args, ctx()))).ipcCode, 'upstream');
        assert.strictEqual(s.proxy.stats().tokens, 1, 'the session that is playing keeps its stream');
        assert.strictEqual((await get(s.sent[1].url, 'bytes=0-')).status, 404);
        const n = s.sent.length;
        await s.proxy.close();
        const e = await rejects(s.pb.prepare(args, ctx()));
        assert.strictEqual(e.ipcCode, 'upstream');
        assert.strictEqual(e.ipcDetail, 'relay');
        assert.strictEqual(s.sent.length, n, 'the player was not asked with an https URL');
    });

    it('Core closes the relay when it stops', async function () {
        this.timeout(15000);
        let closed = 0;
        const fake = { needsProxy: () => false, revokeAll: () => {}, close: () => { closed++; return Promise.resolve(); } };
        const core = createCore({ stateDir: path.join(dir, 'core'), socketPath: path.join(dir, 'c.sock'), allowAnyPeer: true, streamProxy: fake });
        await core.start();
        await core.stop();
        assert.strictEqual(closed, 1);
    });
});
