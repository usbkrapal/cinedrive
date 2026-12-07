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
    const v = Object.assign({ 'tmdb.key': KEY, 'tmdb.language': 'ru-RU', 'ui.language': 'ru' }, values || {});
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
        adapter = createNodeHttpAdapter({ map: { 'https://api.themoviedb.org': tmdb.origin } });
    });
    after(async () => { await tmdb.close(); tmp.rmrf(dir); });

    function make(settings) {
        const cache = createJsonCache({ dir: path.join(dir, 'cache'), clock: () => now });
        cache.open();
        const states = [];
        const net = createNetState({ clock: () => now, onChange: v => states.push(v.tmdb) });
        return { cache: cache, cat: createCatalog({ settings: settings || fakeSettings(), http: adapter, cache: cache, net: net }), states: states, net: net };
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

    it('ADR-0031: a tmdb.apiBase in the settings object is never read; answers an older version cached from it are never served', async () => {
        const st = fakeSettings({ 'tmdb.apiBase': 'https://tmdb-other.fixture.invalid/3' });
        const x = make(st);
        const tag = require('crypto').createHash('sha1').update('https://tmdb-other.fixture.invalid/3').digest('hex').slice(0, 8);
        x.cache.put(tag + '|ru-RU|row|["upcoming",1]', { page: 1, totalPages: 1, totalResults: 1, items: [{ tmdbType: 'movie', tmdbId: 1, title: 'FIXTURE old server' }] });
        const n = tmdb.requests.length;
        const r = await x.cat.row('upcoming', 1);
        assert.strictEqual(tmdb.requests.length, n + 1, 'asked at the official host');
        assert.ok(r.items.every(c => c.title !== 'FIXTURE old server'));
        assert.ok(adapter.seen.every(q => q.url.indexOf('https://api.themoviedb.org/3/') === 0));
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

    describe('discover for the section «Фильтр» (API 1.3)', () => {
        const DAY = Date.parse('2027-03-05T10:00:00Z');
        const at = t => { const x = make(); return createCatalog({ settings: fakeSettings(), http: adapter, net: x.net, clock: () => t }); };
        const query = async (a, t) => {
            const n = tmdb.requests.length;
            await at(t || DAY).discover(Object.assign({ page: 1, sortBy: 'popularity' }, a));
            assert.strictEqual(tmdb.requests.length, n + 1);
            const q = Object.assign({}, tmdb.requests[n].query);
            ['api_key', 'language', 'include_adult', 'page'].forEach(k => { delete q[k]; });
            return [tmdb.requests[n].path, q];
        };
        it('movie: TMDB parameters of every choice', async () => {
            assert.deepStrictEqual(await query({ tmdbType: 'movie', genreIds: [35, 27], genreMatch: 'all', yearFrom: 2010, yearTo: 2019, minRating: 7, minVotes: 200, originCountry: 'FR', originalLanguage: 'fr', sortBy: 'rating', releasedOnly: true }),
                ['/3/discover/movie', { with_genres: '35,27', 'primary_release_date.gte': '2010-01-01', 'primary_release_date.lte': '2019-12-31', 'vote_average.gte': '7', 'vote_count.gte': '200',
                    with_origin_country: 'FR', with_original_language: 'fr', sort_by: 'vote_average.desc' }]);
        });
        it('tv: its own date names; any of the genres is a pipe; this year ends today', async () => {
            assert.deepStrictEqual(await query({ tmdbType: 'tv', genreIds: [18, 80], genreMatch: 'any', yearFrom: 2027, yearTo: 2027, sortBy: 'release', releasedOnly: true }),
                ['/3/discover/tv', { with_genres: '18|80', 'first_air_date.gte': '2027-01-01', 'first_air_date.lte': '2027-03-05', sort_by: 'first_air_date.desc' }]);
        });
        it('released only without years: up to today; a clock behind the build counts as the build date; off: no date', async () => {
            assert.strictEqual((await query({ tmdbType: 'movie', releasedOnly: true }))[1]['primary_release_date.lte'], '2027-03-05');
            assert.strictEqual((await query({ tmdbType: 'movie', releasedOnly: true }, 1000))[1]['primary_release_date.lte'], require('../../core/clock_floor').BUILD_FLOOR.slice(0, 10));
            assert.deepStrictEqual(await query({ tmdbType: 'movie' }), ['/3/discover/movie', { sort_by: 'popularity.desc' }]);
        });
        it('arguments that contradict each other are refused without a request', async () => {
            const n = tmdb.requests.length;
            for (const a of [{ yearFrom: 2001, yearTo: 2000 }, { year: 2000, yearFrom: 2000 }, { year: 2000, yearTo: 2000 }]) {
                const e = await at(DAY).discover(Object.assign({ tmdbType: 'movie', page: 1, sortBy: 'votes' }, a)).then(() => null, err => err);
                assert.ok(e && e.ipcCode === 'bad_args', JSON.stringify(a));
            }
            assert.strictEqual(tmdb.requests.length, n);
        });
        it('cached per filter; the next day offline the saved answer is served', async () => {
            let t = DAY;
            const cache = createJsonCache({ dir: path.join(dir, 'filter'), clock: () => t });
            cache.open();
            const cat = createCatalog({ settings: fakeSettings(), http: adapter, cache: cache, clock: () => t });
            const a = { tmdbType: 'movie', page: 1, sortBy: 'popularity', releasedOnly: true, genreIds: [1, 2], genreMatch: 'all' };
            const n = tmdb.requests.length;
            const first = await cat.discover(a);
            await cat.discover(a);
            assert.strictEqual(tmdb.requests.length, n + 1, 'the same filter: from the cache');
            await cat.discover(Object.assign({}, a, { genreMatch: 'any' }));
            await cat.discover(Object.assign({}, a, { originCountry: 'GE' }));
            await cat.discover(Object.assign({}, a, { releasedOnly: false }));
            assert.strictEqual(tmdb.requests.length, n + 4, 'another filter: asked again');
            t += 24 * 3600 * 1000;
            tmdb.override({ match: /discover/, status: 503, body: '{}', times: 1 });
            assert.deepStrictEqual(await cat.discover(a), first);
            tmdb.clearOverrides();
        });
    });

    it('attribution text (TMDB terms wording)', () => {
        assert.ok(/not endorsed, certified, or otherwise approved by TMDB/.test(TMDB_ATTRIBUTION.en));
        assert.ok(/TMDB/.test(attribution('ru')));
    });
});
