// SPDX-License-Identifier: MIT
'use strict';
// Layout engine: fixed sizes, padding, gap, align, justify, grow, stack, grid, scroll, text wrapping.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { FakeText } = require('./fake_text');

const ctx = { text: new FakeText(), theme: ui.theme };
function lay(root, w, h) {
    const s = new ui.Scene(ctx);
    s.setRoot(root); s.setViewport(w, h); s.layout();
    return s;
}
const box = (key, w, h, extra) => ui.Container(Object.assign({ key: key, width: w, height: h }, extra || {}));
const fr = n => [n.frame.x, n.frame.y, n.frame.w, n.frame.h];

describe('layout: row and column', () => {
    it('row places fixed children with padding and gap', () => {
        const a = box('a', 100, 50), b = box('b', 60, 30);
        const row = ui.Row({ key: 'r', padding: [10, 20], gap: 8 }).add(a, b);
        lay(ui.Screen().add(row), 1000, 500);
        assert.deepStrictEqual(fr(row), [0, 0, 20 + 100 + 8 + 60 + 20, 10 + 50 + 10]);
        assert.deepStrictEqual(fr(a), [20, 10, 100, 50]);
        assert.deepStrictEqual(fr(b), [128, 10, 60, 30]);
    });
    it('padding forms: number, [v, h], [t, r, b, l]', () => {
        assert.deepStrictEqual(ui.layout.pad(5), [5, 5, 5, 5]);
        assert.deepStrictEqual(ui.layout.pad([1, 2]), [1, 2, 1, 2]);
        assert.deepStrictEqual(ui.layout.pad([1, 2, 3, 4]), [1, 2, 3, 4]);
        assert.deepStrictEqual(ui.layout.pad(null), [0, 0, 0, 0]);
    });
    it('align on the cross axis: start, center, end, stretch, alignSelf', () => {
        const kids = ['start', 'center', 'end'].map(m => box(m, 10, 20, { alignSelf: m }));
        const st = ui.Container({ key: 'st', width: 10 });
        const row = ui.Row({ key: 'r', height: 100, width: 200, align: 'stretch' }).add(kids, st);
        lay(ui.Screen().add(row), 1000, 500);
        assert.deepStrictEqual(kids.map(k => k.frame.y), [0, 40, 80]);
        assert.deepStrictEqual(fr(st), [30, 0, 10, 100]);
    });
    it('justify on the main axis: center, end, spaceBetween', () => {
        const mk = j => { const a = box(j + 'a', 10, 10), b = box(j + 'b', 10, 10); return { col: ui.Column({ key: j, height: 100, width: 10, justify: j }).add(a, b), a: a, b: b }; };
        const c = mk('center'), e = mk('end'), s = mk('spaceBetween');
        lay(ui.Screen().add(ui.Row({ key: 'wrap' }).add(c.col, e.col, s.col)), 1000, 500);
        assert.deepStrictEqual([c.a.frame.y, c.b.frame.y], [40, 50]);
        assert.deepStrictEqual([e.a.frame.y, e.b.frame.y], [80, 90]);
        assert.deepStrictEqual([s.a.frame.y, s.b.frame.y], [0, 90]);
    });
    it('grow shares the free space by factor', () => {
        const a = box('a', 100, 10), g1 = ui.Container({ key: 'g1', grow: 1 }), g3 = ui.Container({ key: 'g3', grow: 3 });
        const row = ui.Row({ key: 'r', width: 500, gap: 0 }).add(a, g1, g3);
        lay(ui.Screen().add(row), 1000, 500);
        assert.deepStrictEqual([g1.frame.x, g1.frame.w, g3.frame.x, g3.frame.w], [100, 100, 200, 300]);
    });
    it('shrink: an overflowing row takes the overflow from shrinkable children; a text ellipsizes to it', () => {
        const back = box('b', 100, 40), extra = box('x', 150, 40);
        const title = ui.Text({ key: 't', text: 'T'.repeat(100), style: { size: 20 }, shrink: 1 });   // FakeText: 1000 px
        const row = ui.Row({ key: 'r', width: 600, gap: 10, align: 'center' }).add(back, title, extra);
        lay(ui.Screen().add(row), 1000, 500);
        assert.strictEqual(title.frame.w, 600 - 100 - 150 - 20);
        assert.strictEqual(extra.frame.x + extra.frame.w, 600, 'the extra stays inside the row');
        assert.ok(title._lines.length === 1 && /…$/.test(title._lines[0]) && title._lines[0].length * 10 <= title.frame.w, title._lines[0]);
        // fits: no change; without shrink: the old overflow
        const t2 = ui.Text({ key: 't2', text: 'short', style: { size: 20 }, shrink: 1 });
        lay(ui.Screen().add(ui.Row({ key: 'r2', width: 600 }).add(box('b2', 100, 40), t2)), 1000, 500);
        assert.strictEqual(t2.frame.w, 50);
        const t3 = ui.Text({ key: 't3', text: 'T'.repeat(100), style: { size: 20 } });
        lay(ui.Screen().add(ui.Row({ key: 'r3', width: 600 }).add(box('b3', 100, 40), t3)), 1000, 500);
        assert.strictEqual(t3.frame.w, 1000);
    });
    it('min sizes and hidden children', () => {
        const hidden = box('h', 300, 300, { visible: false }), a = box('a', 10, 10, { minWidth: 88, minHeight: 88 });
        const col = ui.Column({ key: 'c', gap: 10 }).add(hidden, a);
        lay(ui.Screen().add(col), 1000, 500);
        assert.deepStrictEqual(fr(col), [0, 0, 88, 88]);
        assert.deepStrictEqual(fr(a), [0, 0, 88, 88]);
    });
});

describe('layout: stack, grid, scroll, text', () => {
    it('stack: fill takes the inner box, alignX / alignY place the others', () => {
        const fill = ui.Container({ key: 'f', fill: true }), br = box('br', 50, 20, { alignX: 'end', alignY: 'end' }), mid = box('m', 20, 20, { alignX: 'center', alignY: 'center' });
        const st = ui.Stack({ key: 's', width: 400, height: 200, padding: 10 }).add(fill, br, mid);
        lay(ui.Screen().add(st), 1000, 500);
        assert.deepStrictEqual(fr(fill), [10, 10, 380, 180]);
        assert.deepStrictEqual(fr(br), [340, 170, 50, 20]);
        assert.deepStrictEqual(fr(mid), [190, 90, 20, 20]);
    });
    it('the screen stacks children over the viewport', () => {
        const body = ui.Row({ key: 'b', fill: true });
        const s = lay(ui.Screen({ padding: [82, 22, 0, 108] }).add(body), 1920, 720);
        assert.deepStrictEqual(fr(body), [108, 82, 1790, 638]);
        assert.deepStrictEqual(fr(s.root), [0, 0, 1920, 720]);
    });
    it('grid: columns from the width, rows as needed', () => {
        const cells = [0, 1, 2, 3, 4].map(i => box('c' + i, undefined, 30));
        const g = ui.Grid({ key: 'g', width: 320, columns: 3, gap: 10 }).add(cells);
        lay(ui.Screen().add(g), 1000, 500);
        assert.deepStrictEqual(fr(cells[0]), [0, 0, 100, 30]);
        assert.deepStrictEqual(fr(cells[2]), [220, 0, 100, 30]);
        assert.deepStrictEqual(fr(cells[4]), [110, 40, 100, 30]);
        assert.deepStrictEqual(fr(g), [0, 0, 320, 70]);
    });
    it('scroll view: content wider than the box moves by the clamped offset', () => {
        const cards = [0, 1, 2, 3, 4].map(i => box('k' + i, 100, 50));
        const sv = ui.ScrollView({ key: 'sv', width: 250, gap: 10 }).add(cards);
        const s = lay(ui.Screen().add(sv), 1000, 500);
        assert.deepStrictEqual(fr(sv), [0, 0, 250, 50]);
        assert.strictEqual(sv.state.content, 540);
        assert.strictEqual(sv.state.max, 290);
        assert.strictEqual(ui.scrollBy(sv, 1000), true);
        s.layout();
        assert.strictEqual(sv.state.scroll, 290);
        assert.strictEqual(cards[4].frame.x, 440 - 290);
        assert.strictEqual(ui.scrollBy(sv, 10), false, 'already at the end');
        ui.scrollBy(sv, -50); s.layout();
        assert.strictEqual(cards[0].frame.x, -240);
    });
    it('text: natural width, ellipsis on one line, wrapping to maxLines', () => {
        const st = { size: 20, weight: 'regular' };          // 10 px per char, 25 px lines
        const one = ui.Text({ key: 't1', text: 'abcdefghij', style: st });
        const cut = ui.Text({ key: 't2', text: 'abcdefghijklmnop', style: st, width: 80 });
        const two = ui.Text({ key: 't3', text: 'aaa bbb ccc ddd eee', style: st, maxLines: 2, width: 80 });
        lay(ui.Screen().add(ui.Column({ key: 'c', width: 500 }).add(one, cut, two)), 1000, 500);
        assert.deepStrictEqual([one.frame.w, one.frame.h], [100, 25]);
        assert.deepStrictEqual(cut._lines, ['abcdefg…']);
        assert.deepStrictEqual(two._lines, ['aaa bbb', 'ccc ddd…']);
        assert.strictEqual(two.frame.h, 50);
    });
    it('a column narrows its text children to the inner width', () => {
        const t = ui.Text({ key: 't', text: 'x'.repeat(100), style: { size: 20, weight: 'regular' } });
        lay(ui.Screen().add(ui.Column({ key: 'c', width: 200, padding: [0, 10] }).add(t)), 1000, 500);
        assert.strictEqual(t.frame.w, 180);
        assert.ok(/…$/.test(t._lines[0]));
    });
});
