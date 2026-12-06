// SPDX-License-Identifier: MIT
'use strict';
// Theme tokens, baked fonts (licence, Cyrillic + Latin coverage, atlas limits, ids), text engine,
// glyph packing and the TrueType baker's pieces.
const fs = require('fs'), path = require('path'), zlib = require('zlib'), assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { packGlyphs, composePieces } = require('../glyph_pack');
const bake = require('../../../tools/bake_fonts');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const t = ui.theme;

describe('theme "Midnight Cinema"', () => {
    it('has exactly the brief\'s colours', () => {
        const want = ['#080A0E', '#10141A', '#141820', '#1B2029', '#252B34', '#F5F7FA', '#929CAA', '#278CFF', '#65B2FF', '#36C98F', '#F5B94C', '#F06464'];
        const c = t.colors;
        assert.deepStrictEqual([c.bg, c.surface, c.surfaceRaised, c.surfaceHigh, c.outline, c.text, c.textDim, c.accent, c.accentHi, c.success, c.warning, c.danger], want);
    });
    it('spacing on the 8 px grid; type scale, focus outline and touch target in range', () => {
        ['xs', 'sm', 'md', 'lg', 'xl', 'xxl'].forEach(k => assert.strictEqual(t.spacing[k] % 8, 0, k));
        assert.strictEqual(t.space(3), 24);
        const inRange = (v, a, b, what) => assert.ok(v >= a && v <= b, what + ' ' + v);
        inRange(t.type.body.size, 28, 32, 'body');
        inRange(t.type.secondary.size, 22, 24, 'secondary');
        inRange(t.type.section.size, 36, 44, 'section');
        inRange(t.type.hero.size, 48, 64, 'hero');
        inRange(t.focus.width, 3, 4, 'focus outline');
        assert.ok(t.touch.minTarget >= 88);
        assert.ok(t.touch.compactMin >= 72 && t.touch.compactMin < t.touch.minTarget, 'compact list items (docs/DESIGN.md §5)');
        assert.ok(Object.isFrozen(t) && Object.isFrozen(t.colors));
    });
    it('buttons get at least the touch target height', () => {
        const b = ui.Button({ label: 'x', variant: 'primary' }, t);
        assert.ok(b.props.minHeight >= 88);
        assert.strictEqual(b.props.background, t.colors.accent);
        assert.strictEqual(b.props.focusBackground, t.colors.accentHi);
    });
});

describe('fonts (Inter, OFL-1.1)', () => {
    const faces = ui.defaultFaces();
    it('licence text ships next to the source font and names Inter', () => {
        const ofl = fs.readFileSync(path.join(ROOT, 'assets', 'fonts', 'inter', 'OFL.txt'), 'utf8');
        assert.ok(/The Inter Project Authors/.test(ofl));
        assert.ok(/SIL OPEN FONT LICENSE Version 1\.1 - 26 February 2007/.test(ofl));
        assert.ok(/5\) The Font Software, modified or unmodified, in part or in whole,/.test(ofl));
        ['regular', 'bold'].forEach(w => {
            assert.strictEqual(faces[w].license, 'OFL-1.1');
            assert.ok(/Inter/.test(faces[w].fontName), faces[w].fontName);
        });
    });
    it('the generated modules say OFL-1.1 in their SPDX line (a derivative of the font, not MIT)', () => {
        ['regular', 'bold'].forEach(w => {
            const first = fs.readFileSync(path.join(ROOT, 'packages', 'ui', 'fonts', 'ui_font_' + w + '.js'), 'utf8').split('\n')[0];
            assert.strictEqual(first, '// SPDX-License-Identifier: OFL-1.1');
        });
    });
    it('the generated modules match the committed source font (SHA-256)', () => {
        const crypto = require('crypto');
        const sha = crypto.createHash('sha256').update(fs.readFileSync(bake.DEFAULT_FONT)).digest('hex');
        assert.strictEqual(faces.regular.fontSha256, sha);
        assert.strictEqual(faces.bold.fontSha256, sha);
    });
    it('every size covers Latin and Cyrillic (А-я, Ё/ё) and typography', () => {
        const need = [];
        for (let c = 0x20; c < 0x7f; c++) need.push(c);
        for (let c = 0x410; c <= 0x44f; c++) need.push(c);
        need.push(0x401, 0x451, 0x2014, 0x2026, 0xab, 0xbb, 0x2116);
        ['regular', 'bold'].forEach(w => faces[w].sizes.forEach(s => {
            const missing = need.filter(c => !s.glyphs[c]);
            assert.deepStrictEqual(missing, [], w + ' ' + s.size);
        }));
    });
    it('sizes cover the theme\'s type scale exactly', () => {
        Object.keys(t.type).forEach(k => {
            const st = t.type[k], f = faces[st.weight];
            assert.ok(f.sizes.some(s => s.size === st.size), k + ' ' + st.size + ' not baked');
        });
    });
    it('atlas pieces respect the renderer limits (width 1024, at most 2048 rows) and decode to w*h', () => {
        ['regular', 'bold'].forEach(w => faces[w].sizes.forEach(s => s.pieces.forEach(p => {
            assert.ok(p.w <= 1024 && p.h <= 2048, w + ' ' + s.size + ': ' + p.w + 'x' + p.h);
            assert.strictEqual(zlib.inflateSync(Buffer.from(p.alpha, 'base64')).length, p.w * p.h);
        })));
    });
    it('the committed atlases are what the baker makes now (node tools/bake_fonts.js)', () => {
        const fresh = bake.bakeAll(bake.DEFAULT_FONT);
        assert.ok(bake.sameFace(fresh['ui_font_regular.js'].face, faces.regular), 'regular stale');
        assert.ok(bake.sameFace(fresh['ui_font_bold.js'].face, faces.bold), 'bold stale');
    });
});

describe('text engine', () => {
    const te = new ui.TextEngine(ui.defaultFaces());
    const body = t.type.body;
    it('atlas ids are stable, odd, distinct, and carry the content key', () => {
        const ids = Array.from(te.atlases.keys());
        assert.strictEqual(new Set(ids).size, ids.length);
        ids.forEach(id => assert.strictEqual(id & 1, 1));
        assert.strictEqual(ui.renderProto && require('../text_engine').atlasIdFor('ui-regular', 30, 0, 'abc'), require('../text_engine').atlasIdFor('ui-regular', 30, 0, 'abc'));
        assert.notStrictEqual(require('../text_engine').atlasIdFor('ui-regular', 30, 0, 'abc'), require('../text_engine').atlasIdFor('ui-regular', 30, 0, 'abd'));
        const a = te.atlas(ids[0]);
        assert.strictEqual(a.alpha.length, a.w * a.h);
    });
    it('measures, shapes Cyrillic into GLYPHS quads with atlas uv', () => {
        const w = te.measure('Главная', body);
        assert.ok(w > 80 && w < 160, String(w));
        const s = te.shape('Ёж', body, 100, 50);
        assert.strictEqual(s.runs.size, 1);
        const q = Array.from(s.runs.values())[0];
        assert.strictEqual(q.length, 16);
        assert.strictEqual(Math.round(s.width), Math.round(te.measure('Ёж', body)));
        assert.ok(q[1] < 50, 'glyph top above the baseline');
    });
    it('falls back: decomposition, look-alikes, ignorables, .notdef box', () => {
        const e = te.entry(body);
        assert.strictEqual(te.glyph(e, 0x15c), e.glyphs[0x53], 'Ŝ -> S');
        assert.strictEqual(te.glyph(e, 0x2015), e.glyphs[0x2014], 'horizontal bar -> em dash');
        assert.strictEqual(te.glyph(e, 0x200b), null, 'zero width space ignored');
        assert.strictEqual(te.glyph(e, 0x4e2d), e.notdef, 'CJK -> .notdef box');
        assert.ok(e.notdef[3] > 0 && e.notdef[4] > 0, 'the box has a bitmap');
    });
    it('ellipsizes and wraps to maxLines', () => {
        const long = 'Синтетические данные для проверки интерфейса и переноса строк в две строки максимум';
        const one = te.ellipsize(long, body, 300);
        assert.ok(/…$/.test(one) && te.measure(one, body) <= 300);
        const lines = te.wrap(long, body, 500, 2);
        assert.strictEqual(lines.length, 2);
        lines.forEach(l => assert.ok(te.measure(l, body) <= 500, l));
        assert.ok(/…$/.test(lines[1]));
        assert.deepStrictEqual(te.wrap('коротко', body, 500, 2), ['коротко']);
        assert.deepStrictEqual(te.wrap('', body, 500, 2), []);
        const broken = te.wrap('ЭтоОченьДлинноеСловоБезПробеловКотороеНеВлезает', body, 200, 3);
        assert.ok(broken.length >= 2);
        broken.forEach(l => assert.ok(te.measure(l, body) <= 200, l));
    });
    it('picks the exact baked size, scales metrics for others', () => {
        assert.strictEqual(te.entry({ size: 40, weight: 'bold' }).size, 40);
        assert.strictEqual(te.entry({ size: 26, weight: 'regular' }).size, 30);
        assert.strictEqual(te.entry({ size: 99, weight: 'regular' }).size, 30);
        assert.strictEqual(te.metrics({ size: 15, weight: 'regular' }).lineHeight, Math.round(te.entry({ size: 24, weight: 'regular' }).lineHeight * 15 / 24));
    });
});

describe('glyph packing (2048-row rule)', () => {
    it('one piece when it fits in 2048 rows', () => {
        const items = [];
        for (let i = 0; i < 100; i++) items.push({ id: i, w: 30, h: 40 });
        const p = packGlyphs(items);
        assert.strictEqual(p.pieces.length, 1);
        assert.ok(p.pieces[0].h <= 2048);
    });
    it('splits into 512-row pieces when taller than 2048 rows; no glyph crosses a piece', () => {
        const items = [];
        for (let i = 0; i < 2000; i++) items.push({ id: i, w: 60, h: 70 });
        const p = packGlyphs(items);
        assert.ok(p.pieces.length >= 5, String(p.pieces.length));
        p.pieces.forEach(pc => assert.ok(pc.h <= 512, String(pc.h)));
        p.place.forEach((pl, id) => assert.ok(pl.y + 70 <= p.pieces[pl.piece].h, 'glyph ' + id));
        const bitmaps = new Map(items.map(it => [it.id, { w: it.w, h: it.h, alpha: Buffer.alloc(it.w * it.h, it.id % 255 + 1) }]));
        const bufs = composePieces(p, bitmaps);
        const pl = p.place.get(1234), P = p.pieces[pl.piece];
        assert.strictEqual(bufs[pl.piece][(pl.y + 5) * P.w + pl.x + 5], 1234 % 255 + 1);
    });
    it('refuses glyphs that cannot fit', () => {
        assert.throws(() => packGlyphs([{ id: 'x', w: 2000, h: 10 }]), /wider/);
        const tall = [];
        for (let i = 0; i < 40; i++) tall.push({ id: i, w: 1000, h: 600 });
        assert.throws(() => packGlyphs(tall), /taller than a piece/);
    });
});

describe('TrueType baker internals', () => {
    it('tuple scalars (gvar)', () => {
        assert.strictEqual(bake.tupleScalar([0.4], [1], null, null), 0.4);
        assert.strictEqual(bake.tupleScalar([-0.4], [1], null, null), 0);
        assert.strictEqual(bake.tupleScalar([0], [1], null, null), 0);
        assert.strictEqual(bake.tupleScalar([0.75], [0.5], [0], [1]), 0.5);
        assert.strictEqual(bake.tupleScalar([0.5, 0.3], [0, 1], null, null), 0.3);
    });
    it('packed point numbers and deltas', () => {
        const pts = bake.readPoints(Buffer.from([3, 2, 1, 2, 4]), 0);
        assert.deepStrictEqual(pts.points, [1, 3, 7]);
        assert.strictEqual(bake.readPoints(Buffer.from([0]), 0).points, null);
        const d = bake.readDeltas(Buffer.from([0x01, 5, 0xfb, 0x81, 0x40, 0x01, 0x00]), 0, 5);
        assert.deepStrictEqual(d.values, [5, -5, 0, 0, 256]);
    });
    it('rasterises a square to full coverage inside, half on a half-covered edge', () => {
        const a = bake.rasterize([[1, 1, 1, 3], [1, 3, 3, 3], [3, 3, 3, 1], [3, 1, 1, 1]], 4, 4);
        assert.strictEqual(a[1 * 4 + 1], 255);
        assert.strictEqual(a[0], 0);
        const h = bake.rasterize([[0.5, 0, 0.5, 1], [0.5, 1, 2, 1], [2, 1, 2, 0], [2, 0, 0.5, 0]], 3, 1);
        assert.strictEqual(h[0], 128);
        assert.strictEqual(h[1], 255);
    });
    it('renders "Ж" from the committed font with ink and a sane advance', () => {
        const f = new bake.Font(fs.readFileSync(bake.DEFAULT_FONT));
        const g = bake.renderGlyph(f, f.cmap.get(0x416), f.coords({ wght: 600 }), 30);
        assert.ok(g.w > 15 && g.h > 15 && g.adv > 15, JSON.stringify([g.w, g.h, g.adv]));
        let ink = 0;
        for (let i = 0; i < g.alpha.length; i++) if (g.alpha[i] > 128) ink++;
        assert.ok(ink > g.w * g.h * 0.15, 'ink ' + ink);
    });
});
