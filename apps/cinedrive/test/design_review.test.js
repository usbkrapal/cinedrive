// SPDX-License-Identifier: MIT
'use strict';
// Defects from the 0.1.0 desk E2E run and the design review (docs/DESIGN.md §9), on the FAKE Core at
// 1920x720 with the emulator's app area (108,82 1790x638): the rail fits the layer, Home shows the hero plus
// one and a half rows, the rail highlights the true section, Sources / file picker focus their list, provider
// chips stay inside the column, TV details without a poster use the card's poster, contrast of text pairs.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('../../../packages/ui');
const kit = require('../screen_kit');
const { startHarness } = require('./harness');

const wait = ms => new Promise(r => setTimeout(r, ms));
const bottom = f => f.y + f.h;

describe('design review: rail', () => {
    it('all eight items are inside the 638 px layer, at least touch.compactMin tall, with no gap between them', async () => {
        const h = await startHarness();
        try {
            const safe = h.host.view.safe, t = h.host.theme;
            assert.strictEqual(safe.h, 638);
            const items = kit.RAIL.map(id => h.find('rail:' + id).frame);
            items.forEach((f, i) => {
                assert.ok(f.h >= t.touch.compactMin && f.h <= t.touch.minTarget, kit.RAIL[i] + ' height ' + f.h);
                assert.ok(f.y >= safe.y && bottom(f) <= safe.y + safe.h, kit.RAIL[i] + ' outside the layer: ' + JSON.stringify(f));
                if (i) assert.strictEqual(f.y, bottom(items[i - 1]), 'no dead zone above ' + kit.RAIL[i]);
            });
            // the focus ring of the last item stays inside the layer too
            h.host.focus.focus('rail:settings'); h.clk.advance(1);
            const ring = h.host.scene.ring.rect;
            assert.ok(bottom(ring) + t.focus.width / 2 <= safe.y + safe.h, 'ring of «Настройки» ' + JSON.stringify(ring));
        } finally { await h.stop(); }
    });
    it('the selected item has the selection fill and the bold white label; the others have neither', async () => {
        const h = await startHarness();
        try {
            const c = h.host.theme.colors, t = h.host.theme;
            assert.strictEqual(h.find('rail:home').props.background, kit.SELECTED.fill);
            assert.strictEqual(h.find('rail:home').props.focusBackground, kit.SELECTED.focusFill);
            assert.strictEqual(h.find('rail:home:label').props.color, c.text);
            assert.strictEqual(h.find('rail:home:label').props.style, t.type.bodyStrong);
            assert.ok(!h.find('rail:movies').props.background);
            assert.strictEqual(h.find('rail:movies:label').props.color, c.textDim);
        } finally { await h.stop(); }
    });
    it('highlights the true section on screens opened from Search or a section, and goes back to that section', async () => {
        const h = await startHarness();
        try {
            const sel = id => h.find('rail:' + id).props.background === kit.SELECTED.fill;
            h.app.openSection('search'); await h.settle();
            const search = h.top();
            h.app.open('details', { tmdbType: 'movie', tmdbId: 900002 }); await h.settle();
            assert.ok(sel('search') && !sel('home'), 'Details from Search: «Поиск»');
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false }); await h.settle();
            assert.ok(sel('search') && !sel('home'), 'Sources from Search: «Поиск»');
            h.app.openSection('search'); await h.settle();
            assert.strictEqual(h.top(), search, 'the rail goes back to the same Search screen (its state kept)');
            h.app.openSection('series'); await h.settle();
            h.app.open('details', { tmdbType: 'tv', tmdbId: 950001 }); await h.settle();
            assert.ok(sel('series') && !sel('home'), 'Details from Сериалы: «Сериалы»');
            h.app.openSection('home'); await h.settle();
            assert.strictEqual(h.host.nav.depth, 1);
            h.app.open('details', { tmdbType: 'movie', tmdbId: 900002 }); await h.settle();
            assert.ok(sel('home'), 'Details from Home: «Главная»');
        } finally { await h.stop(); }
    });
    it('keeps the section highlight when a full stack drops the section screen (fromSection)', async () => {
        const h = await startHarness();
        try {
            const sel = id => h.find('rail:' + id).props.background === kit.SELECTED.fill;
            h.app.openSection('series'); await h.settle();
            for (let i = 0; i < h.host.nav.maxDepth + 2; i++) { h.app.open(i % 2 ? 'person' : 'details', i % 2 ? { personId: 800001, name: 'FIXTURE' } : { tmdbType: 'tv', tmdbId: 950001 }); await h.settle(); }
            assert.ok(!h.host.nav.entries.some(e => e.screen.section === 'series'), 'the Сериалы screen was evicted');
            assert.ok(sel('series') && !sel('home'), 'still «Сериалы»');
        } finally { await h.stop(); }
    });
    it('while moving, the sections locked by ADR-0020 are shown disabled; parked again, as before', async () => {
        const h = await startHarness();
        try {
            const c = h.host.theme.colors, col = id => h.find('rail:' + id + ':label').props.color;
            assert.strictEqual(col('search'), c.textDim);
            h.gate.set(false); await h.settle(); h.clk.advance(1);
            kit.RAIL.forEach(id => {
                if (kit.RAIL_LOCKED_MOVING.indexOf(id) >= 0) assert.strictEqual(col(id), c.textDisabled, id + ' disabled');
                else assert.notStrictEqual(col(id), c.textDisabled, id + ' available');
            });
            const depth = h.host.nav.depth;
            h.press('rail:search');
            assert.strictEqual(h.host.nav.depth, depth, 'Search does not open while moving');
            h.gate.set(true); await h.settle(); h.clk.advance(1);
            assert.strictEqual(col('search'), c.textDim);
            assert.strictEqual(col('settings'), c.textDim);
        } finally { await h.stop(); }
    });
    it('every rail label fits without ellipsis (RU and EN)', async () => {
        const h = await startHarness();
        try {
            const strings = require('../cd_strings'), t = h.host.theme;
            const room = kit.railLabelRoom({ view: h.host.view, theme: t });
            ['ru', 'en'].forEach(lang => kit.RAIL.forEach(id => {
                const w = h.host.text.measure(strings.translator(lang)('rail.' + id), t.type.bodyStrong);
                assert.ok(w <= room, lang + ' rail.' + id + ': ' + w + ' > ' + room);
            }));
        } finally { await h.stop(); }
    });
});

describe('design review: Home balance', () => {
    it('hero, the first row and at least half of the second row\'s posters are visible; rows scroll', async () => {
        const h = await startHarness();
        try {
            const safe = h.host.view.safe, end = safe.y + safe.h;
            const hero = h.find('hero').frame;
            const rows = h.top().model.rows.filter(r => h.top().model.rowState[r.rowId].status === 'ok').map(r => 'row:' + r.rowId.replace(/[^a-z0-9_]/g, '_'));
            assert.ok(rows.length >= 2, 'two rows with cards');
            const p1 = h.find(rows[0] + ':0:poster').frame, t1 = h.find(rows[0] + ':0:title').frame, p2 = h.find(rows[1] + ':0:poster').frame;
            assert.ok(hero.y >= safe.y && bottom(hero) <= end, 'hero inside');
            assert.ok(bottom(t1) <= end, 'first row with its caption inside: ' + bottom(t1) + ' > ' + end);
            assert.ok(p2.y + p2.h / 2 <= end, 'half of the second row\'s posters visible: ' + (p2.y + p2.h / 2) + ' > ' + end);
            assert.ok(p1.h >= 150, 'posters stay glanceable: ' + p1.h);
            // the page scrolls to the focused row
            h.host.focus.focus(rows[1] + ':0'); h.clk.advance(1);
            const f = h.find(rows[1] + ':0:poster').frame;
            assert.ok(bottom(f) <= end, 'focused row scrolled into view');
        } finally { await h.stop(); }
    });
});

describe('design review: Home hero title', () => {
    it('a long title is not cut to a stub: section size on up to two lines, inside the strip', async () => {
        const h = await startHarness();
        try {
            const t = h.host.theme, scr = h.top();
            const short = h.find('hero:title');
            assert.strictEqual(short.props.style, t.type.hero);
            assert.ok(h.find('hero:desc').props.visible !== false, 'overview line shown for a short title');
            // the panel covers the whole strip (no raw backdrop edge)
            assert.strictEqual(h.find('hero:panel').frame.w, h.find('hero').frame.w);
            const long = 'FIXTURE Звёздные войны: Империя наносит ответный удар';
            scr.model.hero = Object.assign({}, scr.model.hero, { title: long });
            h.host.refresh(scr); h.clk.advance(1);
            const n = h.find('hero:title'), hero = h.find('hero').frame;
            assert.strictEqual(n.props.style, t.type.section);
            const lines = h.host.text.wrap(long, t.type.section, n.props.width, 2);
            assert.ok(lines.length <= 2 && !/…$/.test(lines[lines.length - 1]), 'whole title in two lines: ' + JSON.stringify(lines));
            assert.strictEqual(h.find('hero:desc').props.visible, false, 'the overview line gives way');
            const tf = h.find('hero:text').frame;
            assert.ok(tf.y >= hero.y && bottom(tf) <= bottom(hero), 'text inside the strip ' + JSON.stringify(tf) + ' ' + JSON.stringify(hero));
            assert.ok(n.props.width >= 880, 'title room ' + n.props.width);
        } finally { await h.stop(); }
    });
});

describe('design review: focus on Sources and the file picker', () => {
    it('Sources focuses the first source (never the rail), the sort button while nothing is listed', async () => {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false });
            assert.ok(/^src:/.test(h.host.focus.currentKey), 'at once: ' + h.host.focus.currentKey);
            await h.settle(); await wait(30); await h.settle();
            assert.ok(h.top().model.byId.size > 0);
            assert.strictEqual(h.host.focus.currentKey, 'src:0');
        } finally { await h.stop(); }
    });
    it('the user\'s own move is kept when more results arrive', async () => {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false });
            await h.settle(); await wait(30); await h.settle();
            h.host.focus.focus('src:sort', 'test');
            h.host.refresh(h.top()); h.clk.advance(1);
            assert.strictEqual(h.host.focus.currentKey, 'src:sort');
        } finally { await h.stop(); }
    });
    it('pressing «Порядок» while results are still arriving keeps focus on it (no jump to a source)', async () => {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false });
            assert.strictEqual(h.host.focus.currentKey, 'src:sort');
            assert.strictEqual(h.top().model.byId.size, 0, 'no result yet');
            const before = h.top().model.sort;
            h.host.focus.activate(h.find('src:sort')); h.clk.advance(1);       // the knob press, focus not moved first
            assert.notStrictEqual(h.top().model.sort, before);
            await h.settle(); await wait(30); await h.settle();
            assert.ok(h.top().model.byId.size > 0, 'results arrived');
            assert.strictEqual(h.host.focus.currentKey, 'src:sort');
        } finally { await h.stop(); }
    });
    it('the file picker focuses the first video file; Назад closes it', async () => {
        const h = await startHarness();
        try {
            const files = [{ fileIndex: 1, name: 'FIXTURE.sample.txt', size: 100, isVideo: false }, { fileIndex: 3, name: 'FIXTURE.part2.mkv', size: 2e9, isVideo: true }, { fileIndex: 2, name: 'FIXTURE.part1.mkv', size: 2e9, isVideo: true }];
            h.app.open('files', { files: files, title: 'FIXTURE', onPick() {} }); await h.settle();
            assert.strictEqual(h.host.focus.currentKey, 'files:f2');
            const depth = h.host.nav.depth;
            h.press('files:back');
            assert.strictEqual(h.host.nav.depth, depth - 1);
        } finally { await h.stop(); }
    });
});

describe('design review: file picker order and names', () => {
    const src = require('../screen_sources');
    it('videos first in natural order (E02 before E10), base names only', () => {
        const files = [
            { fileIndex: 0, name: 'FIXTURE.S01/FIXTURE.S01E10.mkv', isVideo: true }, { fileIndex: 1, name: 'FIXTURE.S01/fixture.nfo', isVideo: false },
            { fileIndex: 2, name: 'FIXTURE.S01/FIXTURE.S01E02.mkv', isVideo: true }, { fileIndex: 3, name: 'FIXTURE.S01/FIXTURE.S01E01.mkv', isVideo: true }];
        assert.deepStrictEqual(src.sortFiles(files).map(f => f.fileIndex), [3, 2, 0, 1]);
        assert.strictEqual(src.baseName('FIXTURE.S01/Sample/a.txt'), 'a.txt');
        assert.strictEqual(src.baseName('a.mkv'), 'a.mkv');
        assert.ok(src.naturalCompare('e2', 'e10') < 0 && src.naturalCompare('E10', 'e2') > 0 && src.naturalCompare('a', 'a') === 0);
    });
});

describe('design review: provider chips on Sources', () => {
    it('wrap inside the main column with its margin; a very long name is truncated', async () => {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false });
            await h.settle(); await wait(30); await h.settle();
            const m = h.top().model;
            m.providers = [];
            for (let i = 0; i < 7; i++) m.providers.push({ providerId: 'p' + i, name: 'FIXTURE Parser ' + i, type: 'jackett', status: i % 3 ? 'ok' : 'error', count: 12 });
            m.providers.push({ providerId: 'long', name: 'FIXTURE ' + 'very long parser name '.repeat(8), type: 'prowlarr', status: 'ok', count: 1 });
            h.host.refresh(h.top()); h.clk.advance(1);
            const page = h.find('src:page').frame, t = h.host.theme, right = page.x + page.w - t.space(4) + 0.5;
            let rows = 0;
            m.providers.forEach((p, i) => {
                const f = h.find('src:prov' + i).frame;
                assert.ok(f.x >= page.x && f.x + f.w <= right, 'chip ' + i + ' ' + JSON.stringify(f) + ' right edge ' + right);
            });
            for (let r = 0; h.find('src:provs:r' + r); r++) rows++;
            assert.ok(rows >= 2, 'wrapped into ' + rows + ' rows');
            assert.ok(/…$/.test(h.find('src:prov7:t').props.text), 'long name truncated');
        } finally { await h.stop(); }
    });
});

describe('design review: TV details without a poster', () => {
    it('falls back to the poster of the card it was opened from; with none, the title on a placeholder', async () => {
        const h = await startHarness();
        try {
            const call = h.app.call;
            h.app.call = function (name) {
                return call.apply(h.app, arguments).then(r => name === 'catalog.details' ? Object.assign({}, r, { posterPath: null, backdropPath: null }) : r);
            };
            h.app.open('details', { tmdbType: 'tv', tmdbId: 950001, card: { tmdbType: 'tv', tmdbId: 950001, title: 'FIXTURE show', posterPath: '/fixture-card-poster.jpg', backdropPath: '/fixture-card-backdrop.jpg' } });
            await h.settle();
            assert.ok(h.find('det:poster').props.picture, 'card poster used');
            assert.ok(h.find('det:backdrop'), 'card backdrop used');
            assert.ok(!h.find('det:poster:ph'));
            h.host.nav.pop();
            h.app.open('details', { tmdbType: 'tv', tmdbId: 950001 });
            await h.settle();
            assert.ok(h.find('det:poster:ph'), 'placeholder with the title');
        } finally { await h.stop(); }
    });
});

describe('design review: contrast of the theme\'s text pairs (WCAG 2.x relative luminance)', () => {
    const c = ui.theme.colors;
    function lum(hex) {
        const v = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)));
        return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    }
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    // [foreground, background, minimum]: body / secondary text 4.5 (AA), the brief asks 7 for primary text
    const pairs = [
        ['text', 'bg', 7], ['text', 'surface', 7], ['text', 'surfaceRaised', 7], ['text', 'surfaceHigh', 7], ['text', 'outline', 7],
        ['textDim', 'bg', 4.5], ['textDim', 'surface', 4.5], ['textDim', 'surfaceRaised', 4.5], ['textDim', 'surfaceHigh', 4.5],
        ['accentHi', 'bg', 4.5], ['accentHi', 'surface', 4.5], ['accentHi', 'surfaceHigh', 4.5], ['accentHi', 'accentTint', 4.5], ['accentHi', 'accentTintHi', 4.5],
        ['bg', 'accent', 4.5], ['bg', 'accentHi', 4.5],
        ['success', 'bg', 4.5], ['warning', 'bg', 4.5], ['danger', 'bg', 4.5],
        ['warning', 'surfaceHigh', 4.5], ['danger', 'surfaceHigh', 4.5], ['success', 'surfaceHigh', 4.5],
        // the focus ring (non-text, WCAG 1.4.11: 3:1) against what its 4 px offset gap shows (bg, surface) and
        // the borders / cards it is drawn next to; a focused primary button's fill (accentHi) is not one of them
        ['accentHi', 'bg', 3], ['accentHi', 'surface', 3], ['accentHi', 'outline', 3], ['accentHi', 'surfaceRaised', 3]
    ];
    pairs.forEach(p => it(p[0] + ' on ' + p[1] + ' >= ' + p[2], () => {
        const r = ratio(c[p[0]], c[p[1]]);
        assert.ok(r >= p[2], p[0] + ' on ' + p[1] + ': ' + r.toFixed(2));
    }));
    // the selected section (rail, Settings categories): the fill is a non-text cue (WCAG 1.4.11, 3:1) against
    // the rail (surface) and the page (bg), focused or not; the white bold label on it stays >= 4.5
    [['fill', 'surface', 3], ['fill', 'bg', 3], ['focusFill', 'surface', 3], ['focusFill', 'bg', 3]].forEach(p => it('selection ' + p[0] + ' against ' + p[1] + ' >= 3 (non-text)', () => {
        const r = ratio(kit.SELECTED[p[0]], c[p[1]]);
        assert.ok(r >= p[2], p[0] + ': ' + r.toFixed(2));
    }));
    ['fill', 'focusFill'].forEach(k => it('text on the selection ' + k + ' >= 4.5', () => {
        const r = ratio(c.text, kit.SELECTED[k]);
        assert.ok(r >= 4.5, r.toFixed(2));
    }));
    it('text on the scrim over the worst picture (white) stays >= 4.5 (hero, Details, player OSD)', () => {
        const a = parseInt(c.scrim.slice(7, 9), 16) / 255;
        const over = '#' + [1, 3, 5].map(i => { const v = Math.round(parseInt(c.scrim.slice(i, i + 2), 16) * a + 255 * (1 - a)); return (v < 16 ? '0' : '') + v.toString(16); }).join('');
        assert.ok(ratio(c.textDim, over) >= 4.5, 'textDim ' + ratio(c.textDim, over).toFixed(2));
        assert.ok(ratio(c.text, over) >= 7, 'text ' + ratio(c.text, over).toFixed(2));
    });
    it('badge tones: text on its own tinted background >= 4.5', () => {
        ['ok', 'warn', 'bad', 'accent', 'neutral'].forEach(n => {
            const tc = ui.tone(ui.theme, n), r = ratio(tc[1], tc[0]);
            assert.ok(r >= 4.5, n + ': ' + r.toFixed(2));
        });
    });
});
