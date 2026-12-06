// SPDX-License-Identifier: MIT
'use strict';
// The real Core end to end on the desk: UI client (strict contract) -> core.sock -> Core -> loopback
// MOCK TMDB / Jackett / TorrServer servers (tests/contract/mock_servers.js, FIXTURE data) and a
// FAKE player-ctl.sock. Flow: settings -> settings.test -> catalog -> image -> sources.find ->
// playback.files -> playback.prepare -> session.open on player-ctl -> progress/history/continue.
// No real server, no real network, no car.
const assert = require('assert'), fs = require('fs'), path = require('path'), http = require('http');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');
const { createCore } = require('../core_service');
const { connectCore } = require('../../core_api/core_client');
const { createIpcServer } = require('../../ipc/ipc_server');
const P = require('../../player_client/player_schemas');
const { createLogger, createMemorySink } = require('../../log/log');

const TMDB_KEY = 'FIXTURE0fake0tmdb0key0flow';
const JACKETT_KEY = 'FIXTURE-jackett-key';
const TS_USER = 'fixture', TS_PASS = 'FIXTURE-fake-ts-password';
const POSTER = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'fixtures', 'images', 'fixture_poster_300x450.jpg'));

function rejects(p) { return p.then(() => { throw new assert.AssertionError({ message: 'expected a rejection' }); }, e => { if (e instanceof assert.AssertionError) throw e; return e; }); }

describe('core end to end (mock TMDB/Jackett/TorrServer, fake player-ctl)', () => {
    let dir, tmdb, jackett, ts, img, imgOrigin, core, c, ctlServer, sink;
    const opened = [];

    before(async function () {
        this.timeout(20000);
        dir = tmp.mkdtemp('cd-flow-');
        tmdb = await startMock('tmdb', { apiKey: TMDB_KEY });
        jackett = await startMock('jackett', { apiKey: JACKETT_KEY });
        ts = await startMock('torrserver', { user: TS_USER, pass: TS_PASS, readyAfter: 1 });
        img = http.createServer((req, res) => {
            if (/^\/t\/p\/w342\/fixturePoster1\.jpg$/.test(req.url)) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(POSTER); return; }
            res.writeHead(404); res.end();
        });
        await new Promise(r => img.listen(0, '127.0.0.1', r));
        imgOrigin = 'http://127.0.0.1:' + img.address().port;
        const ctlPath = path.join(dir, 'ctl.sock');
        ctlServer = createIpcServer({
            path: ctlPath, proto: P.PROTO, version: 'FAKE-player', caps: ['sessions'], allowAnyPeer: true,
            commands: {
                'session.open': { schema: P.CTL_COMMANDS['session.open'], handle: a => { opened.push(a); return {}; } },
                'session.revoke': { schema: P.CTL_COMMANDS['session.revoke'], handle: () => ({}) },
                status: { schema: {}, handle: () => ({ state: 'Idle' }) }
            }
        });
        await ctlServer.listen();
        sink = createMemorySink();
        const http2 = createNodeHttpAdapter({ map: { 'https://tmdb.fixture.invalid': tmdb.origin, 'https://img.fixture.invalid': imgOrigin } });
        core = createCore({
            stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, http: http2, version: '0.1.0-test',
            playerCtlPath: ctlPath, pollMs: 5, preloadIntervalMs: 5, preloadStallMs: 3000,
            log: createLogger({ name: 'core', level: 'DEBUG', sink: sink })
        });
        await core.start();
        c = await connectCore({ path: path.join(dir, 'core.sock'), strict: true });
    });
    after(async () => {
        if (c) c.close();
        if (core) await core.stop();
        if (ctlServer) await ctlServer.close();
        for (const m of [tmdb, jackett, ts]) if (m) await m.close();
        if (img) await new Promise(r => img.close(r));
        tmp.rmrf(dir);
    });

    it('first run: TMDB rows need the key (not_configured tmdb); library rows work without it', async () => {
        const h = await c.call('catalog.home');
        assert.ok(h.rows.every(r => r.source === 'library'));
        const e = await rejects(c.call('catalog.row', { rowId: 'popular_movie' }));
        assert.strictEqual(e.code, 'not_configured');
        assert.strictEqual(e.detail, 'tmdb');
        assert.strictEqual((await rejects(c.call('sources.find', { tmdbType: 'movie', tmdbId: 900001 }))).code, 'not_configured');
    });

    it('settings: the user configures TMDB, a parser and a TorrServer; settings.test probes each', async () => {
        await c.call('settings.set', { values: {
            'tmdb.key': TMDB_KEY, 'tmdb.apiBase': 'https://tmdb.fixture.invalid/3', 'tmdb.imageBase': 'https://img.fixture.invalid/t/p', 'tmdb.language': 'en-US',
            parsers: [{ entryId: 'jk1', type: 'jackett', name: 'FIXTURE Jackett', url: jackett.origin, apiKey: JACKETT_KEY, enabled: true, priority: 0 }],
            torrservers: [{ entryId: 'ts1', name: 'FIXTURE TS', url: ts.origin, user: TS_USER, password: TS_PASS, primary: true }]
        } });
        const t1 = await c.call('settings.test', { kind: 'tmdb' });
        assert.strictEqual(t1.status, 'ok', JSON.stringify(t1));
        const t2 = await c.call('settings.test', { kind: 'parser', entryId: 'jk1' });
        assert.strictEqual(t2.status, 'ok', JSON.stringify(t2));
        const t3 = await c.call('settings.test', { kind: 'torrserver', entryId: 'ts1' });
        assert.strictEqual(t3.status, 'ok', JSON.stringify(t3));
        assert.ok(t3.version);
        assert.strictEqual((await c.call('settings.test', { kind: 'parser', entryId: 'nope' })).status, 'not_found');
    });

    it('catalog: home rows load one by one; search; details; season; person; genres; discover', async () => {
        const h = await c.call('catalog.home');
        const ids = h.rows.map(r => r.rowId);
        ['trending_week', 'popular_movie', 'popular_tv', 'top_rated_movie'].forEach(id => assert.ok(ids.indexOf(id) >= 0, id));
        for (const id of ids.filter(x => x !== 'continue' && x !== 'bookmarks' && x !== 'history')) {
            const p = await c.call('catalog.row', { rowId: id, page: 1 });
            assert.ok(p.items.length > 0, id);
            assert.ok(p.items.every(x => x.tmdbType !== 'person'), id);
        }
        const s = await c.call('catalog.search', { query: 'General' });
        assert.deepStrictEqual(s.items.map(x => x.tmdbType).sort(), ['movie', 'person', 'tv']);
        const d = await c.call('catalog.details', { tmdbType: 'movie', tmdbId: 900001 });
        assert.strictEqual(d.title, 'The General');
        assert.strictEqual(d.bookmarked, false);
        assert.ok(d.cast.length > 0 && d.recommendations.length > 0);
        const tv = await c.call('catalog.details', { tmdbType: 'tv', tmdbId: 800001 });
        assert.ok(tv.seasons.length >= 1);
        const se = await c.call('catalog.season', { tmdbId: 800001, season: 1, offset: 0, limit: 2 });
        assert.strictEqual(se.episodes.length, 2);
        assert.ok(se.totalEpisodes >= 2);
        const pe = await c.call('catalog.person', { personId: 700001 });
        assert.ok(pe.name);
        assert.ok((await c.call('catalog.genres', { tmdbType: 'movie' })).genres.length > 0);
        assert.ok((await c.call('catalog.discover', { tmdbType: 'movie', genreIds: [35], sortBy: 'rating', year: 1926, minRating: 5 })).items.length > 0);
        const disc = tmdb.requests.filter(r => r.path === '/3/discover/movie').pop();
        assert.strictEqual(disc.query.sort_by, 'vote_average.desc');
        assert.strictEqual(disc.query.with_genres, '35');
        assert.strictEqual(disc.query.primary_release_year, '1926');
        const n = tmdb.requests.length;
        await c.call('catalog.details', { tmdbType: 'movie', tmdbId: 900001 });
        assert.strictEqual(tmdb.requests.length, n, 'details served from the cache');
        const nf = await rejects(c.call('catalog.details', { tmdbType: 'movie', tmdbId: 123456 }));
        assert.strictEqual(nf.code, 'not_found');
    });

    it('image.get: poster decoded into a premultiplied RGBA file the UI can read', async () => {
        const r = await c.call('image.get', { path: '/fixturePoster1.jpg', size: 'w342', w: 150, h: 225, fit: 'cover' });
        assert.strictEqual(r.bytes, 150 * 225 * 4);
        assert.strictEqual(fs.readFileSync(r.file).length, r.bytes);
        const d = await c.call('diag.status');
        assert.ok(d.cache.imageBytes >= r.bytes);
        assert.strictEqual(d.net.tmdb, 'ok');
    });

    let srcs = [];
    it('sources.find streams judged, link-free results and ends with one sources.done', async () => {
        const partials = [];
        const s = c.findSources({ tmdbType: 'movie', tmdbId: 900001 }, { onPartial: p => partials.push(p) });
        const started = await s.started;
        assert.strictEqual(started.title, 'The General');
        assert.strictEqual(started.providers[0].status, 'pending');
        const done = await s.done;
        assert.strictEqual(done.canceled, false);
        assert.strictEqual(done.providers[0].status, 'ok');
        srcs = [].concat.apply([], partials.map(p => p.results));
        assert.ok(srcs.length >= 3 && done.total === srcs.length, done.total + ' / ' + srcs.length);
        const json = JSON.stringify(partials);
        ['magnet', 'btih', '1111111111111111111111111111111111111111', JACKETT_KEY, 'jackett_apikey', '/dl/'].forEach(w => assert.ok(json.indexOf(w) < 0, 'no ' + w + ' in UI events'));
        const by = t => srcs.filter(x => x.title.indexOf(t) >= 0)[0];
        assert.strictEqual(by('Metropolis').verdict.level, 'unsupported');
        assert.ok(by('Metropolis').verdict.reasons.some(r => r.code === 'res_over_1080'));
        assert.ok(by('Nosferatu').verdict.reasons.some(r => r.code === 'keyed_link'));
        assert.ok(by('Nosferatu').verdict.reasons.some(r => r.code === 'aac_ok'));
        assert.strictEqual(srcs.filter(x => x.title.indexOf('General') >= 0).length, 1, 'same infohash from two titles = one source');
        assert.strictEqual(by('General').seeders, 200, 'the copy with more seeders is kept');
        assert.ok(by('Metropolis').rank > by('Nosferatu').rank, 'unsupported after playable');
        const q = jackett.requests.filter(r => /results$/.test(r.path)).pop();
        assert.strictEqual(q.query.Query, 'The General');
    });

    it('cancel {target} ends a running search with sources.done canceled', async () => {
        jackett.override({ match: /results$/, delayMs: 3000, times: 1 });
        const s = c.findSources({ tmdbType: 'movie', tmdbId: 900001 });
        await s.started;
        s.cancel();
        const done = await s.done;
        assert.strictEqual(done.canceled, true);
        assert.strictEqual(done.providers[0].status, 'canceled');
    });

    it('playback: keyed link needs consent; files; choose_file; ready -> session.open on player-ctl', async function () {
        this.timeout(20000);
        const keyed = srcs.filter(x => x.title.indexOf('Nosferatu') >= 0)[0];
        const e = await rejects(c.call('playback.files', { sourceId: keyed.sourceId }));
        assert.strictEqual(e.code, 'consent_required');
        const general = srcs.filter(x => x.title.indexOf('General') >= 0)[0];
        const stages = [];
        c.on('playback.progress', ev => stages.push(ev.stage));
        const f = await c.call('playback.files', { sourceId: general.sourceId });
        assert.strictEqual(f.files.filter(x => x.isVideo).length, 3);
        assert.ok(f.files.some(x => !x.isVideo));
        assert.ok(stages.indexOf('adding') >= 0);
        const item = { tmdbType: 'movie', tmdbId: 900001 };
        const choose = await c.call('playback.prepare', { sourceId: general.sourceId, item: item });
        assert.strictEqual(choose.status, 'choose_file');
        const ready = await c.call('playback.prepare', { sourceId: general.sourceId, item: item, fileIndex: 3, title: 'The General' });
        assert.strictEqual(ready.status, 'ready');
        assert.ok(/^[0-9a-f]{32}$/.test(ready.session));
        assert.strictEqual(ready.expiresInMs, 60000);
        assert.strictEqual(ready.startMs, 0);
        assert.ok(stages.indexOf('preloading') >= 0 && stages.indexOf('opening') >= 0);
        const so = opened[opened.length - 1];
        assert.strictEqual(so.session, ready.session);
        assert.ok(so.url.indexOf(ts.origin + '/stream/') === 0, 'stream URL on the TorrServer');
        assert.ok(/link=1111111111111111111111111111111111111111/.test(so.url) && /index=3/.test(so.url) && /&play$/.test(so.url));
        assert.ok(!/@/.test(so.url), 'no userinfo in the URL');
        assert.deepStrictEqual(so.auth, { user: TS_USER, password: TS_PASS });
        assert.ok(JSON.stringify(ready).indexOf(ts.origin) < 0 && JSON.stringify(ready).indexOf(TS_PASS) < 0, 'UI never sees URL or credentials');
        const add = ts.requests.filter(r => r.path === '/torrents' && /"action":"add"/.test(r.body))[0];
        assert.ok(/magnet:/.test(JSON.parse(add.body).link), 'magnet preferred');
        assert.strictEqual(add.headers.authorization, 'Basic ' + Buffer.from(TS_USER + ':' + TS_PASS).toString('base64'));
        // with consent the keyed link is handed to TorrServer
        const ok = await c.call('playback.files', { sourceId: keyed.sourceId, consentKeyedLink: true });
        assert.ok(ok.files.length > 0);
        assert.ok(ts.state.log.every(x => !/^(drop|rem|wipe)/.test(x)), 'nothing dropped/removed/wiped');
    });

    it('tv: episode search, prepare picks the matching file; progress resumes; history/continue', async function () {
        this.timeout(20000);
        const s = c.findSources({ tmdbType: 'tv', tmdbId: 800001, season: 1, episode: 2 });
        await s.started;
        await s.done;
        const all = [];
        // results arrive as events; collect from a second search with a listener
        const s2 = c.findSources({ tmdbType: 'tv', tmdbId: 800001, season: 1, episode: 2 }, { onPartial: p => p.results.forEach(r => all.push(r)) });
        await s2.done;
        const src = all.filter(x => x.verdict.level !== 'unsupported' && x.title.indexOf('Nosferatu') < 0)[0];
        const item = { tmdbType: 'tv', tmdbId: 800001, season: 1, episode: 2 };
        await c.call('library.progress.save', { item: item, posMs: 125000, durationMs: 2400000, title: 'Fixture Show' });
        const r = await c.call('playback.prepare', { sourceId: src.sourceId, item: item });
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(r.file.fileIndex, 2, 'S01E02 file');
        assert.strictEqual(r.file.episode, 2);
        assert.strictEqual(r.startMs, 125000, 'resumes from saved progress');
        await c.call('library.progress.save', { item: item, posMs: 300000, durationMs: 2400000 });
        const home = await c.call('catalog.home');
        assert.strictEqual(home.rows[0].rowId, 'continue');
        const row = await c.call('catalog.row', { rowId: 'continue' });
        assert.strictEqual(row.items[0].tmdbId, 800001);
        const det = await c.call('catalog.details', { tmdbType: 'tv', tmdbId: 800001 });
        assert.deepStrictEqual([det.lastEpisode.season, det.lastEpisode.episode, det.lastEpisode.posMs], [1, 2, 300000]);
        const se = await c.call('catalog.season', { tmdbId: 800001, season: 1 });
        assert.strictEqual(se.episodes.filter(e => e.episode === 2)[0].progress.posMs, 300000);
        assert.strictEqual(core.sources.size() > 0, true);
    });

    it('player-ctl gone -> player_down (diag says down); unknown sourceId -> expired', async function () {
        this.timeout(20000);
        const e = await rejects(c.call('playback.files', { sourceId: 'sDOESNOTEXIST0000' }));
        assert.strictEqual(e.code, 'expired');
        await ctlServer.close();
        ctlServer = null;
        await new Promise(r => setTimeout(r, 50));
        const general = srcs.filter(x => x.title.indexOf('General') >= 0)[0];
        const pd = await rejects(c.call('playback.prepare', { sourceId: general.sourceId, item: { tmdbType: 'movie', tmdbId: 900001 }, fileIndex: 3 }));
        assert.strictEqual(pd.code, 'player_down');
        assert.strictEqual((await c.call('diag.status')).player.ctl, 'down');
    });

    it('secrets never reach the log; logs carry hosts only', () => {
        const text = sink.text();
        [TMDB_KEY, JACKETT_KEY, TS_PASS, Buffer.from(TS_USER + ':' + TS_PASS).toString('base64')].forEach(s => assert.ok(text.indexOf(s) < 0, 'secret in log'));
        assert.ok(text.indexOf('link=1111') < 0, 'no stream URL in the log');
    });
});
