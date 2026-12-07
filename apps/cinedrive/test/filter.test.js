// SPDX-License-Identifier: MIT
'use strict';
// The section «Фильтр»: the model (catalog.discover arguments for movies and TV, years, presets, saved form) and the
// screen on the FAKE Core (lists, focus, Back, touch, saving, empty result, errors, the motion rule of ADR-0020, texts).
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const F = require('../filter_model');
const kit = require('../screen_kit');
const SM = require('../settings_model');
const strings = require('../cd_strings');
const api = require('../../../packages/core_api/schemas');
const { checkValue } = require('../../../packages/ipc/ipc_schema');
const { startHarness, checkSnapshot, assertInsideSafe } = require('./harness');

const YEAR = 2026;
const GENRES = [{ id: 16, name: 'мультфильм' }, { id: 35, name: 'комедия' }, { id: 10751, name: 'семейный' }];
const args = (patch, genres) => F.discoverArgs(F.make(patch), 1, genres || GENRES, YEAR);

describe('filter_model: catalog.discover arguments', () => {
    it('the six types: movies and TV, animation, anime', () => {
        const base = { page: 1, sortBy: 'popularity', releasedOnly: true }, want = (type, more) => assert.deepStrictEqual(args({ type: type }), Object.assign({}, base, more), type);
        want('movies', { tmdbType: 'movie' });
        want('series', { tmdbType: 'tv' });
        want('cartoons', { tmdbType: 'movie', genreIds: [16] });
        want('cartoonSeries', { tmdbType: 'tv', genreIds: [16] });
        want('animeMovies', { tmdbType: 'movie', genreIds: [16], originalLanguage: 'ja' });
        want('animeSeries', { tmdbType: 'tv', genreIds: [16], originalLanguage: 'ja' });          // the old section «Аниме»
    });
    it('every choice together, valid for the contract', () => {
        const a = args({ type: 'series', genreIds: [18, 80], genreMatch: 'any', period: 'range', yearFrom: 2010, yearTo: 2019, minRating: 7, country: 'KR', language: 'ko', sortBy: 'votes' });
        assert.deepStrictEqual(a, { tmdbType: 'tv', page: 1, sortBy: 'votes', releasedOnly: true, genreIds: [18, 80], genreMatch: 'any', yearFrom: 2010, yearTo: 2019, minRating: 7, minVotes: 20, originCountry: 'KR', originalLanguage: 'ko' });
        assert.deepStrictEqual(api.validateArgs('catalog.discover', a).value, a);
        assert.strictEqual(api.discoverProblem(a), '');
    });
    it('animation types never mix "any" with the animation genre', () => {
        const a = args({ type: 'cartoons', genreIds: [35, 10751], genreMatch: 'any' });
        assert.deepStrictEqual(a.genreIds, [16, 35, 10751]);
        assert.strictEqual(a.genreMatch, undefined);
        const full = args({ type: 'cartoons', genreIds: [1, 2, 3, 4, 5, 6, 7] });
        assert.ok(api.validateArgs('catalog.discover', full).ok, 'the most genres still fit');
    });
    it('votes: asked for by rating, less for one country or language, a few for the newest, none by popularity', () => {
        assert.strictEqual(args({ minRating: 5 }).minVotes, 200);
        assert.strictEqual(args({ type: 'series', sortBy: 'rating' }).minVotes, 100);
        assert.strictEqual(args({ sortBy: 'rating', country: 'GE' }).minVotes, 50);
        assert.strictEqual(args({ type: 'series', minRating: 8, language: 'ka' }).minVotes, 20);
        assert.strictEqual(args({ sortBy: 'release' }).minVotes, 10);
        assert.strictEqual(args({ sortBy: 'votes' }).minVotes, undefined);
    });
    it('years: this and last follow the calendar; a clock behind the release does not', () => {
        assert.deepStrictEqual(F.years(F.make({ period: 'this' }), 2027), { from: 2027, to: 2027 });
        assert.deepStrictEqual(F.years(F.make({ period: 'last' }), 2027), { from: 2026, to: 2026 });
        assert.strictEqual(F.currentYear(0), 2026);
        assert.strictEqual(F.currentYear(Date.parse('2031-05-01T00:00:00Z')), 2031);
        const c = F.yearChoices(YEAR).map(x => x.from + '-' + x.to);
        assert.deepStrictEqual(c, ['2026-2026', '2025-2025', '2024-2024', '2023-2023', '2022-2022', '2021-2021', '2020-2020', '2020-2029', '2010-2019', '2000-2009', '1990-1999', '1980-1989', '1900-1979']);
    });
    it('own range: starts at the last ten years, the ends push each other and stay in bounds', () => {
        const step = (patch, side, d) => F.stepYears(F.make(patch), side, d, YEAR);
        assert.deepStrictEqual(step({}, 'from', -1), { period: 'range', yearFrom: 2015, yearTo: 2026 });
        assert.deepStrictEqual(step({ period: 'range', yearFrom: 2000, yearTo: 2005 }, 'from', 10), { period: 'range', yearFrom: 2010, yearTo: 2010 });
        assert.deepStrictEqual(step({ period: 'range', yearFrom: 2000, yearTo: 2005 }, 'to', -10), { period: 'range', yearFrom: 1995, yearTo: 1995 });
        assert.deepStrictEqual(step({ period: 'range', yearFrom: 1905, yearTo: 1950 }, 'from', -10), { period: 'range', yearFrom: 1900, yearTo: 1950 });
        assert.strictEqual(step({ period: 'last' }, 'from', 1).period, 'this');
    });
    it('presets and their genres (by name, else TMDB\'s id)', () => {
        assert.deepStrictEqual(F.discoverArgs(F.preset('new'), 1, GENRES, YEAR), { tmdbType: 'movie', page: 1, sortBy: 'popularity', releasedOnly: true, yearFrom: 2026, yearTo: 2026 });
        assert.deepStrictEqual(F.discoverArgs(F.preset('top'), 1, GENRES, YEAR), { tmdbType: 'movie', page: 1, sortBy: 'votes', releasedOnly: true, minRating: 8, minVotes: 200 });
        assert.deepStrictEqual(F.preset('family', [{ id: 9, name: 'Семейный' }]).genreIds, [9]);
        assert.deepStrictEqual(F.preset('family', []).genreIds, [10751]);
        assert.strictEqual(F.preset('anime').type, 'animeSeries');
    });
    it('the saved form: every filter fits the setting; a foreign or damaged one falls back per choice', () => {
        const spec = api.settings.SET_SPEC.fields['catalog.filter'], f = F.make({ type: 'series', genreIds: [1, 2], period: 'range', yearFrom: 1990, yearTo: 1999, minRating: 8, country: 'SU', language: 'ru' });
        F.PRESETS.map(p => F.preset(p.id)).concat(f, F.make()).forEach(x => {
            const r = checkValue(spec, JSON.parse(JSON.stringify(x)));
            assert.ok(r.ok, r.field + ' ' + r.reason);
            assert.ok(F.same(F.fromSaved(r.value), x));
        });
        F.COUNTRIES.forEach(c => assert.ok(checkValue(spec, F.make({ country: c })).ok, c));
        F.LANGUAGES.forEach(l => assert.ok(checkValue(spec, F.make({ language: l })).ok, l));
        [{ type: 'x' }, { minRating: 9 }, { country: 'usa' }, { genreIds: [0] }, { genreIds: [1, 2, 3, 4, 5, 6, 7, 8] }, { sortBy: '' }, { yearFrom: 5 }].forEach(p => assert.ok(!checkValue(spec, F.make(p)).ok, JSON.stringify(p)));
        assert.deepStrictEqual(F.fromSaved(null), F.make());
        assert.deepStrictEqual(F.fromSaved({ type: 'evil', genreIds: ['x', 5], period: 'range', yearFrom: 2005, yearTo: 2000, minRating: 3, country: 'XX', sortBy: 'votes' }), F.make({ genreIds: [5], sortBy: 'votes' }));
        assert.strictEqual(F.fromSaved({ type: 'animeSeries', language: 'ru' }).language, undefined);
    });
    it('what to loosen: only what narrows, the animation types without "any"', () => {
        assert.deepStrictEqual(F.loosen(F.make()), []);
        assert.deepStrictEqual(F.loosen(F.make({ genreIds: [1, 2], country: 'GE', minRating: 8, period: 'this' })).map(x => x.id), ['match', 'country', 'rating', 'years', 'genres']);
        assert.deepStrictEqual(F.loosen(F.make({ type: 'cartoons', genreIds: [1, 2] })).map(x => x.id), ['genres']);
    });
});

describe('screen «Фильтр» (FAKE Core)', () => {
    const focus = h => h.host.focus.currentKey;
    const settle = async h => { await h.settle(12); };
    const toastText = h => (h.host._toast ? h.host._toast.text : null);
    async function withFilter(fn, o) {
        const h = await startHarness(o);
        try {
            const calls = [], call = h.app.core.call.bind(h.app.core);
            h.app.core.call = function (name, a) { if (name === 'catalog.discover') calls.push(a); if (h.fail && name === 'catalog.discover') return Promise.reject(Object.assign(new Error('FAKE'), { code: h.fail })); return call.apply(null, arguments); };
            h.calls = calls;
            h.press('rail:filter'); await settle(h);
            assert.strictEqual(h.top().id, 'filter');
            await fn(h);
            assert.deepStrictEqual(h.k.errors, []);
        } finally { await h.stop(); }
    }
    function tap(h, x, y) { h.link.emit('touch', 1, x, y); h.link.emit('touch', 3, x, y); h.clk.advance(1); }

    it('opens in place of «Аниме» with posters, their number and the focus on the first one (snapshots, RU and EN)', () => withFilter(async h => {
        assert.deepStrictEqual(kit.RAIL, ['home', 'search', 'movies', 'series', 'cartoons', 'filter', 'library', 'settings']);
        assert.strictEqual(focus(h), 'flt:c0');
        assert.strictEqual(h.find('flt:count').props.text, 'Найдено: 80');
        let l = h.lines();
        assertInsideSafe(l, h.host.view.safe);
        checkSnapshot('filter.ops.txt', l);
        h.press('flt:cell:years'); await settle(h);
        l = h.lines();
        assertInsideSafe(l, h.host.view.safe);
        checkSnapshot('filter_years.ops.txt', l);
        h.host.focus.focusables().forEach(n => assert.ok(n.frame.h >= 88, n.key));
        const sv = h.find('flt:opts:years');
        assert.strictEqual(sv.state.max, 0, 'all years and the own range without scrolling');
        h.app.setLanguage('en'); h.clk.advance(1);
        assert.strictEqual(h.find('flt:panel:title').props.text, 'Years');
        assert.strictEqual(h.find('flt:o:1900-1979:label').props.text, 'Before 1980');
        assert.strictEqual(h.find('flt:panel:count').props.text, 'Found: 80');
    }));

    it('anime in two steps: the preset gives exactly the old section (TV, animation, Japanese, popular)', () => withFilter(async h => {
        h.top().setFilter(F.make({ minRating: 8, country: 'FR', sortBy: 'votes' })); await settle(h);
        h.press('flt:preset:anime'); await settle(h);
        assert.deepStrictEqual(h.calls.pop(), { tmdbType: 'tv', page: 1, sortBy: 'popularity', releasedOnly: true, genreIds: [6], originalLanguage: 'ja' });
        assert.ok(h.top().model.items.length > 0);
        assert.strictEqual(h.find('flt:preset:anime').props.variant, 'primary');
        assert.strictEqual(h.find('flt:cell:language').props.disabled, true, 'the language is part of the type');
    }));

    it('a one-of list: focus on the current value, the choice closes it, results follow, focus back on the cell', () => withFilter(async h => {
        h.press('flt:cell:rating');
        assert.strictEqual(focus(h), 'flt:o:any');
        h.host.input({ rotate: 4 }); h.host.input({ press: 'short' });
        assert.strictEqual(h.find('flt:panel'), null);
        assert.strictEqual(focus(h), 'flt:cell:rating');
        assert.strictEqual(h.find('flt:count').props.text, h.app.t('filter.searching'));
        await settle(h);
        assert.ok(h.top().model.items.every(c => c.rating >= 8));
        assert.strictEqual(h.find('flt:cell:rating:value').props.text, 'от 8');
        assert.strictEqual(focus(h), 'flt:cell:rating', 'new results do not take the focus');
    }));

    it('genres stay open; quick choices make one request; all / any; a limit; the other kind drops unknown genres', () => withFilter(async h => {
        h.press('flt:cell:genres');
        const n = h.calls.length;
        h.press('flt:o:1'); h.press('flt:o:2'); h.press('flt:o:match:any');
        assert.strictEqual(focus(h), 'flt:o:match:any');
        await settle(h);
        assert.strictEqual(h.calls.length, n + 1);
        assert.deepStrictEqual([h.calls[n].genreIds, h.calls[n].genreMatch], [[1, 2], 'any']);
        assert.strictEqual(h.find('flt:cell:genres:value').props.text, 'Драма +1');
        h.press('flt:o:1'); assert.deepStrictEqual(h.top().model.f.genreIds, [2], 'a second press takes it away');
        [1, 3, 4, 5, 6, 7].forEach(g => h.press('flt:o:' + g));
        h.press('flt:o:8');
        assert.strictEqual(h.top().model.f.genreIds.length, F.MAX_GENRES);
        assert.strictEqual(toastText(h), h.app.t('filter.maxGenres', { n: F.MAX_GENRES }));
        h.press('flt:done');
        assert.strictEqual(focus(h), 'flt:cell:genres');
        h.top().model.genres.tv = [{ id: 2, name: 'Комедия' }];
        h.press('flt:cell:type'); h.press('flt:o:series'); await settle(h);
        assert.deepStrictEqual(h.top().model.f.genreIds, [2]);
    }));

    it('Back, a long press and a tilt to the left close the list first, then leave the section; a tap beside it closes too', () => withFilter(async h => {
        const closed = how => { assert.strictEqual(h.find('flt:panel'), null, how); assert.strictEqual(h.top().id, 'filter', how); assert.strictEqual(focus(h), 'flt:cell:country', how); };
        h.press('flt:cell:country'); h.host.back('hmi-button'); closed('back');
        h.press('flt:cell:country'); h.host.input({ press: 'long' }); closed('long press');
        h.press('flt:cell:country'); h.host.input({ tilt: 'left' }); closed('tilt');
        h.press('flt:cell:country'); h.clk.advance(1);
        const p = h.find('flt:panel').frame;
        tap(h, p.x + 10, p.y + 250);
        assert.ok(h.find('flt:panel'), 'a tap between the buttons does nothing');
        tap(h, p.x - 100, p.y + 300); closed('tap beside');
        h.press('flt:cell:country');
        const ge = h.find('flt:o:US').frame;
        tap(h, ge.x + 20, ge.y + 20); closed('tap on a value');
        assert.strictEqual(h.top().model.f.country, 'US');
        h.host.back('hmi-button');
        assert.strictEqual(h.top().id, 'home');
    }));

    it('new results start at the top and at their first card', () => withFilter(async h => {
        h.host.focus.focus('flt:c15'); h.clk.advance(1);
        assert.ok(h.find('flt:page').state.scroll > 0);
        h.press('flt:cell:sort'); h.press('flt:o:votes'); await settle(h);
        assert.strictEqual(h.find('flt:page').state.scroll, 0);
        h.host.input({ tilt: 'down' }); h.host.input({ tilt: 'down' });
        assert.ok(/^flt:c[0-7]$/.test(focus(h)), focus(h));
        h.press('flt:c3'); await settle(h);
        h.host.back('test'); await settle(h);
        assert.strictEqual(focus(h), 'flt:c3', 'back from Details: the same card');
    }));

    it('up to 50 posters without a press while scrolling, then «Показать ещё» adds 20', () => withFilter(async h => {
        for (let i = 0; i < 49; i++) { h.host.input({ rotate: 1 }); await h.settle(1); }
        assert.strictEqual(focus(h), 'flt:c49');
        assert.ok(!h.find('flt:c50') && h.find('flt:more'));
        assert.deepStrictEqual(h.calls.map(c => c.page), [1, 2, 3]);
        h.press('flt:more'); await settle(h);
        assert.strictEqual(h.top().model.items.length, 70);
        assert.strictEqual(focus(h), 'flt:c50', 'the first new card');
        assert.deepStrictEqual(h.calls.map(c => c.page), [1, 2, 3, 4]);
    }));

    it('a later page of older choices is dropped; while a search runs the old posters stay and no page is asked', () => withFilter(async h => {
        const real = h.app.core.call, held = [], asked = [];
        h.app.core.call = function (name, a) {
            if (name !== 'catalog.discover') return real.apply(null, arguments);
            asked.push([a.originCountry || '', a.page]);
            return new Promise(r => { held.push(() => r(real.call(null, name, a))); });
        };
        // h.settle() would wait for the held answers; the Core call behind an answer goes over a real socket
        const pump = async done => { for (let i = 0; i < 200 && (i < 15 || (done && !done())); i++) { await new Promise(r => setTimeout(r, 2)); h.clk.advance(40); } };
        const m = h.top().model;
        h.top().setFilter(F.make({ sortBy: 'votes' })); await pump(() => held.length);
        held.shift()(); await pump(() => !m.searching);                     // page 1 of «votes»
        h.host.focus.focus('flt:c19'); h.host.invalidate(); await pump(() => held.length);
        assert.deepStrictEqual(asked, [['', 1], ['', 2]]);
        assert.strictEqual(m.items.length, 20);
        h.top().setFilter(F.make({ country: 'GB' }));
        held.shift()(); await pump(() => held.length);                      // page 2 of «votes» comes too late
        assert.strictEqual(m.items.length, 20, 'dropped');
        for (let i = 0; i < 5; i++) { h.host.scene.dirty = true; h.host.invalidate(); await pump(); }
        assert.deepStrictEqual(asked, [['', 1], ['', 2], ['GB', 1]], 'only the search itself');
        assert.ok(h.find('flt:c0') && !h.find('flt:more'));
        h.app.core.call = real;
        held.shift()(); await settle(h);
        assert.ok(!m.searching && m.status === 'ok');
        assert.strictEqual(h.find('flt:count').props.text, 'Найдено: ' + m.total);
    }));

    it('the choices are saved in Core and come back, also right after leaving; «Сбросить»', () => withFilter(async h => {
        h.press('flt:cell:country'); h.press('flt:o:GB');
        h.app.openSection('home');                                                  // before the delayed save
        h.press('rail:filter'); await settle(h);
        assert.strictEqual(h.top().model.f.country, 'GB');
        assert.strictEqual(h.fake.settings['catalog.filter'].country, 'GB');
        h.press('flt:cell:years'); h.press('flt:o:from-1'); h.press('flt:o:to-1'); h.press('flt:done');
        h.clk.advance(2000); await settle(h);
        assert.deepStrictEqual(h.fake.settings['catalog.filter'], { type: 'movies', genreIds: [], genreMatch: 'all', period: 'range', yearFrom: 2015, yearTo: 2025, minRating: 0, country: 'GB', sortBy: 'popularity' });
        h.press('flt:reset'); h.clk.advance(2000); await settle(h);
        assert.deepStrictEqual(h.fake.settings['catalog.filter'], F.make());
        assert.strictEqual(focus(h), 'flt:reset');
    }));

    it('opened before Core told the settings: the saved choices arrive later, unless something was chosen', async () => {
        const h = await startHarness();
        try {
            const saved = Object.assign({}, h.app.settings, { 'catalog.filter': F.make({ country: 'JP' }) });
            h.app.settings = null;
            h.app.openSection('filter'); await settle(h);
            h.app.settings = saved; h.app.emit('settings', saved, null); await settle(h);
            assert.strictEqual(h.top().model.f.country, 'JP');
            h.press('flt:reset');
            h.app.emit('settings', Object.assign(h.app.settings, { 'catalog.filter': F.make({ country: 'JP' }) }), null); await settle(h);
            assert.strictEqual(h.top().model.f.country, undefined);
        } finally { await h.stop(); }
    });

    it('nothing found: says so and offers what to loosen; the focus never falls to the rail', () => withFilter(async h => {
        h.top().setFilter(F.make({ country: 'GE', period: 'this' })); await settle(h);
        assert.strictEqual(h.find('flt:count').props.text, 'Найдено: 0');
        assert.strictEqual(h.find('flt:empty:title').props.text, 'Ничего не найдено');
        assert.ok(h.find('flt:loosen:country') && h.find('flt:loosen:years') && !h.find('flt:loosen:rating'));
        h.press('flt:loosen:country'); await settle(h);
        h.press('flt:loosen:years'); await settle(h);
        assert.ok(h.top().model.items.length > 0);
        assert.strictEqual(focus(h), 'flt:c0');
    }));

    it('TMDB error: the message and «Повторить» as on the other screens', () => withFilter(async h => {
        h.fail = 'dns';
        h.press('flt:preset:top'); await settle(h);
        assert.strictEqual(h.find('flt:msg:text').props.text, h.app.t('err.dns'));
        h.fail = null;
        h.press('flt:retry'); await settle(h);
        assert.strictEqual(h.find('flt:msg'), null);
        assert.ok(h.top().model.items.length > 0);
    }));

    it('an answer for older choices is dropped', () => withFilter(async h => {
        const real = h.app.core.call;
        let release = null;
        h.app.core.call = function (name, a) { return name === 'catalog.discover' && a.originCountry === 'FR' ? new Promise(r => { release = () => r({ page: 1, totalPages: 1, totalResults: 1, items: [{ tmdbType: 'movie', tmdbId: 1, title: 'OLD FIXTURE' }] }); }) : real.apply(null, arguments); };
        h.top().setFilter(F.make({ country: 'FR' }));
        h.clk.advance(400); for (let i = 0; i < 20 && !release; i++) await new Promise(r => setImmediate(r));
        h.top().setFilter(F.make({ country: 'GB' }));
        release(); await settle(h);
        assert.ok(h.top().model.items.length > 0 && !h.top().model.items.some(c => c.title === 'OLD FIXTURE'));
    }));

    it('every value of every list and cell fits without an ellipsis (RU and EN)', () => withFilter(async h => {
        const t = h.host.theme.type, w = (s, st) => h.host.text.measure(s, st);
        ['ru', 'en'].forEach(lang => {
            const tr = strings.translator(lang), room = id => h.find('flt:cell:' + id + ':value').props.width;
            const fits = (id, keys) => keys.forEach(k => {
                assert.notStrictEqual(tr(k), k, 'no text ' + k);
                assert.ok(lang === 'ru' || strings.EN[k], 'no English ' + k);
                assert.ok(w(tr(k), t.secondaryStrong) <= room(id), lang + ' ' + k + ' in its cell: ' + w(tr(k), t.secondaryStrong) + ' > ' + room(id));
                assert.ok(w(tr(k), t.bodyStrong) <= 340, lang + ' ' + k + ' in its list');
            });
            fits('type', Object.keys(F.TYPES).map(k => 'filter.type.' + k));
            fits('country', F.COUNTRIES.map(k => 'filter.c.' + k).concat('filter.any.country'));
            fits('language', F.LANGUAGES.map(k => 'filter.l.' + k).concat('filter.any.language'));
            fits('sort', F.SORTS.map(k => 'filter.sort.' + k));
            ['type', 'genres', 'years', 'rating', 'country', 'language', 'sort'].forEach(id => assert.ok(w(tr('filter.' + id), t.secondary) <= room(id), lang + ' name of ' + id));
            assert.ok(w('1996–2026', t.secondaryStrong) <= room('years'));
        });
        Object.keys(strings.RU).filter(k => /^filter\./.test(k)).forEach(k => assert.ok(strings.EN[k], 'no English ' + k));
        Object.keys(strings.EN).filter(k => /^filter\./.test(k)).forEach(k => assert.ok(strings.RU[k], 'no Russian ' + k));
        h.app.setLanguage('en'); h.top().model.total = 1234567; h.host.refresh(h.top());
        assert.strictEqual(h.find('flt:count').props.text, 'Found: 1,234,567');
    }));
});

describe('«Фильтр» in motion follows Search (ADR-0020 rev 4)', () => {
    const toastText = h => (h.host._toast ? h.host._toast.text : null);
    it('not armed: does not open; left open its list closes and nothing searches; a listed card still opens', async () => {
        const h = await startHarness();
        try {
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.find('rail:filter:label').props.color, h.host.theme.colors.textDisabled);
            h.press('rail:filter');
            assert.strictEqual(h.top().id, 'home');
            assert.strictEqual(toastText(h), h.app.t('toast.moving'));
            h.gate.set(true); await h.settle();
            h.press('rail:filter'); await h.settle(12);
            h.press('flt:cell:genres');
            let n = 0;
            const call = h.app.core.call.bind(h.app.core), before = JSON.stringify(h.top().model.f);
            h.app.core.call = function (name) { if (name === 'catalog.discover' || name === 'settings.set') n++; return call.apply(null, arguments); };
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.find('flt:panel'), null, 'the list closed');
            assert.strictEqual(h.find('flt:count').props.text, h.app.t('toast.moving'));
            ['flt:cell:type', 'flt:cell:years', 'flt:preset:new', 'flt:preset:anime', 'flt:reset', 'flt:more'].forEach(k => {
                h.host._toast = null;
                h.press(k);
                assert.strictEqual(toastText(h), h.app.t('toast.moving'), k);
                assert.strictEqual(h.find('flt:panel'), null, k);
            });
            h.app.emit('core', 'up');
            h.clk.advance(3000); await h.settle(12);
            assert.strictEqual(JSON.stringify(h.top().model.f), before);
            assert.strictEqual(n, 0, 'no search, nothing saved');
            h.press('flt:c0'); await h.settle();
            assert.ok(/^details/.test(h.top().id), h.top().id);
        } finally { await h.stop(); }
    });
    it('no further page while driving is restricted; after the stop paging goes on', async () => {
        const h = await startHarness();
        try {
            h.press('rail:filter'); await h.settle(12);
            h.top().setFilter(F.make({ sortBy: 'votes' }));
            const pages = [], call = h.app.core.call.bind(h.app.core);
            let stop = true;
            h.app.core.call = function (name, a) {
                if (name === 'catalog.discover') { pages.push(a.page); if (a.page === 1 && stop) { stop = false; return call.apply(null, arguments).then(r => { h.gate.set(false); return r; }); } }
                return call.apply(null, arguments);
            };
            await h.settle(12);
            h.host.focus.focus('flt:c19'); h.host.invalidate(); await h.settle(12);
            assert.ok(h.app.drive.restricted());
            assert.deepStrictEqual(pages, [1]);
            h.gate.set(true); await h.settle(12);
            h.host.invalidate(); await h.settle(12);
            assert.ok(pages.indexOf(2) > 0, JSON.stringify(pages));
        } finally { await h.stop(); }
    });
    it('a choice made just before the start is searched for after the stop', async () => {
        const h = await startHarness();
        try {
            h.press('rail:filter'); await h.settle(12);
            h.press('flt:preset:anime');
            h.gate.set(false); h.clk.advance(1000); await h.settle(12);
            assert.strictEqual(h.top().model.total, 80, 'still the old results');
            h.gate.set(true); await h.settle(12);
            assert.strictEqual(h.top().model.total, 2);
        } finally { await h.stop(); }
    });
    it('mode 3 armed: opens and works for passengers; switched off it locks at once', async () => {
        const h = await startHarness();
        try {
            assert.ok(await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' }));
            await h.settle();
            h.gate.set(false); await h.settle();
            h.press('rail:filter'); await h.settle(12);
            assert.strictEqual(h.top().id, 'filter');
            h.press('flt:preset:top'); await h.settle(12);
            assert.ok(h.top().model.items.every(c => c.rating >= 8));
            h.press('flt:cell:country');
            assert.ok(h.find('flt:panel'));
            h.app.driveOff({ 'playback.drivingMode': 'pause' }); await h.settle();
            assert.strictEqual(h.find('flt:panel'), null);
        } finally { await h.stop(); }
    });
});
