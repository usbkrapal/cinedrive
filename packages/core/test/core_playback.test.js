// SPDX-License-Identifier: MIT
'use strict';
// playback.prepare keeps the stream URL and the TorrServer credentials paired: when the user switches
// or edits the primary TorrServer while a prepare is in flight, Core refuses (bad_state) instead of
// sending server B's password with a URL on server A. Loopback MOCK TorrServers, FAKE player-ctl,
// FIXTURE credentials only. No real server, no car.
const assert = require('assert'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');
const { createPlayback } = require('../core_playback');
const { videoFiles } = require('../../providers/torrserver/torrserver_files');

const HASH = '1111111111111111111111111111111111111111';
const A = { user: 'fixture-a', pass: 'FIXTURE-fake-password-a' };
const B = { user: 'fixture-b', pass: 'FIXTURE-fake-password-b' };

function rejects(p) { return p.then(() => { throw new assert.AssertionError({ message: 'expected a rejection' }); }, e => { if (e instanceof assert.AssertionError) throw e; return e; }); }

describe('core playback: TorrServer entry snapshot (URL and auth stay paired)', () => {
    let dir, tsA, tsB;
    before(async () => {
        dir = tmp.mkdtemp('cd-pb-');
        tsA = await startMock('torrserver', { user: A.user, pass: A.pass, readyAfter: 0 });
        tsB = await startMock('torrserver', { user: B.user, pass: B.pass, readyAfter: 0 });
    });
    after(async () => { for (const m of [tsA, tsB]) if (m) await m.close(); tmp.rmrf(dir); });

    function setup(name) {
        const entries = {
            a: { entryId: 'ts-a', url: tsA.origin, user: A.user, password: A.pass },
            b: { entryId: 'ts-b', url: tsB.origin, user: B.user, password: B.pass }
        };
        const st = { primary: entries.a };
        const settings = { primaryTorrServer: () => st.primary, value: () => undefined };
        const rec = { result: { uri: { magnet: 'magnet:?xt=urn:btih:' + HASH } }, media: { tmdbType: 'movie', tmdbId: 900001, title: 'FIXTURE film' } };
        const opened = [];
        const fakeCtl = { closed: false, hello: { caps: [] }, openSession: a => { opened.push(a); return Promise.resolve({}); }, close: () => {} };
        const pb = createPlayback({
            settings: settings, sources: { get: () => rec }, library: { progressOf: () => undefined }, history: null,
            http: createNodeHttpAdapter(), stateDir: path.join(dir, name), playerCtlPath: path.join(dir, 'FAKE-ctl.sock'),
            connectCtl: () => Promise.resolve(fakeCtl), pollMs: 1, preloadIntervalMs: 1, preloadStallMs: 500
        });
        pb.open();
        return { pb: pb, st: st, entries: entries, opened: opened };
    }
    function ctx(onEvent) {
        return { signal: { aborted: false, addEventListener: () => {}, removeEventListener: () => {} }, event: (n, ev) => { if (onEvent) onEvent(n, ev); } };
    }
    const args = { sourceId: 'FIXTURE-src', item: { tmdbType: 'movie', tmdbId: 900001 } };

    it('suggest: a single video of another episode is not played as the wanted one', () => {
        const s = setup('suggest'), item = { tmdbType: 'tv', tmdbId: 1, season: 1, episode: 2 };
        const one = (path, episode, title) => { const f = s.pb.suggest([{ isVideo: true, path: path, size: 1, season: 1, episode: episode }], item, title); return f ? 'plays' : 'asks'; };
        assert.strictEqual(one('[FixtureGroup] Star Harbor - 01 [720p].mkv', 1, null), 'asks');
        assert.strictEqual(one('Fixture.S01E02.mkv', 2, null), 'plays');
        assert.strictEqual(one('Fixture.mkv', 0, null), 'plays', 'a file that names no episode');
        assert.strictEqual(one('9 lives.mkv', 9, '2'), 'plays', 'the release title names the episode');
        assert.strictEqual(one('Fixture.S01E01-E02.mkv', 1, null), 'plays', 'two episodes in one file');
        s.pb.close();
    });
    it('suggest: a pack of several seasons never gives an episode of another season', () => {
        const s = setup('seasons');
        const pack = counts => { const l = []; counts.forEach((n, i) => { for (let e = 1; e <= n; e++) l.push({ id: l.length + 1, length: 1e9, path: 'Star Harbor/Season ' + (i + 1) + '/Star.Harbor.S0' + (i + 1) + 'E' + (e < 10 ? '0' : '') + e + '.mkv' }); }); return l; };
        const pick = (stats, season, episode) => {
            const f = s.pb.suggest(videoFiles(stats, { isSerial: true }).map(v => Object.assign({ isVideo: true, size: v.length }, v)), { tmdbType: 'tv', tmdbId: 1, season: season, episode: episode }, null);
            return f && f.path.split('/').pop();
        };
        assert.strictEqual(pick(pack([8, 9]), 1, 9), null, 'S02E09 is not the ninth episode of season 1');
        assert.strictEqual(pick(pack([9, 8]), 2, 9), null);
        assert.strictEqual(pick(pack([8, 8]), 1, 9), null);
        assert.strictEqual(pick(pack([8, 9]), 2, 9), 'Star.Harbor.S02E09.mkv');
        assert.strictEqual(pick([1, 2, 3].map(n => ({ id: n, length: 1e9, path: 'Star Harbor/0' + n + '.mkv' })), 2, 3), '03.mkv', 'files that name no season');
        s.pb.close();
    });
    it('no change: session.open gets the URL and the auth of the same server', async function () {
        this.timeout(10000);
        const s = setup('same');
        const r = await s.pb.prepare(Object.assign({ fileIndex: 3 }, args), ctx());
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(s.opened.length, 1);
        assert.ok(s.opened[0].url.indexOf(tsA.origin + '/') === 0);
        assert.deepStrictEqual(s.opened[0].auth, { user: A.user, password: A.pass });
        s.pb.close();
    });

    it('primary switched to another server during preload -> bad_state, no session.open, B password never sent', async function () {
        this.timeout(10000);
        const s = setup('switch');
        const e = await rejects(s.pb.prepare(Object.assign({ fileIndex: 3 }, args), ctx((n, ev) => {
            if (ev.stage === 'preloading') s.st.primary = s.entries.b;
        })));
        assert.strictEqual(e.ipcCode || e.code, 'bad_state');
        assert.strictEqual(s.opened.length, 0, 'nothing handed to the player');
        assert.strictEqual(tsB.requests.length, 0, 'server B was never contacted');
        assert.ok(JSON.stringify(e.message || '').indexOf(B.pass) < 0);
        s.pb.close();
    });

    it('password of the same entry edited during preload -> bad_state, no session.open', async function () {
        this.timeout(10000);
        const s = setup('edit');
        const e = await rejects(s.pb.prepare(Object.assign({ fileIndex: 3 }, args), ctx((n, ev) => {
            if (ev.stage === 'preloading') s.st.primary = Object.assign({}, s.entries.a, { password: 'FIXTURE-fake-new-password' });
        })));
        assert.strictEqual(e.ipcCode || e.code, 'bad_state');
        assert.strictEqual(s.opened.length, 0);
        s.pb.close();
    });

    it('a settings change during an add error does not mask the real error with not_configured', async function () {
        this.timeout(10000);
        const s = setup('mask');
        tsA.override({ match: /^\/torrents$/, status: 500, body: 'FIXTURE fail', times: 1 });
        // the primary TorrServer is removed while the failing request is in flight
        const e = await rejects(s.pb.prepare(Object.assign({ fileIndex: 3 }, args), ctx((n, ev) => { if (ev.stage === 'adding') s.st.primary = null; })));
        assert.notStrictEqual(e.ipcCode || e.code, 'not_configured');
        s.pb.close();
    });
});

describe('core playback: the work budget ends before Core\'s request timeout', () => {
    let dir, ts;
    let trickle = 0;
    before(async () => {
        dir = tmp.mkdtemp('cd-pb-budget-');
        // MOCK TorrServer whose preload advances a few bytes per stat and never reaches 95 %
        ts = await startMock('torrserver', { readyAfter: 0, extra: (req, res, c) => {
            if (!/^\/stream/.test(c.path) || c.query.stat === undefined) return false;
            trickle += 10;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ hash: HASH, stat: 2, preloaded_bytes: trickle, preload_size: 64 * 1048576, total_peers: 1 }));
            return true;
        } });
    });
    after(async () => { if (ts) await ts.close(); tmp.rmrf(dir); });

    function make(name, over) {
        const entry = { entryId: 'ts-x', url: ts.origin };
        const rec = { result: { uri: { magnet: 'magnet:?xt=urn:btih:' + HASH } }, media: { tmdbType: 'movie', tmdbId: 900001, title: 'FIXTURE film' } };
        const opened = [];
        const fakeCtl = { closed: false, hello: { caps: [] }, openSession: a => { opened.push(a); return Promise.resolve({}); }, close: () => {} };
        const pb = createPlayback(Object.assign({
            settings: { primaryTorrServer: () => entry, value: () => undefined }, sources: { get: () => rec }, library: { progressOf: () => undefined }, history: null,
            http: createNodeHttpAdapter(), stateDir: path.join(dir, name), playerCtlPath: path.join(dir, 'FAKE-ctl.sock'),
            connectCtl: () => Promise.resolve(fakeCtl), pollMs: 20, preloadIntervalMs: 20, preloadStallMs: 60000, workBudgetMs: 600
        }, over || {}));
        pb.open();
        return { pb: pb, opened: opened };
    }
    const c = () => ({ signal: { aborted: false, addEventListener: () => {}, removeEventListener: () => {} }, event: () => {} });

    it('a preload that trickles forever stops at the budget and the session opens anyway', async function () {
        this.timeout(10000);
        const s = make('trickle');
        const t0 = Date.now();
        const r = await s.pb.prepare({ sourceId: 'FIXTURE-src', item: { tmdbType: 'movie', tmdbId: 900001 }, fileIndex: 3 }, c());
        const ms = Date.now() - t0;
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(s.opened.length, 1);
        assert.ok(ms < 3000, 'took ' + ms + ' ms (stall timer alone would take 60 s)');
        assert.ok(trickle > 0, 'preload was polled');
        s.pb.close();
    });
    it('metadata that never arrives: timeout at the budget, not after 45 polls', async function () {
        this.timeout(10000);
        const s = make('nometa', { pollMs: 200 });
        ts.override({ match: /^\/torrents$/, status: 200, body: { hash: HASH, stat: 1, file_stats: [] } });
        try {
            const t0 = Date.now();
            const e = await rejects(s.pb.prepare({ sourceId: 'FIXTURE-src', item: { tmdbType: 'movie', tmdbId: 900001 }, fileIndex: 3 }, c()));
            const ms = Date.now() - t0;
            assert.strictEqual(e.ipcCode || e.code, 'timeout');
            assert.ok(ms < 3000, 'took ' + ms + ' ms (45 polls x 200 ms = 9 s)');
        } finally { ts.clearOverrides(); s.pb.close(); }
    });
});

describe('core image cache budget (image dir is tmpfs RAM on mgu)', () => {
    const { createCore, imageBudget, IMG_RAM_CAP_MGU } = require('../core_service');
    it('3/4 of cache.maxMB on emu; capped at 32 MiB on mgu; explicit cap wins', () => {
        const MB = 1048576;
        assert.strictEqual(IMG_RAM_CAP_MGU, 32 * MB);
        assert.strictEqual(imageBudget(128 * MB, { platform: 'emu' }), 96 * MB);
        assert.strictEqual(imageBudget(128 * MB, { platform: 'mgu' }), 32 * MB);
        assert.strictEqual(imageBudget(512 * MB, { platform: 'mgu' }), 32 * MB);
        assert.strictEqual(imageBudget(16 * MB, { platform: 'mgu' }), 12 * MB);
        assert.strictEqual(imageBudget(128 * MB, { platform: 'mgu', imgRamCapBytes: 8 * MB }), 8 * MB);
    });
    it('a started Core on platform mgu applies the cap to the image store', async () => {
        const dir = tmp.mkdtemp('cd-budget-');
        const core = createCore({ stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, platform: 'mgu',
            http: createNodeHttpAdapter(), version: '0.1.0-test' });
        try {
            await core.start();
            assert.strictEqual(core.imageStore.maxBytes(), IMG_RAM_CAP_MGU);
        } finally { await core.stop(); tmp.rmrf(dir); }
    });
});
