// SPDX-License-Identifier: MIT
'use strict';
// Op-stream snapshots of every screen at 1920x720 with the emulator's X_READY app area, on the FAKE Core's
// synthetic FIXTURE catalogue (deterministic seed). Glyph runs are compacted (harness.compact). Every
// drawing op must stay inside the safe area. After an intended UI change:
//   CINEDRIVE_UPDATE_SNAPSHOTS=1 node test/run.js apps/cinedrive/test/screens_snapshot.test.js
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const ui = require('../../../packages/ui');
const { startHarness, checkSnapshot, assertInsideSafe } = require('./harness');

describe('screen snapshots (FAKE Core, 1920x720, app area 108,82 1790x638)', function () {
    let h = null, safe = null;
    before(async function () {
        this.timeout && this.timeout(30000);
        h = await startHarness({ clock: () => 1700000000000 });
        safe = h.host.view.safe;
    });
    after(async () => { if (h) await h.stop(); });

    async function shot(name) {
        await h.settle();
        const lines = h.lines();
        assertInsideSafe(lines, safe);
        checkSnapshot(name + '.ops.txt', lines);
        return lines;
    }
    function reset() { while (h.host.nav.depth > 1) h.host.nav.pop(); h.clk.advance(1); }

    it('Home: hero, rows with posters, focus on «Смотреть»', async () => {
        const l = await shot('home');
        assert.strictEqual(h.host.focus.currentKey, 'hero:watch');
        assert.ok(l.filter(x => /^PICTURE/.test(x)).length >= 8, 'posters drawn');
        assert.ok(l.some(x => /^RSTROKE .* lw4 #65b2ffff$/.test(x)), 'focus ring');
    });
    it('Movies (discover grid with genre chips)', async () => {
        reset(); h.app.openSection('movies');
        await shot('movies');
        assert.strictEqual(h.host.focus.currentKey, 'browse:c0');
    });
    it('Search with results', async () => {
        reset(); h.app.openSection('search'); await h.settle();
        await h.top().setQuery('Северный');
        await shot('search_results');
        assert.ok(h.top().model.items.length > 0);
    });
    it('Details of a movie', async () => {
        reset(); h.app.open('details', { tmdbType: 'movie', tmdbId: 900002 });
        await shot('details_movie');
        assert.ok(h.find('det:watch') && h.find('det:bookmark'));
        assert.ok(!h.find('det:sources'), 'one way to the sources: Смотреть (0.1.3)');
    });
    it('Details of a series: seasons and episodes', async () => {
        reset(); h.app.open('details', { tmdbType: 'tv', tmdbId: 950001 });
        await shot('details_tv');
        assert.ok(h.top().model.eps.list.length > 0, 'episodes');
        assert.ok(h.find('det:eps'));
    });
    it('Sources picker with verdict badges', async () => {
        reset(); h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false, resume: true });
        await h.settle(); await new Promise(r => setTimeout(r, 50));
        await shot('sources');
        assert.ok(h.top().model.byId.size > 0);
        assert.strictEqual(h.top().model.status, 'done');
    });
    it('Library (continue tab)', async () => {
        reset(); h.app.openSection('library');
        await shot('library');
    });
    it('Settings: Видеоплеер with «Воспроизведение в движении»', async () => {
        reset(); h.app.openSection('settings'); await h.settle();
        h.press('set:cat:player');
        await shot('settings_player');
        ['pause', 'audioOnly', 'videoForPassengers'].forEach(m => assert.ok(h.find('set:drive:' + m), m));
    });
    it('Settings: Парсеры list and О программе with the TMDB notice', async () => {
        reset(); h.app.openSection('settings'); await h.settle();
        h.press('set:cat:parsers');
        await shot('settings_parsers');
        h.press('set:cat:about');
        const l = await shot('settings_about');
        assert.ok(h.find('set:about:tmdb:ru') && /не одобрен/.test(h.find('set:about:tmdb:ru').props.text));
        assert.ok(h.find('set:about:tmdb:en') && /uses TMDB and the TMDB APIs but is not endorsed, certified/.test(h.find('set:about:tmdb:en').props.text), 'TMDB attribution (EN)');
        assert.ok(l.length > 10);
    });
    it('Settings: TMDB has no key item (ADR-0026: the key is built into the service)', async () => {
        reset(); h.app.openSection('settings'); await h.settle();
        h.press('set:cat:tmdb'); await h.settle(); h.clk.advance(1);
        assert.strictEqual(h.find('set:tmdb:key'), null, 'no key row');
        assert.ok(h.find('set:tmdb:hint') && /встроен/.test(h.find('set:tmdb:hint').props.text), 'built-in note');
        assert.ok(h.find('set:test:tmdb:'), 'the connection test stays');
    });
    it('Keyboard (URL mode)', async () => {
        reset(); h.app.open('keyboard', { title: 'URL', value: 'http://', mode: 'url', onDone() {} });
        await shot('keyboard_url');
        h.host.focus.focusables().forEach(n => assert.ok(n.frame.h >= 88, n.key + ' ' + n.frame.h));
    });
    it('Consent page (ADR-0020)', async () => {
        reset(); h.app.open('consent', { onAccept() {} });
        await shot('consent');
        assert.strictEqual(h.host.focus.currentKey, 'consent:cancelTop', 'never pre-focused on accept');
    });
    it('Report preview «Отчёт разработчику» (ADR-0028): header with «← Назад», Отправить / Отмена, the body in blocks', async () => {
        reset(); h.app.openReport({ kind: 'error', origin: 'sources', error: { code: 'sources.playFailed:player_down', title: 'FIXTURE movie', message: 'Не удалось запустить', at: 1700000000000 } });
        await h.settle();
        await shot('report_preview');
        assert.strictEqual(h.host.focus.currentKey, 'rep:b0', 'focus on the content, never on «Отправить»');
        ['hdr:back', 'rep:send', 'rep:cancel', 'rep:status', 'rep:summary'].forEach(k => assert.ok(h.find(k), k));
        h.host.focus.focusables().forEach(n => assert.ok(n.frame.h >= 88 || /^rail:/.test(n.key), n.key + ' ' + n.frame.h));
    });
    it('touch targets are at least 88 px tall on every screen above (rail items: touch.compactMin, contiguous)', () => {
        reset(); h.clk.advance(1);
        const t = ui.theme;
        h.host.focus.focusables().forEach(n => assert.ok(n.frame.h >= (/^rail:/.test(n.key) ? t.touch.compactMin : t.touch.minTarget), n.key + ' ' + n.frame.h));
    });
});

describe('U-18: the focus ring wraps the poster only', () => {
    it('ring rect = poster frame + offset; caption outside; >= 8 px from the layer edge', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness();
        try {
            h.host.focus.focus('row:trending_week:0');
            h.clk.advance(1);
            const ring = h.host.scene.ring.rect, poster = h.find('row:trending_week:0:poster').frame, cap = h.find('row:trending_week:0:title').frame;
            const fo = ui.theme.focus, o = fo.offset + fo.width / 2;
            assert.deepStrictEqual([ring.x, ring.y, ring.w, ring.h], [poster.x - o, poster.y - o, poster.w + 2 * o, poster.h + 2 * o]);
            assert.ok(cap.y >= ring.y + ring.h, 'caption below the ring');
            const safe = h.host.view.safe;
            const page = h.find('home:page').frame;
            assert.ok(ring.y + ring.h + fo.width / 2 <= page.y + page.h - 8 || ring.y + ring.h <= safe.y + safe.h - 8, 'ring 8 px above the layer edge');
        } finally { await h.stop(); }
    });
});
