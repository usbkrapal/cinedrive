// SPDX-License-Identifier: MIT
'use strict';
// packages/catalog: TMDB JSON -> contract mapping (untrusted input), the 7-day disk cache, offline
// fallback to cached answers, independent rows, rate-limit handling, attribution text.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const M = require('../catalog_map');
const { createJsonCache, MAX_AGE_MS } = require('../tmdb_cache');
const { createCatalog } = require('../catalog_service');
const { attribution, TMDB_ATTRIBUTION } = require('../tmdb_attribution');
const { createNetState } = require('../../core/net_state');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');
const api = require('../../core_api/schemas');
const T = require('../../core_api/core_api_types');
const { checkValue } = require('../../ipc/ipc_schema');

const KEY = 'FIXTURE0fake0tmdb0key0catalog';

function fakeSettings(values) {
    const v = Object.assign({ 'tmdb.key': KEY, 'tmdb.apiBase': 'https://tmdb.fixture.invalid/3', 'tmdb.imageBase': '', 'tmdb.language': 'ru-RU', 'ui.language': 'ru' }, values || {});
    return { value: k => v[k], tmdbKey: () => v['tmdb.key'], set: (k, x) => { v[k] = x; } };
}

describe('catalog/catalog_map (untrusted TMDB JSON)', () => {
    it('cards: control characters stripped, lengths cut, bad paths/years/ratings dropped', () => {
        const c = M.card({ id: 5, title: 'Fix\u0000ture\u0007 Title', original_title: 'Fixture Title', release_date: '1700-01-01', poster_path: 'http://evil.invalid/x.jpg',
            backdrop_path: '/ok_path.jpg', vote_average: 11, genre_ids: [1, -2, 'x', 3], overview: 'a'.repeat(400) }, 'movie');
        assert.strictEqual(c.title, 'Fix ture Title');
        assert.ok(!('year' in c) && !('posterPath' in c) && !('rating' in c));
        assert.strictEqual(c.backdropPath, '/ok_path.jpg');
        assert.deepStrictEqual(c.genreIds, [1, 3]);
        assert.strictEqual(c.overview.length, 300);
        assert.ok(checkValue(T.CARD, c).ok);
        assert.strictEqual(M.card({ id: 0, title: 'x' }, 'movie'), null);
        assert.strictEqual(M.card({ id: 1, title: '' }, 'movie'), null);
        assert.strictEqual(M.card({ id: 1, name: 'P', known_for_department: 'Acting', media_type: 'person' }).knownFor, 'Acting');
        assert.strictEqual(M.card({ id: 1, name: 'S', original_name: 'S', first_air_date: '2001-01-01' }).tmdbType, 'tv', 'mixed list without media_type');
    });
    it('details fit one line: recommendations, crew, cast, then the overview are trimmed by bytes', () => {
        const big = { id: 1, title: 'T', overview: 'о'.repeat(2000), genres: [], credits: { cast: [], crew: [] }, recommendations: { results: [] } };
        for (let i = 1; i <= 20; i++) {
            big.credits.cast.push({ id: i, name: 'Ф'.repeat(256), character: 'Х'.repeat(256), profile_path: '/p' + i + '.jpg' });
            big.credits.crew.push({ id: i, name: 'Ц'.repeat(256), job: 'Director' });
            big.recommendations.results.push({ id: i, title: 'Ш'.repeat(512), original_title: 'Щ'.repeat(512), overview: 'Ы'.repeat(300), poster_path: '/r' + i + '.jpg' });
        }
        const d = M.details(big, 'movie');
        d.bookmarked = false;
        assert.ok(!api.fitsLine({ ev: 'reply', id: 1, ok: true, data: d }), 'test data is too big before trimming');
        M.fitDetails(d, api.LIMITS.replyBudgetBytes);
        assert.ok(api.fitsLine({ ev: 'reply', id: 4294967295, ok: true, data: d }));
        assert.ok(api.validateReply('catalog.details', d).ok);
        assert.ok(d.recommendations.length < 20);
    });
});

describe('catalog/tmdb_cache', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cd-jc-'); });
    after(() => tmp.rmrf(dir));
    it('fresh/stale by TTL, nothing older than 7 days, LRU byte budget, clear; no key in file names', () => {
        let now = 1000000;
        const c = createJsonCache({ dir: path.join(dir, 'c'), clock: () => now, maxBytes: 600 });
        c.open();
        c.put('ru-RU|row|["popular_movie",1]', { a: 1 });
        assert.ok(c.get('ru-RU|row|["popular_movie",1]').fresh(1000));
        now += 5000;
        assert.ok(!c.get('ru-RU|row|["popular_movie",1]').fresh(1000), 'stale but still there');
        now += MAX_AGE_MS;
        assert.strictEqual(c.get('ru-RU|row|["popular_movie",1]'), null, 'older than 7 days: gone');
        for (let i = 0; i < 10; i++) c.put('k' + i, { pad: 'x'.repeat(100) });
        assert.ok(c.bytes() <= 600);
        assert.strictEqual(c.get('k0'), null);
        assert.ok(c.get('k9'));
        assert.ok(fs.readdirSync(path.join(dir, 'c')).every(n => /^[0-9a-f]{40}\.json$/.test(n)));
        const reopened = createJsonCache({ dir: path.join(dir, 'c'), clock: () => now });
        reopened.open();
        assert.ok(reopened.get('k9'));
        assert.ok(reopened.clear() > 0);
        assert.strictEqual(reopened.bytes(), 0);
    });
});

describe('catalog/catalog_service against the TMDB mock', () => {
    let dir, tmdb, adapter, now = 5000000;
    before(async () => {
        dir = tmp.mkdtemp('cd-cat-');
        tmdb = await startMock('tmdb', { apiKey: KEY });
        adapter = createNodeHttpAdapter({ map: { 'https://tmdb.fixture.invalid': tmdb.origin } });
    });
    after(async () => { await tmdb.close(); tmp.rmrf(dir); });

    function make(settings) {
        const cache = createJsonCache({ dir: path.join(dir, 'cache'), clock: () => now });
        cache.open();
        const states = [];
        const net = createNetState({ clock: () => now, onChange: v => states.push(v.tmdb) });
        return { cat: createCatalog({ settings: settings || fakeSettings(), http: adapter, cache: cache, net: net }), states: states, net: net };
    }

    it('home: descriptors only (no request); rows load independently: one failing row does not stop the others', async () => {
        const x = make();
        const n = tmdb.requests.length;
        const home = x.cat.home({ hasContinue: false, hasBookmarks: true, hasHistory: false });
        assert.strictEqual(tmdb.requests.length, n, 'home sends nothing');
        assert.ok(home.rows.some(r => r.rowId === 'bookmarks'));
        assert.ok(api.validateReply('catalog.home', home, { strict: true }).ok);
        tmdb.override({ match: /\/tv\/popular$/, status: 500, body: '{}', times: 10 });
        const results = await Promise.all(['popular_movie', 'popular_tv', 'top_rated_tv'].map(id => x.cat.row(id, 1).then(p => p.items.length, e => e.ipcCode)));
        assert.ok(results[0] > 0 && results[2] > 0);
        assert.strictEqual(results[1], 'upstream');
        tmdb.clearOverrides();
        assert.strictEqual(x.cat.home({}).rows.filter(r => r.source === 'tmdb').length > 0, true);
        assert.strictEqual(make(fakeSettings({ 'tmdb.key': '' })).cat.home({}).rows.length, 0, 'no key: no TMDB rows');
    });

    it('switching tmdb.apiBase never serves answers cached from the previous server', async () => {
        const st = fakeSettings();
        const x = make(st);
        const first = await x.cat.row('popular_movie', 1);
        assert.ok(first.items.length > 0);
        st.set('tmdb.apiBase', 'https://tmdb-other.fixture.invalid/3');           // not mapped: unreachable
        const e = await x.cat.row('popular_movie', 1).then(() => null, err => err);
        assert.ok(e && e.ipcCode, 'no cached answer from the old base');
        st.set('tmdb.apiBase', 'https://tmdb.fixture.invalid/3');
        const n = tmdb.requests.length;
        assert.deepStrictEqual(await x.cat.row('popular_movie', 1), first);
        assert.strictEqual(tmdb.requests.length, n, 'back on the first base: its cache entry is still used');
    });

    it('offline: a stale cached answer is served and net.state says offline; fresh again when back', async () => {
        const x = make();
        const first = await x.cat.row('top_rated_movie', 1);
        now += 7 * 3600 * 1000;                                   // past the 6 h list TTL
        tmdb.override({ match: /top_rated$/, status: 503, body: '{}', times: 1 });
        const again = await x.cat.row('top_rated_movie', 1);
        assert.deepStrictEqual(again, first);
        assert.strictEqual(x.net.view().tmdb, 'degraded');
        const back = await x.cat.row('top_rated_movie', 1);
        assert.deepStrictEqual(back, first);
        assert.strictEqual(x.net.view().tmdb, 'ok');
    });

    it('429 with Retry-After is retried by the client limiter; wrong key -> auth', async function () {
        this.timeout(10000);
        const x = make();
        tmdb.override({ match: /\/movie\/upcoming$/, status: 429, body: '{}', headers: { 'Retry-After': '0' }, times: 1 });
        const p = await x.cat.row('upcoming', 2);
        assert.ok(p.items.length > 0);
        const bad = make(fakeSettings({ 'tmdb.key': 'FIXTURE0wrong0key' }));
        const e = await bad.cat.row('upcoming', 3).then(() => null, err => err);
        assert.strictEqual(e.ipcCode, 'auth');
        assert.strictEqual(e.ipcDetail, 'tmdb');
    });

    it('language: requests carry tmdb.language; empty overview falls back to en-US; key never in cache files', async () => {
        const x = make(fakeSettings({ 'tmdb.language': 'ru-RU' }));
        tmdb.override({ match: /\/movie\/900001$/, status: 200, body: { id: 900001, title: 'Фикстура', overview: '', genres: [] }, times: 1 });
        const d = await x.cat.details('movie', 900001);
        assert.strictEqual(d.title, 'Фикстура');
        assert.ok(d.overview.length > 0, 'en-US overview used');
        const langs = tmdb.requests.filter(r => r.path === '/3/movie/900001').map(r => r.query.language);
        assert.ok(langs.indexOf('ru-RU') >= 0 && langs.indexOf('en-US') >= 0);
        const files = fs.readdirSync(path.join(dir, 'cache')).map(n => fs.readFileSync(path.join(dir, 'cache', n), 'utf8')).join('\n');
        assert.ok(files.indexOf(KEY) < 0, 'the key is not in the cache');
    });

    it('attribution text (TMDB terms wording)', () => {
        assert.ok(/not endorsed, certified, or otherwise approved by TMDB/.test(TMDB_ATTRIBUTION.en));
        assert.ok(/TMDB/.test(attribution('ru')));
    });
});
