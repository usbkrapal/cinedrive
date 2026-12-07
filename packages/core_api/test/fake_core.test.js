// SPDX-License-Identifier: MIT
'use strict';
// The FAKE Core (dev/fake_core.js) against the contract, through the UI client (core_client.js,
// strict validation of every reply and event), plus the catalogue/sources/playback flows the
// UI is built on. Loopback Unix sockets only.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createFakeCore, parseArgs } = require('../../../dev/fake_core');
const { createFakePlayer } = require('../../../dev/fake_player');
const { connectCore } = require('../core_client');
const { defineCoreContractTests, raw, rejectsWith } = require('./contract_suite');
const { createCancelSource } = require('../../networking/cancel_token');
const api = require('../schemas');

/** A source the fake can play without the keyed-link consent. */
const playable = res => res.filter(r => r.verdict.level === 'ok' && !r.verdict.reasons.some(x => x.code === 'keyed_link'))[0];

defineCoreContractTests('FAKE core, empty profile', async () => {
    const dir = tmp.mkdtemp('cd-fc-');
    const core = createFakeCore({ socketPath: path.join(dir, 'c.sock'), imgDir: path.join(dir, 'img'), profile: 'empty' });
    await core.start();
    return { socketPath: path.join(dir, 'c.sock'), stop: async () => { await core.stop(); tmp.rmrf(dir); } };
});

describe('fake core: demo catalogue through core_client', () => {
    let dir, core, player, c;
    const logs = [];
    before(async () => {
        dir = tmp.mkdtemp('cd-fc-');
        player = createFakePlayer({ sockPath: path.join(dir, 'p.sock'), ctlPath: path.join(dir, 'pc.sock'), shmDir: path.join(dir, 'shm'), w: 64, h: 48, fps: 10, stepMs: 5, durationMs: 5000 });
        await player.start();
        core = createFakeCore({ socketPath: path.join(dir, 'c.sock'), imgDir: path.join(dir, 'img'), playerCtlPath: path.join(dir, 'pc.sock'), log: s => logs.push(s) });
        await core.start();
        c = await connectCore({ path: path.join(dir, 'c.sock'), strict: true });
        c.on('error', e => logs.push('client error ' + e.message + ' ' + e.detail));
    });
    after(async () => { c.close(); await core.stop(); await player.stop(); tmp.rmrf(dir); assert.deepStrictEqual(logs.filter(l => /BUG|client error/.test(l)), []); });

    it('home rows -> pages of 20 cards; library rows appear once there is data', async () => {
        const home = await c.call('catalog.home');
        assert.ok(home.rows.length >= 7);
        assert.ok(!home.rows.some(r => r.rowId === 'bookmarks'));
        const p1 = await c.call('catalog.row', { rowId: home.rows[0].rowId });
        assert.strictEqual(p1.items.length, 20);
        assert.ok(p1.totalPages >= 2);
        const last = await c.call('catalog.row', { rowId: 'popular_movie', page: p1.totalPages + 1 });
        assert.strictEqual(last.items.length, 0);
        await c.call('library.bookmark.add', { item: { tmdbType: 'movie', tmdbId: 900005 }, title: 'x' });
        assert.ok((await c.call('catalog.home')).rows.some(r => r.rowId === 'bookmarks'));
        assert.strictEqual((await c.call('catalog.row', { rowId: 'bookmarks' })).items[0].tmdbId, 900005);
        await rejectsWith(c.call('catalog.row', { rowId: 'no_such_row' }), 'not_found');
    });
    it('genre rows, genres, discover filters', async () => {
        const g = await c.call('catalog.genres', { tmdbType: 'movie' });
        const id = g.genres[0].id;
        const row = await c.call('catalog.row', { rowId: 'genre:movie:' + id });
        assert.ok(row.items.length > 0 && row.items.every(x => x.genreIds.indexOf(id) >= 0));
        const d = await c.call('catalog.discover', { tmdbType: 'movie', minRating: 8, sortBy: 'rating' });
        assert.ok(d.items.every(x => x.rating >= 8));
        for (let i = 1; i < d.items.length; i++) assert.ok(d.items[i - 1].rating >= d.items[i].rating);
    });
    it('discover 1.3: any of the genres, year range, votes, country, released; a wrong combination is refused', async () => {
        const all = await c.call('catalog.discover', { tmdbType: 'movie', genreIds: [1, 2] });
        const any = await c.call('catalog.discover', { tmdbType: 'movie', genreIds: [1, 2], genreMatch: 'any' });
        assert.ok(any.totalResults > all.totalResults);
        assert.ok(any.items.every(x => x.genreIds.indexOf(1) >= 0 || x.genreIds.indexOf(2) >= 0));
        const d = await c.call('catalog.discover', { tmdbType: 'movie', yearFrom: 1980, yearTo: 1989, originCountry: 'US', minVotes: 100, releasedOnly: true });
        assert.ok(d.items.length > 0 && d.items.every(x => x.year >= 1980 && x.year <= 1989));
        await rejectsWith(c.call('catalog.discover', { tmdbType: 'tv', yearFrom: 2001, yearTo: 2000 }), 'bad_args');
        await rejectsWith(c.call('catalog.discover', { tmdbType: 'tv', year: 2001, yearTo: 2002 }), 'bad_args');
        await rejectsWith(c.call('catalog.discover', { tmdbType: 'tv', originCountry: 'us' }), 'bad_args');
    });
    it('search: titles and persons; "fake:error" -> unreachable; cancel by signal', async () => {
        const r = await c.call('catalog.search', { query: 'маяк' });
        assert.ok(r.items.length > 0 && r.items.every(x => /маяк/i.test(x.title)));
        const p = await c.call('catalog.search', { query: 'Fixturova', kind: 'person' });
        assert.ok(p.items.length > 0 && p.items.every(x => x.tmdbType === 'person' && x.profilePath));
        await rejectsWith(c.call('catalog.search', { query: 'fake:error' }), 'unreachable');
        const cs = createCancelSource();
        const slow = c.call('catalog.search', { query: 'fake:slow' }, { signal: cs.token });
        setTimeout(() => cs.cancel('user'), 30);
        const t0 = Date.now();
        await rejectsWith(slow, 'canceled');
        assert.ok(Date.now() - t0 < 3000);
    });
    it('details (movie, tv), season paging, person credits', async () => {
        const m = await c.call('catalog.details', { tmdbType: 'movie', tmdbId: 900003 });
        assert.ok(m.overview.length <= 2000 && m.cast.length > 0 && m.recommendations.length > 0);
        const tv = await c.call('catalog.details', { tmdbType: 'tv', tmdbId: 950001 });
        assert.strictEqual(tv.seasons[0].episodeCount, 120);
        const s0 = await c.call('catalog.season', { tmdbId: 950001, season: 1 });
        const s3 = await c.call('catalog.season', { tmdbId: 950001, season: 1, offset: 80 });
        assert.strictEqual(s0.episodes.length, 40);
        assert.strictEqual(s3.episodes[0].episode, 81);
        assert.strictEqual(s3.totalEpisodes, 120);
        const person = await c.call('catalog.person', { personId: m.cast[0].personId });
        assert.ok(person.credits.some(x => x.tmdbId === 900003));
        await rejectsWith(c.call('catalog.details', { tmdbType: 'movie', tmdbId: 5 }), 'not_found');
    });
    it('progress shows up in details and season episodes', async () => {
        await c.call('library.progress.save', { item: { tmdbType: 'tv', tmdbId: 950002, season: 1, episode: 3 }, posMs: 90000, durationMs: 1800000 });
        const tv = await c.call('catalog.details', { tmdbType: 'tv', tmdbId: 950002 });
        assert.deepStrictEqual([tv.lastEpisode.season, tv.lastEpisode.episode, tv.lastEpisode.posMs], [1, 3, 90000]);
        const s = await c.call('catalog.season', { tmdbId: 950002, season: 1 });
        assert.strictEqual(s.episodes[2].progress.posMs, 90000);
    });
    it('image.get writes premultiplied RGBA of exactly w*h*4 bytes, ≤ 1024 px', async () => {
        const a = await c.call('image.get', { path: '/fake_poster_m900001.png', size: 'w342', w: 200, h: 300 });
        assert.deepStrictEqual([a.w, a.h, a.stride, a.bytes], [200, 300, 800, 240000]);
        assert.strictEqual(fs.statSync(a.file).size, a.bytes);
        const b = await c.call('image.get', { path: '/fake_backdrop_m900001.png', size: 'original' });
        assert.ok(b.w <= 1024 && b.h <= 1024);
        const again = await c.call('image.get', { path: '/fake_poster_m900001.png', size: 'w342', w: 200, h: 300 });
        assert.strictEqual(again.key, a.key);
        assert.ok((await c.call('cache.clear', { what: 'images' })).freedBytes >= a.bytes);
        assert.ok(!fs.existsSync(a.file));
    });
    it('sources.find streams partial events then done; verdicts carry reasons; no links reach the UI', async () => {
        const partials = [];
        const s = c.findSources({ tmdbType: 'movie', tmdbId: 900001 }, { onPartial: e => partials.push(e) });
        const started = await s.started;
        assert.strictEqual(started.searchId, s.searchId);
        assert.ok(started.providers.every(p => p.status === 'pending'));
        const done = await s.done;
        assert.strictEqual(done.canceled, false);
        assert.strictEqual(done.total, partials.reduce((n, e) => n + e.results.length, 0));
        const all = [].concat.apply([], partials.map(e => e.results));
        ['ok', 'unsupported', 'warn'].forEach(l => assert.ok(all.some(x => x.verdict.level === l), l));
        assert.ok(all.some(x => x.verdict.reasons.some(r => r.code === 'hevc_gated' && r.severity === 'block')));
        const text = JSON.stringify(partials);
        assert.ok(!/magnet:|https?:\/\/|infohash|torrentUrl/i.test(text), 'no links, hashes or URLs in source views');
    });
    it('sources.find: no results for some titles; cancel ends the stream with canceled:true', async () => {
        const e = await c.findSources({ tmdbType: 'movie', tmdbId: 900004 + (7 - 900004 % 7) % 7 }).done;
        assert.strictEqual(e.total, 0);
        assert.ok(e.providers.every(p => p.status === 'empty'));
        await c.call('settings.set', { values: { 'ui.language': 'ru' } });
        const slowCore = createFakeCore({ socketPath: path.join(dir, 's.sock'), imgDir: path.join(dir, 'img2'), latencyMs: 400 });
        await slowCore.start();
        const sc = await connectCore({ path: path.join(dir, 's.sock'), strict: true });
        const s = sc.findSources({ tmdbType: 'movie', tmdbId: 900001 });
        await s.started;
        s.cancel();
        const d = await s.done;
        assert.strictEqual(d.canceled, true);
        assert.ok(d.providers.some(p => p.status === 'canceled'));
        sc.close();
        await slowCore.stop();
    });
    it('playback: files, keyed-link consent, choose_file, ready session the fake player accepts', async () => {
        const res = [];
        await c.findSources({ tmdbType: 'movie', tmdbId: 900010 }, { onPartial: e => e.results.forEach(r => res.push(r)) }).done;
        const keyed = res.filter(r => r.verdict.reasons.some(x => x.code === 'keyed_link'))[0];
        await rejectsWith(c.call('playback.files', { sourceId: keyed.sourceId }), 'consent_required');
        assert.ok((await c.call('playback.files', { sourceId: keyed.sourceId, consentKeyedLink: true })).files.length > 0);
        const two = res.filter(r => /BDRip/.test(r.title))[0];
        const item = { tmdbType: 'movie', tmdbId: 900010 };
        const choose = await c.call('playback.prepare', { sourceId: two.sourceId, item: item });
        assert.strictEqual(choose.status, 'choose_file');
        assert.strictEqual(choose.files.filter(f => f.isVideo).length, 2);
        const progress = [];
        const onProg = ev => progress.push(ev.stage);
        c.on('playback.progress', onProg);
        const ready = await c.call('playback.prepare', { sourceId: two.sourceId, item: item, fileIndex: 2 });
        c.removeListener('playback.progress', onProg);
        assert.strictEqual(ready.status, 'ready');
        assert.ok(/^[0-9a-f]{32}$/.test(ready.session));
        assert.strictEqual(ready.file.fileIndex, 2);
        assert.ok(progress.indexOf('opening') >= 0);
        assert.ok(player.sessions.has(ready.session), 'Core handed the session to the player over player-ctl');
        assert.ok(JSON.stringify(ready).indexOf('fake-torrserver') < 0, 'the UI never sees the stream URL');
        await rejectsWith(c.call('playback.files', { sourceId: 'fkdoesnotexist000' }), 'expired');
    });
    it('playback.prepare resumes from stored progress unless startMs is given', async () => {
        const res = [];
        await c.findSources({ tmdbType: 'movie', tmdbId: 900012 }, { onPartial: e => e.results.forEach(r => res.push(r)) }).done;
        const ok = playable(res);
        const item = { tmdbType: 'movie', tmdbId: 900012 };
        await c.call('library.progress.save', { item: item, posMs: 120000, durationMs: 6000000 });
        assert.strictEqual((await c.call('playback.prepare', { sourceId: ok.sourceId, item: item })).startMs, 120000);
        assert.strictEqual((await c.call('playback.prepare', { sourceId: ok.sourceId, item: item, startMs: 0 })).startMs, 0);
    });
    it('net.state arrives after hello and on change', async () => {
        const c2 = await connectCore({ path: path.join(dir, 'c.sock'), strict: true });
        const ev = await new Promise(res => { c2.once('net.state', res); setTimeout(() => core.setNet('offline', 'offline'), 50); });
        assert.ok(ev.state === 'ok' || ev.state === 'offline');
        c2.close();
    });
    it('an oversize line closes the connection (too_long)', async () => {
        const r = await raw(path.join(dir, 'c.sock'), [JSON.stringify({ cmd: 'hello', proto: 1 }) + '\n', 'x'.repeat(70000) + '\n'], ms => ms.some(m => m.ev === 'error'));
        assert.ok(r.msgs.some(m => m.ev === 'error' && m.code === 'too_long'));
    });
});

describe('fake core: playback without a player', () => {
    it('playback.prepare -> player_down when player-ctl is not reachable', async () => {
        const dir = tmp.mkdtemp('cd-fc-');
        const core = createFakeCore({ socketPath: path.join(dir, 'c.sock'), imgDir: path.join(dir, 'img'), playerCtlPath: path.join(dir, 'missing.sock') });
        await core.start();
        const c = await connectCore({ path: path.join(dir, 'c.sock'), strict: true });
        const res = [];
        await c.findSources({ tmdbType: 'movie', tmdbId: 900001 }, { onPartial: e => e.results.forEach(r => res.push(r)) }).done;
        await rejectsWith(c.call('playback.prepare', { sourceId: playable(res).sourceId, item: { tmdbType: 'movie', tmdbId: 900001 } }), 'player_down');
        c.close(); await core.stop(); tmp.rmrf(dir);
    });
    it('empty profile, build without a built-in key: TMDB-backed methods -> not_configured tmdb; sources -> not_configured; diag says none', async () => {
        const dir = tmp.mkdtemp('cd-fc-');
        const core = createFakeCore({ socketPath: path.join(dir, 'c.sock'), imgDir: path.join(dir, 'img'), profile: 'empty', builtinTmdbKey: false });
        await core.start();
        const c = await connectCore({ path: path.join(dir, 'c.sock') });
        const e = await rejectsWith(c.call('catalog.row', { rowId: 'popular_movie' }), 'not_configured');
        assert.strictEqual(e.detail, 'tmdb');
        await rejectsWith(c.call('sources.find', { tmdbType: 'movie', tmdbId: 900001 }), 'not_configured');
        assert.strictEqual((await c.call('settings.test', { kind: 'tmdb' })).status, 'not_configured');
        assert.strictEqual((await c.call('diag.status', {})).settings.tmdbKeySource, 'none');
        c.close(); await core.stop(); tmp.rmrf(dir);
    });
    it('empty profile of a release build (built-in key, ADR-0026): TMDB works with no key in the settings', async () => {
        const dir = tmp.mkdtemp('cd-fc-');
        const core = createFakeCore({ socketPath: path.join(dir, 'c.sock'), imgDir: path.join(dir, 'img'), profile: 'empty' });
        await core.start();
        const c = await connectCore({ path: path.join(dir, 'c.sock'), strict: true });
        assert.ok((await c.call('catalog.row', { rowId: 'popular_movie' })).items.length > 0);
        assert.deepStrictEqual((await c.call('settings.get', {})).values['tmdb.key'], { set: false });
        assert.strictEqual((await c.call('diag.status', {})).settings.tmdbKeySource, 'builtin');
        assert.strictEqual(parseArgs(['--no-builtin-key'], {}).builtinTmdbKey, false);
        c.close(); await core.stop(); tmp.rmrf(dir);
    });
    it('net faults (contract 1.1): dns / cached / clock, strict replies and events', async () => {
        const dir = tmp.mkdtemp('cd-fc-');
        const run = async (fault, check) => {
            const core = createFakeCore({ socketPath: path.join(dir, 'c.sock'), imgDir: path.join(dir, 'img'), netFault: fault });
            await core.start();
            const c = await connectCore({ path: path.join(dir, 'c.sock'), strict: true });
            const ev = await new Promise(r => { if (c.netState) r(c.netState); c.on('event', (n, m) => { if (n === 'net.state') r(m); }); setTimeout(() => r(null), 500); });
            try { await check(c, ev); } finally { c.close(); await core.stop(); }
        };
        await run('dns', async (c, ev) => {
            const e = await rejectsWith(c.call('catalog.row', { rowId: 'popular_movie' }), 'dns');
            assert.strictEqual(e.detail, 'tmdb');
            assert.deepStrictEqual(await c.call('settings.test', { kind: 'tmdb' }), { kind: 'tmdb', status: 'dns', cause: 'ENOTFOUND', detail: 'ENOTFOUND' });
            assert.strictEqual((await c.call('settings.test', { kind: 'parser', entryId: 'fake-jackett' })).status, 'dns');
            assert.strictEqual((await c.call('settings.test', { kind: 'torrserver', entryId: 'fake-ts' })).status, 'ok');
            const d = await c.call('diag.status');
            assert.strictEqual(d.net.reason, 'dns');
            assert.strictEqual(d.net.cached, false);
            assert.strictEqual(d.net.errors.tmdb.cause, 'ENOTFOUND');
            const n = await c.call('diag.net', {});
            assert.strictEqual(n.dns.ok, false);
            if (ev) { assert.strictEqual(ev.state, 'offline'); assert.strictEqual(ev.cached, false); }
        });
        await run('cached', async (c, ev) => {
            assert.ok((await c.call('catalog.row', { rowId: 'popular_movie' })).items.length > 0, 'answers come from the cache');
            assert.strictEqual((await c.call('diag.status')).net.cached, true);
            if (ev) assert.strictEqual(ev.cached, true);
        });
        await run('clock', async c => {
            const t = await c.call('settings.test', { kind: 'tmdb' });
            assert.strictEqual(t.status, 'tls');
            assert.strictEqual(t.clockSuspect, true);
            const n = await c.call('diag.net', {});
            assert.strictEqual(n.https.tls, true);
            assert.strictEqual(n.clockSuspect, true);
        });
        assert.strictEqual(parseArgs(['--net-fault', 'tls'], {}).netFault, 'tls');
        assert.strictEqual(parseArgs([], { CINEDRIVE_FAKE_NET: 'dns' }).netFault, 'dns');
        assert.throws(() => parseArgs(['--net-fault', 'nope'], {}), /net-fault/);
        tmp.rmrf(dir);
    });
    it('CLI options: short socket paths enforced, profiles checked', () => {
        assert.throws(() => parseArgs(['--sock', '/' + 'a'.repeat(120)], {}), /too long/);
        assert.throws(() => parseArgs(['--profile', 'full'], {}), /profile/);
        assert.strictEqual(parseArgs([], { CINEDRIVE_CORE_SOCK: '/tmp/x.sock' }).socketPath, '/tmp/x.sock');
        assert.strictEqual(api.PROTO, 1);
    });
});
