// SPDX-License-Identifier: MIT
'use strict';
// More screen tests on the FAKE Core (synthetic FIXTURE catalogue) and the FAKE player: the step-by-step
// wizard with secrets, Home rows failing on their own and the offline cache, search history, the sources
// sort modes, the library tabs and bookmarks, the player OSD and podcast view, the diagnostics screen
// (snapshot) and the picture budget after visiting every screen. Desk only, nothing about the car.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness, checkSnapshot, assertInsideSafe } = require('./harness');

const wait = ms => new Promise(r => setTimeout(r, ms));

/** Types a string on the open keyboard screen and presses «Готово». */
function typeOnKeyboard(h, text) {
    const kb = h.top();
    assert.strictEqual(kb.id, 'keyboard');
    text.split('').forEach(c => kb.osk.press('c:' + c));
    kb.press({ id: 'done', kind: 'done' });
}

/** Makes Core calls matching `test(name, args)` fail with the given code until `restore()`. */
function failCalls(h, test, code) {
    const call = h.app.core.call.bind(h.app.core);
    h.app.core.call = function (name, args, o) {
        if (test(name, args || {})) { const e = new Error('FAKE ' + code); e.code = code; return Promise.reject(e); }
        return call(name, args, o);
    };
    return { restore() { h.app.core.call = call; } };
}

describe('wizard step by step', () => {
    it('language, Jackett with key, TorrServer with login and password, prefs: secrets go to Core and come back as {set}', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({ profile: 'empty' });
        try {
            assert.strictEqual(h.top().id, 'wizard');
            h.press('wz:lang:ru'); await h.settle();
            const lines = h.lines();
            assertInsideSafe(lines, h.host.view.safe);
            checkSnapshot('wizard_how.ops.txt', lines);
            h.press('wz:full'); await h.settle();
            assert.strictEqual(h.top().model.step, 'parser', 'ADR-0026: no TMDB key step, the key is built in');
            assert.strictEqual(h.find('wz:tmdb:key'), null);
            h.press('wz:p:type'); await h.settle();          // jacred -> prowlarr
            h.press('wz:p:type'); await h.settle();          // -> jackett
            assert.strictEqual(h.top().model.pType, 'jackett');
            h.press('wz:p:url'); typeOnKeyboard(h, 'http://jackett.fake.invalid:9117'); await h.settle();
            h.press('wz:p:key'); typeOnKeyboard(h, 'FIXTUREjackettkey'); await h.settle();
            h.press('wz:next'); await h.settle();
            assert.strictEqual(h.top().model.step, 'ts');
            h.press('wz:ts:url'); typeOnKeyboard(h, 'http://ts.fake.invalid:8090'); await h.settle();
            h.press('wz:ts:user'); typeOnKeyboard(h, 'fake:user'); await h.settle();
            h.press('wz:next'); await h.settle();
            assert.strictEqual(h.top().model.step, 'ts', 'a login with a colon is refused (HTTP Basic)');
            h.top().model.tsUser = '';
            h.press('wz:ts:user'); typeOnKeyboard(h, 'fakeuser'); await h.settle();
            h.press('wz:ts:pass'); typeOnKeyboard(h, 'FIXTUREpass'); await h.settle();
            h.press('wz:next'); await h.settle();
            assert.strictEqual(h.top().model.step, 'prefs');
            h.press('wz:pr:next'); await h.settle();
            h.press('wz:next'); await h.settle();
            assert.strictEqual(h.top().model.step, 'finish');
            const s = h.fake.settings;
            assert.ok(!s['tmdb.key'], 'the wizard never stores a TMDB key');
            assert.strictEqual(s.parsers[0].type, 'jackett');
            assert.strictEqual(s.parsers[0].apiKey, 'FIXTUREjackettkey');
            assert.strictEqual(s.torrservers[0].user, 'fakeuser');
            assert.strictEqual(s.torrservers[0].password, 'FIXTUREpass');
            assert.strictEqual(s['player.autoNext'], false, 'the prefs toggle saved');
            // the UI's own copy has secrets only as flags
            assert.deepStrictEqual(h.app.settings['tmdb.key'], { set: false });
            assert.strictEqual(h.app.settings.parsers[0].apiKeySet, true);
            assert.strictEqual(h.app.settings.parsers[0].apiKey, undefined);
            assert.strictEqual(JSON.stringify(h.app.settings).indexOf('FIXTUREpass'), -1);
            h.press('wz:go'); await h.settle();
            assert.strictEqual(h.top().id, 'home');
        } finally { await h.stop(); }
    });
    it('Back goes one step back; from the first step it leaves the wizard for Home', async () => {
        const h = await startHarness({ profile: 'empty' });
        try {
            h.press('wz:lang:ru'); await h.settle();
            h.press('wz:full'); await h.settle();
            h.host.back('test'); await h.settle();
            assert.strictEqual(h.top().model.step, 'how');
            h.host.back('test'); await h.settle();
            assert.strictEqual(h.top().model.step, 'lang');
            h.host.back('test'); await h.settle();
            assert.strictEqual(h.top().id, 'home', 'first step: Back is not taken by the wizard; Home, everything stays editable in Settings');
        } finally { await h.stop(); }
    });
});

describe('Home rows', () => {
    it('a failing row shows its own error with «Повторить»; the others load; retry recovers', async () => {
        const h = await startHarness();
        try {
            h.app.rowCache.delete('popular_tv');            // nothing cached: an error, not the offline copy
            const f = failCalls(h, (n, a) => n === 'catalog.row' && a.rowId === 'popular_tv', 'unreachable');
            await h.top().load(); await h.settle();
            const st = h.top().model.rowState;
            assert.strictEqual(st.popular_tv.status, 'error');
            assert.strictEqual(st.popular_movie.status, 'ok');
            assert.ok(h.find('row:popular_tv:retry'), 'retry button in the row');
            f.restore();
            h.press('row:popular_tv:retry'); await h.settle();
            assert.strictEqual(st.popular_tv.status, 'ok');
        } finally { await h.stop(); }
    });
    it('offline: a row that loaded once keeps its last page and is marked offline', async () => {
        const h = await startHarness();
        try {
            const before = h.top().model.rowState.trending_week.items.length;
            assert.ok(before > 0);
            const f = failCalls(h, n => n === 'catalog.row', 'unreachable');
            await h.top().load(); await h.settle();
            const st = h.top().model.rowState.trending_week;
            assert.strictEqual(st.status, 'ok');
            assert.strictEqual(st.offline, true);
            assert.strictEqual(st.items.length, before, 'also the pages loaded after the first');
            f.restore();
        } finally { await h.stop(); }
    });
});

describe('search history and sources sort', () => {
    it('history keeps the newest first without duplicates; a history row runs that query', async () => {
        const h = await startHarness();
        try {
            h.app.openSection('search'); await h.settle();
            const s = h.top();
            await s.setQuery('альфа'); await s.setQuery('бета'); await s.setQuery('альфа'); await h.settle();
            assert.deepStrictEqual(h.app.searchHistory, ['альфа', 'бета']);
            await s.setQuery(''); await h.settle();
            assert.ok(h.find('search:h1'));
            h.press('search:h1'); await h.settle();
            assert.strictEqual(s.model.query, 'бета');
            assert.deepStrictEqual(h.app.searchHistory, ['бета', 'альфа']);
        } finally { await h.stop(); }
    });
    it('the sort button cycles rank → seeders → size → quality and orders the list', async () => {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: false });
            await h.settle(); await wait(30); await h.settle();
            const s = h.top();
            assert.strictEqual(s.id, 'sources');
            assert.ok(s.model.byId.size > 1, 'fixture sources arrived');
            ['seeders', 'size', 'quality', 'rank'].forEach(mode => {
                h.press('src:sort');
                assert.strictEqual(h.top().model.sort, mode);
            });
            assert.strictEqual(h.host.nav.depth, 2, 'sorting opens nothing');
        } finally { await h.stop(); }
    });
});

describe('details and library', () => {
    it('«В закладки» toggles the bookmark in Core and the Library tab shows it', async () => {
        const h = await startHarness();
        try {
            h.app.open('details', { tmdbType: 'movie', tmdbId: 900002 }); await h.settle();
            const was = (await h.core.call('library.bookmark.list', {})).items.some(b => b.item.tmdbId === 900002);
            if (was) { h.press('det:bookmark'); await h.settle(); }
            h.press('det:bookmark'); await h.settle();
            const list = await h.core.call('library.bookmark.list', {});
            assert.ok(list.items.some(b => b.item.tmdbId === 900002), 'bookmarked in Core');
            h.app.openSection('library'); await h.settle();
            h.press('lib:tab:bookmarks'); await h.settle();
            assert.strictEqual(h.top().model.tab, 'bookmarks');
            assert.ok(h.find('lib:c0'), 'the bookmark card');
        } finally { await h.stop(); }
    });
});

describe('player OSD and podcast view', () => {
    it('OSD has play/pause, ±seek, progress and time; seek moves the position; podcast view without a picture', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: true, resume: false });
            for (let i = 0; i < 40 && !(h.top().id === 'player' && h.top().model.state === 'Playing' && h.top().model.videoPath); i++) { await wait(20); await h.settle(); }
            const p = h.top();
            assert.strictEqual(p.id, 'player');
            ['pl:toggle', 'pl:rew', 'pl:fwd', 'pl:rew2', 'pl:fwd2', 'pl:prog', 'pl:time', 'pl:back'].forEach(k => assert.ok(h.find(k), 'OSD ' + k));
            assert.ok(!h.find('pl:subs'), 'no subtitles button when the player reports none');
            const lines = h.lines();
            assertInsideSafe(lines, h.host.view.safe);
            const pos0 = p.model.posMs;
            h.press('pl:fwd2'); await wait(60); await h.settle();
            assert.ok(p.model.posMs >= pos0 + 20000, 'seek forward applied (' + pos0 + ' -> ' + p.model.posMs + ')');
            h.fake.settings['playback.drivingMode'] = 'audioOnly';
            h.app.drive.update({ 'playback.drivingMode': 'audioOnly' });
            h.gate.set(false); await wait(40); await h.settle();
            assert.ok(h.find('pl:podcast'));
            assert.ok(!h.lines().some(l => /^VIDEO /.test(l)), 'no op 19 in the podcast view');
            h.press('pl:back'); await wait(60); await h.settle();
            assert.notStrictEqual(h.top().id, 'player');
        } finally { await h.stop(); }
    });
});

describe('diagnostics screen', () => {
    it('shows Core, player and network state without secrets or URLs (snapshot)', async () => {
        const h = await startHarness({ clock: () => 1700000000000 });
        try {
            // the FAKE Core reports the Node/OpenSSL it runs on: fixed here so the snapshot is the same on Node 8 and current Node
            const call = h.app.call;
            h.app.call = (n, a, o) => (n === 'diag.status' ? call(n, a, o).then(r => Object.assign({}, r, { runtime: { node: 'v8.16.2', openssl: '1.0.2s' } })) : call(n, a, o));
            h.app.open('diag'); await h.settle();
            const lines = h.lines();
            assertInsideSafe(lines, h.host.view.safe);
            checkSnapshot('diag.ops.txt', lines);
            const text = JSON.stringify(h.top().model || {});
            assert.ok(!/https?:/.test(text), 'no URLs in the diagnostics model');
            assert.ok(!/FIXTURE.*key|apiKey"\s*:\s*"/i.test(text), 'no keys in the diagnostics model');
        } finally { await h.stop(); }
    });
});

describe('TMDB key status follows Core (ADR-0026)', () => {
    const diagLine = h => h.top().lines().filter(l => /tmdb key/.test(l[1])).map(l => l[1]).join('\n');
    async function tmdbPane(h) {
        h.app.openSection('settings'); await h.settle();
        h.press('set:cat:tmdb'); await h.settle(); h.clk.advance(1);
        return h.find('set:tmdb:hint').props.text;
    }
    it('built-in key: the built-in note, no clear row', async () => {
        const h = await startHarness();
        try {
            assert.ok(/встроен/.test(await tmdbPane(h)));
            assert.strictEqual(h.find('set:tmdb:clearKey'), null);
        } finally { await h.stop(); }
    });
    it('no key in the build: Settings says so instead of "built in"', async () => {
        const h = await startHarness({ builtinTmdbKey: false });
        try {
            const t = await tmdbPane(h);
            assert.ok(/нет ключа TMDB/.test(t) && !/встроен в службу/.test(t), t);
        } finally { await h.stop(); }
    });
    it('a damaged key file: Settings and Diagnostics say "damaged, reinstall", not "no key"', async () => {
        const h = await startHarness({ builtinTmdbKey: false, builtinTmdbKeyError: 'invalid' });
        try {
            assert.ok(/повреждён/.test(await tmdbPane(h)));
            h.app.open('diag'); await h.settle();
            const l = diagLine(h);
            assert.ok(/built-in key file invalid \(reinstall cinedrive-d\)/.test(l) && !/this build has no TMDB key/.test(l), l);
        } finally { await h.stop(); }
    });
    it('a key stored by 0.1.0 without a built-in key: the note says so and the stored key can be removed', async () => {
        const h = await startHarness({ builtinTmdbKey: false });
        try {
            await h.core.call('settings.set', { values: { 'tmdb.key': 'FIXTURE0old0' + '0'.repeat(20) } });
            h.app.settings = (await h.core.call('settings.get', {})).values;
            const t = await tmdbPane(h);
            assert.ok(/прежней версией/.test(t), t);
            assert.ok(h.find('set:tmdb:clearKey'), 'clear row');
            h.press('set:tmdb:clearKey'); await h.settle(); h.clk.advance(1);
            const v = (await h.core.call('settings.get', {})).values['tmdb.key'];
            assert.strictEqual(v.set, false);
            assert.strictEqual(h.find('set:tmdb:clearKey'), null, 'row gone after clearing');
            assert.ok(/нет ключа TMDB/.test(h.find('set:tmdb:hint').props.text));
        } finally { await h.stop(); }
    });
});

describe('diag keySource text', () => {
    const { keySource } = require('../screen_diag');
    it('names every source and a damaged file', () => {
        assert.strictEqual(keySource({ tmdbKeySource: 'builtin', tmdbKeyError: 'invalid' }), 'built-in');
        assert.strictEqual(keySource({ tmdbKeySource: 'none' }), 'none: this build has no TMDB key');
        assert.strictEqual(keySource({ tmdbKeySource: 'none', tmdbKeyError: 'unreadable' }), 'none: built-in key file unreadable (reinstall cinedrive-d)');
        assert.strictEqual(keySource({ tmdbKeySource: 'user', tmdbKeyError: 'invalid' }), 'stored (no built-in key); built-in key file invalid (reinstall cinedrive-d)');
    });
});

describe('picture budget across screens', () => {
    it('after Home, a section, search, details, sources and library: ≤ 24 MiB, ≤ 56 slots, no side > 1024 px', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness();
        try {
            const visit = async fn => { fn(); await h.settle(); h.frame(); await h.settle(); };
            await visit(() => h.app.openSection('movies'));
            await visit(() => h.app.openSection('series'));
            await visit(() => { h.app.openSection('search'); h.top().setQuery('фикстура'); });
            await visit(() => h.app.open('details', { tmdbType: 'tv', tmdbId: 950001 }));
            await visit(() => h.app.openSection('library'));
            await visit(() => h.app.openSection('home'));
            const c = h.app.images;
            assert.ok(c.stats.peakBytes <= 24 * 1024 * 1024, 'peak bytes ' + c.stats.peakBytes);
            assert.ok(c.stats.peakSlots <= 56, 'peak slots ' + c.stats.peakSlots);
            c.byId.forEach(e => assert.ok(e.w <= 1024 && e.h <= 1024, 'picture ' + e.w + 'x' + e.h));
            assert.ok(c.stats.loads > 0, 'pictures were loaded');
        } finally { await h.stop(); }
    });
});

describe('rail labels fit', () => {
    it('every rail label (RU and EN) fits its button without ellipsis at 1920x720', async () => {
        const h = await startHarness();
        try {
            const kit = require('../screen_kit'), strings = require('../cd_strings');
            const ctx = { view: h.host.view, theme: h.host.theme };
            const t = h.host.theme, room = kit.railLabelRoom(ctx);
            ['ru', 'en'].forEach(lang => {
                const tr = strings.translator(lang);
                kit.RAIL.forEach(id => {
                    const w = h.host.text.measure(tr('rail.' + id), t.type.bodyStrong);
                    assert.ok(w <= room, lang + ' rail.' + id + ': ' + w + ' > ' + room);
                });
            });
        } finally { await h.stop(); }
    });
});
