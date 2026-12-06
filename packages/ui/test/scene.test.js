// SPDX-License-Identifier: MIT
'use strict';
// Retained scene: per-node recordings, dirty propagation, clips, culling, hit testing, op encoding.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { FakeText } = require('./fake_text');

const t = ui.theme;
function build() {
    const scene = new ui.Scene({ text: new FakeText(), theme: t });
    const row = ui.ScrollView({ key: 'row', width: 500, gap: 20, padding: [8, 8] });
    for (let i = 0; i < 6; i++) row.add(ui.Button({ key: 'b' + i, label: 'B' + i, width: 140, variant: 'secondary' }, t));
    const root = ui.Screen({ key: 'root' }).add(ui.Column({ key: 'col', fill: true, background: t.colors.bg, gap: 10, padding: 20 }).add(
        ui.Text({ key: 'title', text: 'Title', style: t.type.section }), row));
    scene.setRoot(root);
    scene.setViewport(1920, 720);
    return scene;
}

describe('op writer', () => {
    it('encodes colours as 0xRRGGBBAA', () => {
        assert.strictEqual(ui.color('#278CFF'), 0x278cffff);
        assert.strictEqual(ui.color('#080A0ECC'), 0x080a0ecc);
        assert.strictEqual(ui.color('#fff'), 0xffffffff);
        assert.strictEqual(ui.color(0x12345678), 0x12345678);
        assert.throws(() => ui.color('red'), /bad colour/);
    });
    it('writes ops in the PROTOCOL.md layout and disassembles them', () => {
        const w = new ui.OpWriter(4);
        w.clear(0).rect(1, 2, 3, 4, '#ff0000').rrect(0, 0, 10, 10, 50, '#00ff00').picture(5, 6, 70, 80, 9, 42).glyphs(7, '#ffffff', [1, 2, 3, 4, 0, 0, 3, 4]).clip(0, 0, 9, 9).noclip().card(0, 0, 4, 4, 1, [[0, '#000'], [1, '#fff']]);
        const words = w.words();
        assert.strictEqual(words[0], ui.OP.CLEAR);
        assert.strictEqual(words[2], ui.OP.RECT);
        assert.deepStrictEqual(Array.from(w.pictures), [42]);
        assert.deepStrictEqual(Array.from(w.atlases), [7]);
        assert.deepStrictEqual(ui.disassemble(words), [
            'CLEAR #00000000', 'RECT 1 2 3 4 #ff0000ff', 'RRECT 0 0 10 10 r5 #00ff00ff', 'PICTURE 5 6 70 80 r9 id=42',
            'GLYPHS atlas=7 #ffffffff n=1 [1,2 3x4@0,0]', 'CLIP 0 0 9 9', 'NOCLIP', 'CARD 0 0 4 4 r1 0:#000000ff 1:#ffffffff']);
        assert.throws(() => ui.disassemble(new Uint32Array([99])), /bad op/);
    });
    it('skips empty shapes', () => {
        const w = new ui.OpWriter();
        w.rect(0, 0, 0, 10, '#fff').rrect(0, 0, 10, -1, 2, '#fff').picture(0, 0, 0, 0, 0, 1);
        assert.strictEqual(w.words().length, 0);
    });
});

describe('retained scene', () => {
    it('first frame records every node, an unchanged frame records none', () => {
        const s = build();
        const f1 = s.render();
        assert.ok(f1.recorded >= 10, 'recorded ' + f1.recorded);
        assert.strictEqual(s.dirty, false);
        const words1 = new Uint32Array(f1.words);
        const f2 = s.render();
        assert.strictEqual(f2.recorded, 0);
        assert.deepStrictEqual(Array.from(f2.words), Array.from(words1));
    });
    it('a focus move re-records at most 3 nodes (two buttons and the ring)', () => {
        const s = build(), fe = new ui.FocusEngine(s);
        s.render();
        fe.focus('b0');
        const a = s.render();
        assert.ok(a.recorded <= 3, 'focus on: ' + a.recorded);
        fe.move('right');
        assert.strictEqual(fe.currentKey, 'b1');
        const b = s.render();
        assert.ok(b.recorded <= 3, 'focus move: ' + b.recorded);
        assert.ok(ui.disassemble(b.words).some(l => /^RSTROKE .* lw4 #65b2ffff$/.test(l)), 'ring drawn in the focus colour, 4 px');
    });
    it('a paint-only change re-records one node; a text change re-lays out', () => {
        const s = build();
        s.render();
        s.find('col').set({ background: t.colors.surface });
        assert.strictEqual(s.needsLayout, false);
        assert.strictEqual(s.render().recorded, 1);
        s.find('title').set({ text: 'Longer title' });
        assert.strictEqual(s.needsLayout, true);
        assert.strictEqual(s.render().recorded, 1);
    });
    it('scroll views clip their children; nodes outside the clip are culled', () => {
        const s = build();
        const lines = ui.disassemble(s.render().words);
        const clip = lines.filter(l => /^CLIP/.test(l));
        assert.strictEqual(clip.length, 1);
        assert.ok(lines.indexOf('NOCLIP') > lines.indexOf(clip[0]));
        // 500 px wide: buttons 0..3 overlap the box (8 + 4 * 160 > 500), 4 and 5 are culled
        const rrects = lines.filter(l => /^RRECT/.test(l)).length;
        assert.strictEqual(rrects, 4);
        ui.scrollBy(s.find('row'), 10000);
        const after = ui.disassemble(s.render().words).filter(l => /^RRECT/.test(l)).length;
        assert.strictEqual(after, 4);
    });
    it('hit testing finds the button under a point, honouring the clip', () => {
        const s = build();
        s.render();
        const b1 = s.find('b1'), f = b1.frame;
        assert.strictEqual(s.hitTest(f.x + 5, f.y + 5), b1);
        assert.strictEqual(s.hitTest(1800, 5), null);
        const b5 = s.find('b5');
        assert.strictEqual(s.hitTest(b5.frame.x + 5, b5.frame.y + 5), null, 'outside the scroll view clip');
        assert.strictEqual(s.scrollAt(f.x + 5, f.y + 5), s.find('row'));
    });
    it('images draw their picture when the cache has it, a placeholder otherwise', () => {
        const loads = [];
        const cache = new ui.ImageCache({ loader: k => { loads.push(k); return k === 'ok' ? { w: 2, h: 2, rgba: Buffer.alloc(16, 255) } : null; } });
        const s = new ui.Scene({ text: new FakeText(), theme: t, images: cache });
        s.setRoot(ui.Screen().add(ui.Row({ key: 'r' }).add(ui.Image({ key: 'i1', picture: 'ok', width: 20, height: 30, radius: 4 }), ui.Image({ key: 'i2', picture: 'missing', width: 20, height: 30 }))));
        s.setViewport(100, 100);
        const f = s.render();
        assert.deepStrictEqual(Array.from(f.pictures), [1]);
        const lines = ui.disassemble(f.words);
        assert.ok(lines.indexOf('PICTURE 0 0 20 30 r4 id=1') >= 0);
        assert.ok(lines.some(l => /^RRECT 20 0 20 30/.test(l)), 'placeholder');
        s.render();
        assert.deepStrictEqual(loads, ['ok', 'missing'], 'a failed picture is not retried every frame');
    });
});
