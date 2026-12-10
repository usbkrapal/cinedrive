// SPDX-License-Identifier: MIT
'use strict';
// 0.1.3 player hand-off (car finding: «Открытие…» closed after ~1 s): session.open has its own
// timeout, not the warm-up connection's 1.5 s; a stale player-ctl connection is reconnected once;
// each prepare records lastPrepare timings (diag.status.player, API 1.2) and one log line without
// URLs or credentials; .mp4 files get a background ranged GET of their last 2 MiB.
// Loopback MOCK TorrServer, FAKE player-ctl (dev/lib/fake_jsonl_server), FIXTURE data only.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');
const { createFakeServer, fakeError } = require('../../../dev/lib/fake_jsonl_server');
const { checkValue } = require('../../ipc/ipc_schema');
const api = require('../../core_api/schemas');
const { createPlayback } = require('../core_playback');

const HASH = '1111111111111111111111111111111111111111';
const CRED = { user: 'fixture-user', pass: 'FIXTURE-fake-password-handoff' };
const PLAYER_SPEC = api.METHODS['diag.status'].reply.fields.player;

/** Monotonic ms: a VM's wall clock may step back (Docker on the laptop: about 127 ms every 10 s). */
const monoMs = () => { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; };
const wait = ms => new Promise(r => setTimeout(r, ms));
function waitFor(pred, ms) {
    const t0 = monoMs();
    return new Promise((resolve, reject) => {
        (function poll() {
            if (pred()) { resolve(); return; }
            if (monoMs() - t0 > (ms || 3000)) { reject(new Error('timed out waiting')); return; }
            setTimeout(poll, 10);
        })();
    });
}
function rejects(p) { return p.then(() => { throw new assert.AssertionError({ message: 'expected a rejection' }); }, e => { if (e instanceof assert.AssertionError) throw e; return e; }); }
function ctx() { return { signal: { aborted: false, addEventListener: () => {}, removeEventListener: () => {} }, event: () => {} }; }
function captureLog() {
    const lines = [];
    const mk = lvl => (msg, f) => lines.push({ lvl: lvl, msg: msg, f: f });
    const log = { debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error') };
    log.child = () => log;
    return { log: log, lines: lines };
}

describe('core playback hand-off: player-ctl timeouts, reconnect, lastPrepare (0.1.3)', () => {
    let dir, ts;
    before(async () => {
        dir = tmp.mkdtemp('cd-ho-');
        ts = await startMock('torrserver', { user: CRED.user, pass: CRED.pass, readyAfter: 0 });
    });
    after(async () => { if (ts) await ts.close(); tmp.rmrf(dir); });

    function fakeCtlServer(name, handle) {
        const conns = [];
        const srv = createFakeServer({
            path: path.join(dir, name + '.sock'), proto: 1, version: '0.1.3-FAKE', caps: ['sw', 'sessions'], helloMode: 'close',
            handle: (cmd, a, c) => { if (conns.indexOf(c.conn) < 0) conns.push(c.conn); return handle(cmd, a, c); }
        });
        srv.conns = conns;
        return srv;
    }
    function make(name, sockPath, over) {
        const entry = { entryId: 'ts-ho', url: ts.origin, user: CRED.user, password: CRED.pass };
        const rec = { result: { uri: { magnet: 'magnet:?xt=urn:btih:' + HASH } }, media: { tmdbType: 'movie', tmdbId: 900001, title: 'FIXTURE film' } };
        const cl = captureLog();
        const pb = createPlayback(Object.assign({
            settings: { primaryTorrServer: () => entry, value: () => undefined }, sources: { get: () => rec }, library: { progressOf: () => undefined }, history: null,
            http: createNodeHttpAdapter(), stateDir: path.join(dir, name), playerCtlPath: sockPath, log: cl.log,
            pollMs: 1, preloadIntervalMs: 1, preloadStallMs: 500
        }, over || {}));
        pb.open();
        return { pb: pb, lines: cl.lines };
    }
    const args = { sourceId: 'FIXTURE-src', item: { tmdbType: 'movie', tmdbId: 900001 }, fileIndex: 3 };

    it('warm-up (1.5 s connect) opened the connection; a 2.5 s session.open reply still succeeds', async function () {
        this.timeout(15000);
        const opened = [];
        const srv = fakeCtlServer('slow', (cmd, a) => {
            if (cmd !== 'session.open') return {};
            opened.push(a.session);
            return wait(2500).then(() => ({ expiresInMs: 60000 }));
        });
        await srv.listen();
        const s = make('slow', path.join(dir, 'slow.sock'));
        s.pb.warmup();                                        // what sources.find does
        await waitFor(() => s.pb.ctlState() === 'connected');
        const t0 = monoMs();
        const r = await s.pb.prepare(args, ctx());
        assert.strictEqual(r.status, 'ready');
        assert.ok(monoMs() - t0 >= 2400, 'the 2.5 s reply was awaited');
        assert.deepStrictEqual(opened, [r.session]);
        assert.strictEqual(srv.conns.length, 1, 'the warm-up connection was used, no reconnect');
        const d = s.pb.diag();
        assert.strictEqual(d.lastPrepare.code, 'ok');
        assert.strictEqual(d.lastPrepare.stage, 'done');
        assert.ok(!d.lastPrepare.retried);
        // stage times use the wall clock, which steps back about 127 ms every 10 s in the Docker VM (STATUS 0.1.5)
        assert.ok(d.lastPrepare.stages.filter(x => x.name === 'open')[0].ms >= 2200);
        s.pb.close();
        await srv.close();
    });

    it('session.open times out once -> reconnect once, retry with a new token, ready', async function () {
        this.timeout(15000);
        const opened = [];
        const srv = fakeCtlServer('lost', (cmd, a) => {
            if (cmd !== 'session.open') return {};
            opened.push(a.session);
            if (opened.length === 1) return new Promise(() => {});      // the reply is lost
            return { expiresInMs: 60000 };
        });
        await srv.listen();
        const s = make('lost', path.join(dir, 'lost.sock'), { ctlCallMs: 300 });
        const r = await s.pb.prepare(args, ctx());
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(opened.length, 2);
        assert.notStrictEqual(opened[0], opened[1], 'the retry uses a new session token');
        assert.strictEqual(r.session, opened[1]);
        assert.strictEqual(srv.conns.length, 2, 'a fresh connection for the retry');
        const lp = s.pb.diag().lastPrepare;
        assert.strictEqual(lp.code, 'ok');
        assert.strictEqual(lp.retried, true);
        s.pb.close();
        await srv.close();
    });

    it('session.open times out twice -> player_down ETIMEDOUT, recorded in lastPrepare', async function () {
        this.timeout(15000);
        const srv = fakeCtlServer('dead', cmd => (cmd === 'session.open' ? new Promise(() => {}) : {}));
        await srv.listen();
        const s = make('dead', path.join(dir, 'dead.sock'), { ctlCallMs: 200 });
        const e = await rejects(s.pb.prepare(args, ctx()));
        assert.strictEqual(e.ipcCode, 'player_down');
        const lp = s.pb.diag().lastPrepare;
        assert.strictEqual(lp.stage, 'open');
        assert.strictEqual(lp.code, 'player_down');
        assert.strictEqual(lp.cause, 'ETIMEDOUT');
        assert.strictEqual(lp.retried, true);
        // no stale «connected»: both connections are closed, the next call makes a new one
        assert.strictEqual(s.pb.ctlState(), 'down');
        assert.strictEqual(s.pb.diag().ctl, 'down');
        assert.strictEqual(s.pb.info().ctl, 'down');
        assert.strictEqual(srv.conns.length, 2);
        s.pb.warmup();
        await waitFor(() => s.pb.diag().ctl === 'connected');
        s.pb.close();
        await srv.close();
    });

    it('a player error reply -> upstream, lastPlayerError; diag fits the diag.status contract; no secrets anywhere', async function () {
        this.timeout(15000);
        const srv = fakeCtlServer('bad', cmd => { if (cmd === 'session.open') throw fakeError('bad_url', 'FIXTURE'); return {}; });
        await srv.listen();
        const s = make('bad', path.join(dir, 'bad.sock'));
        const e = await rejects(s.pb.prepare(args, ctx()));
        assert.strictEqual(e.ipcCode, 'upstream');
        const d = s.pb.diag();
        assert.strictEqual(d.ctl, 'connected');
        assert.strictEqual(d.version, '0.1.3-FAKE');
        assert.strictEqual(d.lastPlayerError.code, 'bad_url');
        assert.strictEqual(d.lastPlayerError.op, 'session.open');
        assert.strictEqual(d.lastPrepare.code, 'upstream');
        assert.strictEqual(d.lastPrepare.preload, 'done');
        assert.deepStrictEqual(d.lastPrepare.stages.map(x => x.name), ['torrent', 'preload', 'ctl']);
        const v = checkValue(PLAYER_SPEC, d, 'player');
        assert.ok(v.ok, JSON.stringify(v));
        // redaction: neither diag nor any log line carries the URL, the hash link, the token or the credentials
        // (the provider layer logs redacted URLs with the host by design: checked by its own tests)
        const all = JSON.stringify(d) + JSON.stringify(s.lines.filter(l => l.msg.indexOf('provider request') < 0));
        [CRED.pass, CRED.user, ts.origin, '127.0.0.1', '/stream', 'link=', HASH].forEach(x => assert.ok(all.indexOf(x) < 0, 'leaked ' + x));
        const line = s.lines.filter(l => l.msg === 'playback prepare');
        assert.strictEqual(line.length, 1, 'one info line per prepare');
        assert.strictEqual(line[0].lvl, 'info');
        assert.strictEqual(line[0].f.code, 'upstream');
        assert.ok(typeof line[0].f.torrentMs === 'number' && typeof line[0].f.preloadMs === 'number' && typeof line[0].f.ctlMs === 'number');
        s.pb.close();
        await srv.close();
    });

    it('preload stall is recorded as preload: stall and the session still opens', async function () {
        this.timeout(15000);
        const srv = fakeCtlServer('stall', () => ({ expiresInMs: 60000 }));
        await srv.listen();
        ts.state.stallStat = true;
        const s = make('stall', path.join(dir, 'stall.sock'), { preloadStallMs: 150, preloadIntervalMs: 20 });
        try {
            const r = await s.pb.prepare(args, ctx());
            assert.strictEqual(r.status, 'ready');
            assert.strictEqual(s.pb.diag().lastPrepare.preload, 'stall');
            assert.ok(checkValue(PLAYER_SPEC, s.pb.diag(), 'player').ok);
        } finally { ts.state.stallStat = false; }
        s.pb.close();
        await srv.close();
    });

    it('a file smaller than the preload size: TorrServer finished, so prepare does not wait for the stall timeout', async function () {
        this.timeout(15000);
        const srv = fakeCtlServer('small', () => ({ expiresInMs: 60000 }));
        await srv.listen();
        const s = make('small', path.join(dir, 'small.sock'), { preloadStallMs: 5000, preloadIntervalMs: 20 });
        const s2 = make('small2', path.join(dir, 'small.sock'), { preloadStallMs: 200, preloadIntervalMs: 20 });
        try {
            ts.state.smallFile = 'finished';
            const r = await s.pb.prepare(args, ctx());
            assert.strictEqual(r.status, 'ready');
            const lp = s.pb.diag().lastPrepare;
            assert.strictEqual(lp.preload, 'done');
            assert.ok(lp.stages.filter(x => x.name === 'preload')[0].ms < 2500, JSON.stringify(lp.stages));
            // still preloading (stat 2) with no new bytes: that is a stall, not the end
            ts.state.smallFile = 'preloading';
            await s2.pb.prepare(args, ctx());
            assert.strictEqual(s2.pb.diag().lastPrepare.preload, 'stall');
        } finally { ts.state.smallFile = null; }
        s.pb.close();
        s2.pb.close();
        await srv.close();
    });

    it('the title reaches the player as at most 512 UTF-8 bytes, cut on a character boundary', async function () {
        this.timeout(15000);
        const titles = [];
        const srv = fakeCtlServer('title', (cmd, a) => { if (cmd === 'session.open') titles.push(a.title); return { expiresInMs: 60000 }; });
        await srv.listen();
        const s = make('title', path.join(dir, 'title.sock'));
        const open = t => s.pb.prepare(Object.assign({ title: t }, args), ctx());
        await open('Ж'.repeat(300));
        await open('x' + 'Ж'.repeat(300));
        await open('x' + '\ud83c\udfac'.repeat(200));
        await open('FIXTURE фильм');
        assert.strictEqual(titles[0], 'Ж'.repeat(256));
        assert.strictEqual(titles[1], 'x' + 'Ж'.repeat(255));
        assert.strictEqual(titles[2], 'x' + '\ud83c\udfac'.repeat(127));
        assert.strictEqual(titles[3], 'FIXTURE фильм');
        titles.forEach(t => assert.ok(Buffer.byteLength(t) <= 512));
        s.pb.close();
        await srv.close();
    });

    it('diag before any prepare: only ctl', () => {
        const s = make('none', path.join(dir, 'none.sock'));
        assert.deepStrictEqual(s.pb.diag(), { ctl: 'unknown' });
        s.pb.close();
    });
});

describe('core playback hand-off: mp4 tail prefetch (moov at the end)', () => {
    let dir, ts, media, ranges = [], mp4Name = 'Fixture.Film.2020.1080p-FIXTURE.mp4', holdTail = false;
    const SIZE = 3 * 1048576;
    before(async () => {
        dir = tmp.mkdtemp('cd-tail-');
        media = path.join(dir, 'fixture_media.bin');
        fs.writeFileSync(media, Buffer.alloc(SIZE, 7));
        ts = await startMock('torrserver', { user: CRED.user, pass: CRED.pass, readyAfter: 0, streamFile: media, extra: (req, res, c) => {
            if (c.path === '/stream/' + encodeURIComponent(mp4Name) && c.query.play !== undefined) ranges.push({ range: req.headers.range, auth: req.headers.authorization });
            if (holdTail && c.query.play !== undefined) return true;        // never answer: only cancellation ends it
            if (c.path !== '/torrents') return false;
            let b = {};
            try { b = JSON.parse(c.body || '{}'); } catch (e) { return false; }
            if (b.action !== 'get') return false;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ hash: HASH, title: 'FIXTURE', stat: 3, total_peers: 1, file_stats: [
                { id: 1, path: 'Fixture.Film.2020-FIXTURE/' + mp4Name, length: SIZE },
                { id: 2, path: 'Fixture.Film.2020-FIXTURE/fixture.nfo', length: 100 }
            ] }));
            return true;
        } });
    });
    after(async () => { if (ts) await ts.close(); tmp.rmrf(dir); });

    function make(name, over) {
        const entry = { entryId: 'ts-tail', url: ts.origin, user: CRED.user, password: CRED.pass };
        const rec = { result: { uri: { magnet: 'magnet:?xt=urn:btih:' + HASH } }, media: { tmdbType: 'movie', tmdbId: 900002, title: 'FIXTURE film' } };
        const cl = captureLog();
        const fakeCtl = { closed: false, hello: { caps: [], hw: { ok: false, reason: 'FIXTURE no va', openTimeouts: 1 }, codecs: { h264: 'sw', hevc: 'none' } }, openSession: () => Promise.resolve({}), close: () => {} };
        const pb = createPlayback(Object.assign({
            settings: { primaryTorrServer: () => entry, value: () => undefined }, sources: { get: () => rec }, library: { progressOf: () => undefined }, history: null,
            http: createNodeHttpAdapter(), stateDir: path.join(dir, name), playerCtlPath: path.join(dir, 'FAKE-ctl.sock'), log: cl.log,
            connectCtl: () => Promise.resolve(fakeCtl), pollMs: 1, preloadIntervalMs: 1, preloadStallMs: 500
        }, over || {}));
        pb.open();
        return { pb: pb, lines: cl.lines };
    }
    const args = { sourceId: 'FIXTURE-src', item: { tmdbType: 'movie', tmdbId: 900002 } };

    it('an .mp4 gets one authenticated Range GET of its last 2 MiB on the stream URL', async function () {
        this.timeout(15000);
        ranges = [];
        const s = make('mp4');
        const r = await s.pb.prepare(args, ctx());
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(r.file.fileIndex, 1);
        await waitFor(() => s.pb.diag().lastPrepare && ranges.length === 1);
        assert.strictEqual(ranges[0].range, 'bytes=' + (SIZE - 2 * 1048576) + '-' + (SIZE - 1));
        assert.strictEqual(ranges[0].auth, 'Basic ' + Buffer.from(CRED.user + ':' + CRED.pass).toString('base64'));
        assert.ok(ts.state.log.indexOf('range:' + (SIZE - 2 * 1048576) + '-' + (SIZE - 1)) >= 0, 'the mock served the tail range');
        const d = s.pb.diag();
        assert.ok(['ok', 'pending'].indexOf(d.lastPrepare.tail) >= 0, d.lastPrepare.tail);
        assert.deepStrictEqual(d.hw, { ok: false, reason: 'FIXTURE no va', openTimeouts: 1, h264: 'sw', hevc: 'none' });
        assert.ok(checkValue(PLAYER_SPEC, d, 'player').ok);
        const all = JSON.stringify(s.lines.filter(l => l.msg.indexOf('provider request') < 0));
        [CRED.pass, ts.origin, mp4Name, 'Range', 'bytes='].forEach(x => assert.ok(all.indexOf(x) < 0, 'leaked ' + x));
        s.pb.close();
    });

    it('the tail request is bounded (deadline) and cancelled by close(); prepare never waits for it', async function () {
        this.timeout(15000);
        ranges = [];
        holdTail = true;
        try {
            // the http layer must see a cancellation, not its own ETIMEDOUT (core_service's serviceHttp
            // marks TorrServer as failing on ETIMEDOUT: a slow cold tail must not do that)
            const inner = createNodeHttpAdapter(), seen = [];
            const http = { request: o => {
                const p = inner.request(o);
                if (o.headers && o.headers.Range) { seen.push({ timeoutMs: o.timeoutMs }); p.then(() => {}, e => { seen[seen.length - 1].code = e && e.code; }); }
                return p;
            } };
            const s = make('hold', { tailMs: 400, http: http });
            const r = await s.pb.prepare(args, ctx());
            assert.strictEqual(r.status, 'ready');
            await waitFor(() => ranges.length === 1);
            await waitFor(() => s.lines.some(l => l.msg === 'mp4 tail prefetch' && l.f.result === 'deadline'), 3000);
            await waitFor(() => seen.length === 1 && seen[0].code !== undefined, 3000);
            assert.ok(seen[0].timeoutMs > 400, 'http timeout past the deadline timer: ' + seen[0].timeoutMs);
            assert.notStrictEqual(seen[0].code, 'ETIMEDOUT');
            s.pb.close();
            const s2 = make('hold2', { tailMs: 60000 });
            await s2.pb.prepare(args, ctx());
            await waitFor(() => ranges.length === 2);
            s2.pb.close();                                            // cancels the in-flight tail GET
            await waitFor(() => s2.lines.some(l => l.msg === 'mp4 tail prefetch' && l.f.result === 'canceled'), 3000);
        } finally { holdTail = false; }
    });

    it('a .mkv gets no tail request', async function () {
        this.timeout(15000);
        ranges = [];
        const before = ts.requests.length;
        const prev = mp4Name;
        mp4Name = 'Fixture.Film.2020.1080p-FIXTURE.mkv';
        try {
            const s = make('mkv');
            const r = await s.pb.prepare(args, ctx());
            assert.strictEqual(r.status, 'ready');
            await wait(100);
            const plays = ts.requests.slice(before).filter(q => q.query && q.query.play !== undefined);
            assert.strictEqual(plays.length, 0);
            assert.ok(!('tail' in s.pb.diag().lastPrepare));
            s.pb.close();
        } finally { mp4Name = prev; }
    });
});
