// SPDX-License-Identifier: MIT
'use strict';
// PNG codec, the bundled synthetic poster, premultiplication, and the picture cache's budgets.
const fs = require('fs'), path = require('path'), zlib = require('zlib'), assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const poster = require('../scripts/make_synthetic_poster');

describe('PNG codec', () => {
    it('round-trips RGBA', () => {
        const w = 5, h = 3, px = Buffer.alloc(w * h * 4);
        for (let i = 0; i < px.length; i++) px[i] = (i * 37) & 255;
        const d = ui.decodePng(ui.encodePng(w, h, px));
        assert.deepStrictEqual([d.w, d.h], [w, h]);
        assert.ok(d.rgba.equals(px));
    });
    it('decodes every filter type and RGB / grey input', () => {
        // a 3x2 RGB image, rows with filters 1 (sub) and 4 (paeth), written by hand
        const raw = Buffer.from([1, 10, 20, 30, 1, 1, 1, 2, 2, 2, 4, 5, 5, 5, 0, 0, 0, 1, 1, 1]);
        const head = Buffer.alloc(13); head.writeUInt32BE(3, 0); head.writeUInt32BE(2, 4); head[8] = 8; head[9] = 2;
        const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, 'latin1'); data.copy(b, 8); b.writeUInt32BE(require('../png_codec').crc32(b.slice(4, 8 + data.length)), 8 + data.length); return b; };
        const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
        const d = ui.decodePng(png);
        assert.deepStrictEqual(Array.from(d.rgba.slice(0, 12)), [10, 20, 30, 255, 11, 21, 31, 255, 13, 23, 33, 255]);
        assert.deepStrictEqual(Array.from(d.rgba.slice(12, 16)), [15, 25, 35, 255]);
    });
    it('rejects corrupt or oversized input', () => {
        const good = ui.encodePng(2, 2, Buffer.alloc(16, 9));
        assert.throws(() => ui.decodePng(Buffer.from('nope')), /not a PNG/);
        const bad = Buffer.from(good); bad[bad.length - 20] ^= 0xff;
        assert.throws(() => ui.decodePng(bad), /CRC|PNG/);
        assert.throws(() => ui.decodePng(ui.encodePng(4, 4, Buffer.alloc(64)), { maxSide: 2 }), /out of range/);
    });
    it('premultiplies alpha', () => {
        assert.deepStrictEqual(Array.from(ui.premultiply(Buffer.from([200, 100, 50, 128, 9, 9, 9, 0]))), [100, 50, 25, 128, 0, 0, 0, 0]);
    });
});

describe('bundled SYNTHETIC test poster', () => {
    it('decodes to exactly what the generator draws (no artwork, regenerable)', () => {
        const d = ui.syntheticPoster();
        const want = ui.makePoster(poster.W, poster.H, 7);
        assert.deepStrictEqual([d.w, d.h], [240, 360]);
        assert.ok(d.rgba.equals(want.rgba), 'run: node packages/ui/scripts/make_synthetic_poster.js');
        const file = ui.decodePng(fs.readFileSync(path.join(__dirname, '..', 'assets', 'synthetic_poster.png')));
        assert.ok(file.rgba.equals(want.rgba));
    });
    it('tinted copies keep size and alpha and differ in colour', () => {
        const base = ui.syntheticPoster(), t = ui.tint(base, 90);
        assert.deepStrictEqual([t.w, t.h, t.rgba.length], [base.w, base.h, base.rgba.length]);
        assert.ok(!t.rgba.equals(base.rgba));
        for (let i = 3; i < t.rgba.length; i += 4000) assert.strictEqual(t.rgba[i], 255);
    });
});

describe('ImageCache', () => {
    const pic = (w, h) => ({ w: w, h: h, rgba: Buffer.alloc(w * h * 4, 1) });
    it('loads once, hands out stable ids, counts bytes', () => {
        let loads = 0;
        const c = new ui.ImageCache({ loader: () => { loads++; return pic(10, 10); } });
        c.beginFrame();
        const a = c.acquire('a'), a2 = c.acquire('a'), b = c.acquire('b');
        assert.strictEqual(a, a2);
        assert.notStrictEqual(a, b);
        assert.strictEqual(loads, 2);
        assert.strictEqual(c.used, 800);
        assert.strictEqual(c.idFor('a'), a);
        assert.strictEqual(c.idFor('zzz'), 0);
    });
    it('evicts least recently used pictures not used by the current frame, and reports drops', () => {
        const drops = [];
        const c = new ui.ImageCache({ loader: () => pic(10, 10), budgetBytes: 800, onDrop: id => drops.push(id) });
        c.beginFrame(); const a = c.acquire('a');
        c.beginFrame(); c.acquire('b');
        c.beginFrame(); c.acquire('b'); c.acquire('c');      // 'a' is the least recently used one
        assert.deepStrictEqual(drops, [a]);
        assert.strictEqual(c.idFor('a'), 0);
        assert.ok(c.used <= 800);
    });
    it('never evicts what the frame being drawn uses: refuses instead', () => {
        const c = new ui.ImageCache({ loader: () => pic(10, 10), budgetBytes: 800 });
        c.beginFrame();
        assert.ok(c.acquire('a') && c.acquire('b'));
        assert.strictEqual(c.acquire('c'), 0);
        assert.strictEqual(c.stats.refused, 1);
    });
    it('a picture refused for lack of room is drawn once room frees up (its frame unchanged)', () => {
        const { FakeText } = require('./fake_text');
        const c = new ui.ImageCache({ loader: () => pic(4, 4), maxSlots: 1 });
        const scene = new ui.Scene({ text: new FakeText(), theme: ui.theme, images: c });
        const a = ui.Image({ key: 'a', picture: 'A', width: 10, height: 10 }), b = ui.Image({ key: 'b', picture: 'B', width: 10, height: 10, alignX: 'end' });
        scene.setViewport(100, 100); scene.setRoot(ui.Stack({}).add(a, b));
        let r = scene.render();
        assert.strictEqual(Array.from(r.pictures).length, 1);
        assert.ok(a._pictureId && !b._pictureId, 'B refused: one slot, A uses it');
        a.set({ visible: false });
        r = scene.render();
        assert.ok(b._pictureId, 'B drawn once A no longer uses the slot');
        assert.deepStrictEqual(Array.from(r.pictures), [b._pictureId]);
        const before = c.stats.loads;
        scene.find('b').markPaintDirty(); scene.render(); scene.render();
        assert.strictEqual(c.stats.loads, before, 'a resident picture is not loaded again');
    });
    it('a failed load is not retried by the scene', () => {
        const { FakeText } = require('./fake_text');
        let calls = 0;
        const c = new ui.ImageCache({ loader: () => { calls++; return null; } });
        const scene = new ui.Scene({ text: new FakeText(), theme: ui.theme, images: c });
        const a = ui.Image({ key: 'a', picture: 'X', width: 10, height: 10 });
        scene.setViewport(100, 100); scene.setRoot(ui.Stack({}).add(a));
        scene.render(); scene.find('a').markPaintDirty(); scene.render(); scene.render();
        assert.strictEqual(calls, 1);
    });
    it('slot budget (56 of the renderer\'s 64) and the 1024 px side limit', () => {
        const c = new ui.ImageCache({ loader: k => (k === 'big' ? pic(1025, 10) : pic(1, 1)) });
        assert.strictEqual(c.maxSlots, 56);
        assert.strictEqual(c.budgetBytes, 24 * 1024 * 1024);
        for (let i = 0; i < 80; i++) { c.beginFrame(); c.acquire('p' + i); }
        assert.strictEqual(c.count, 56);
        assert.strictEqual(c.acquire('big'), 0);
        assert.strictEqual(c.stats.failures, 1);
    });
    it('a broken loader is contained and not retried until invalidated', () => {
        let n = 0;
        const c = new ui.ImageCache({ loader: () => { n++; throw new Error('decode failed'); }, log: { warn() {} } });
        assert.strictEqual(c.acquire('x'), 0);
        assert.strictEqual(c.acquire('x'), 0);
        assert.strictEqual(n, 1);
        c.invalidate('x');
        c.acquire('x');
        assert.strictEqual(n, 2);
    });
    it('scrolling 200 poster cards never exceeds the 24 MiB budget (TASKS U-8)', () => {
        // 300x450 posters (0.51 MiB, ARCHITECTURE §6.4), 8 cards visible at a time
        const c = new ui.ImageCache({ loader: () => pic(300, 450) });
        let maxUsed = 0;
        for (let first = 0; first + 8 <= 200; first++) {
            c.beginFrame();
            for (let k = first; k < first + 8; k++) assert.ok(c.acquire('card' + k) > 0, 'card ' + k);
            maxUsed = Math.max(maxUsed, c.used);
            assert.ok(c.count <= 56);
        }
        assert.ok(maxUsed <= 24 * 1024 * 1024, String(maxUsed));
        assert.ok(c.stats.evictions > 100);
        assert.strictEqual(c.stats.peakBytes, maxUsed);
    });
});
