// SPDX-License-Identifier: MIT
'use strict';
// dev/emu_patches/video/frame_ops.js: op 19 tracking in FRAME payloads (placement, XF, CLIP, ALPHA),
// fitting (aspect kept, centred), holes (CLIP + CLEAR 0 strips) and the app's clip restored after them.
const assert = require('assert');
const { describe, it } = require('../run');
const ops = require('../../dev/emu_patches/video/frame_ops');
const mgvf = require('../../dev/mgvf/mgvf');

/** builds messages; ops as arrays of [op, ...args], args: numbers as f32 unless wrapped in u() */
function u(x) { return { u: x }; }
function message(type, words) {
    const b = Buffer.alloc(8 + words.length * 4);
    b.writeUInt32LE(type, 0); b.writeUInt32LE(words.length * 4, 4);
    words.forEach((w, i) => { if (typeof w === 'object') b.writeUInt32LE(w.u >>> 0, 8 + i * 4); else b.writeFloatLE(w, 8 + i * 4); });
    return b;
}
function frame(list) {
    const words = [];
    list.forEach(op => { words.push(u(op[0])); op.slice(1).forEach(a => words.push(a)); });
    return message(7, words);
}
function place(x, y, w, h, s, ox, oy) {
    const b = Buffer.alloc(36);
    b.writeUInt32LE(2, 0); b.writeUInt32LE(28, 4);
    b.writeInt32LE(x, 8); b.writeInt32LE(y, 12); b.writeInt32LE(w, 16); b.writeInt32LE(h, 20);
    b.writeFloatLE(s, 24); b.writeFloatLE(ox, 28); b.writeFloatLE(oy, 32);
    return b;
}
const show = message(3, [u(1)]);
const u8 = b => new Uint8Array(b.buffer, b.byteOffset, b.length);
/** decodes a FRAME message into [op, words...] lists (u32 words) */
function decode(m) {
    const b = Buffer.from(m.buffer, m.byteOffset, m.length), n = b.readUInt32LE(4) / 4, out = [];
    const dv = new DataView(m.buffer, m.byteOffset + 8, n * 4);
    let i = 0;
    while (i < n) { const c = ops.argCount(dv, i, n); out.push([b.readUInt32LE(8 + i * 4)].concat(Array.from({ length: c }, (x, k) => b.readUInt32LE(8 + (i + 1 + k) * 4)))); i += 1 + c; }
    return out;
}
const f32 = w => { const b = Buffer.alloc(4); b.writeUInt32LE(w, 0); return b.readFloatLE(0); };
/**
 * Independent model of the renderer's CLIP (gfx.c OP_CLIP): x*s+ox, w*s, x+w in float32, then
 * floor / ceil. Returns the scissor in device px relative to the placement.
 */
function rendererScissor(words, t) {
    const F = Math.fround, s = F(t.s), v = words.map(f32);
    const x = F(F(v[0] * s) + F(t.ox)), y = F(F(v[1] * s) + F(t.oy)), w = F(v[2] * s), h = F(v[3] * s);
    const sx = Math.floor(x), sy = Math.floor(y);
    return { x: sx, y: sy, w: Math.max(0, Math.ceil(F(x + w)) - sx), h: Math.max(0, Math.ceil(F(y + h)) - sy) };
}

function tracker(dims) { return new ops.Tracker({ dims: id => dims[id] || null }); }
function feed(t, msgs) { return t.filter(u8(Buffer.concat(msgs))); }

describe('frame_ops: op walking', () => {
    it('knows every op size of the protocol table', () => {
        const fr = frame([[1, u(0xff)], [2, 1, 2, 3, 4, u(5)], [3, 0, 0, 10, 10, u(2), 0, u(1), 1, u(2)], [4, 0, 0, 1, 1, 1, u(1)],
            [5, 0, 0, 1, 1, 1, 1, u(1)], [6, 0, 0, 1, 1, 1, u(1), 0, u(1)], [7, 0, 0, 1, 1, 1, u(1), 0, 1], [8, 0, 0, 0, 1, 0, 90, u(1), u(0), u(0), 0, 0],
            [9, 0, 0, 1, 1, 1, u(1)], [10, u(1), 0, 0, u(1), 1, 0, u(1), 0, 1, u(1)], [11, u(1), u(1), u(1), 0, 0, 1, 1, 0, 0, 1, 1],
            [12, u(1), 0, 0], [13, 0, 0, 1, 1], [14], [15, 0, 0, 1, 0, 1, 1, 0, 1, u(1)], [16, 0.5], [17, 1, 0, 0], [18, 0, 0, 1, 1, 0, u(3)], [19, 0, 0, 1, 1, 0, u(9)], [1, u(0)]]);
        const t = tracker({});
        feed(t, [place(0, 0, 100, 100, 1, 0, 0), message(13, [u(9)].concat([u(0)])), fr]);
        assert.strictEqual(t.unknownOp, null);
        assert.strictEqual(decode(u8(fr)).length, 20);
        assert.strictEqual(t.placements.length, 1);
    });
    it('stops at an unknown op and passes the frame unchanged', () => {
        const t = tracker({ 1: { w: 16, h: 16 } }), fr = frame([[99, 1, 2], [19, 0, 0, 10, 10, 0, u(1)]]);
        const out = feed(t, [place(0, 0, 100, 100, 1, 0, 0), u8(mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-a')), fr]);
        assert.strictEqual(t.unknownOp, 99);
        assert.strictEqual(t.placements.length, 0);
        assert.strictEqual(out.length, 36 + mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-a').length + fr.length);
    });
});

describe('frame_ops: placement and holes', () => {
    const video = u8(mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-cinedrive'));

    it('op 19 before the first frame: recorded, nothing changed (draws nothing)', () => {
        const t = tracker({}), fr = frame([[1, u(0x112233ff)], [19, 10, 10, 160, 90, 0, u(1)]]);
        const input = u8(Buffer.concat([place(0, 0, 400, 300, 1, 0, 0), show, Buffer.from(video), fr]));
        assert.strictEqual(t.filter(input), input);
        assert.strictEqual(t.shown, true);
        assert.strictEqual(t.placements.length, 1);
        assert.strictEqual(t.placements[0].fitted, null);
        assert.strictEqual(t.videos.get(1).path, '/dev/shm/mgu-video-cinedrive');
    });

    it('fits the picture (aspect kept, centred), maps logical -> screen px, punches one hole, then NOCLIP', () => {
        const t = tracker({ 1: { w: 1280, h: 720 } });
        // placement: screen x 100, y 50; scale 2, offset (10, 20)
        const out = feed(t, [place(100, 50, 1000, 600, 2, 10, 20), Buffer.from(video), frame([[1, u(0x000000ff)], [19, 0, 0, 200, 200, 0, u(1)], [2, 0, 0, 5, 5, u(0xffffffff)]])]);
        const p = t.placements[0];
        assert.deepStrictEqual(p.rect, { x: 110, y: 70, w: 400, h: 400 });
        assert.deepStrictEqual(p.fitted, { x: 110, y: 70 + (400 - 225) / 2, w: 400, h: 225 });
        assert.strictEqual(p.strips.length, 1);
        assert.deepStrictEqual(p.strips[0], { x: 110, y: 158, w: 400, h: 225 });   // rounded to device px (87.5 -> 88)
        // the rewritten frame: CLEAR, op 19, CLIP (logical px), CLEAR 0, NOCLIP, RECT (the app's op after 19)
        const last = out.subarray(out.length - (frame([[1, u(0)], [19, 0, 0, 200, 200, 0, u(1)], [2, 0, 0, 5, 5, u(0)]]).length + 32));
        const d = decode(last);
        assert.deepStrictEqual(d.map(x => x[0]), [1, 19, 13, 1, 14, 2]);
        // logical px whose scissor under the placement (s 2, offset 10, 20) is exactly the strip
        assert.deepStrictEqual(rendererScissor(d[2].slice(1), { s: 2, ox: 10, oy: 20 }), { x: 10, y: 108, w: 400, h: 225 });
        assert.deepStrictEqual(d[3], [1, 0]);
    });

    it('pillarbox for a narrow rect side', () => {
        const f = ops.fit({ x: 0, y: 0, w: 1000, h: 440 }, 1280, 720);
        assert.ok(Math.abs(f.w - 782.22) < 0.01 && Math.abs(f.h - 440) < 1e-6 && Math.abs(f.x - 108.89) < 0.01 && Math.abs(f.y) < 1e-6, JSON.stringify(f));
        const g = ops.fit({ x: 0, y: 0, w: 100, h: 400 }, 1280, 720);
        assert.strictEqual(g.w, 100); assert.ok(Math.abs(g.h - 56.25) < 1e-9);
    });

    it('rounded corners: stair strips inside the fitted rect, symmetric, covering the middle fully', () => {
        const st = ops.strips({ x: 0, y: 0, w: 100, h: 60 }, 10, null);
        assert.strictEqual(st.length, 21);
        const area = st.reduce((a, r) => a + r.w * r.h, 0), exact = 100 * 60 - (4 - Math.PI) * 100;
        assert.ok(Math.abs(area - exact) < 60, area + ' vs ' + exact);
        st.forEach(r => assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 100 && r.y + r.h <= 60));
        assert.deepStrictEqual(st[st.length - 1], { x: 0, y: 10, w: 100, h: 40 });
        assert.ok(st[0].x > 0 && st[0].x + st[0].w < 100);
        assert.strictEqual(ops.strips({ x: 0, y: 0, w: 10, h: 10 }, 0.4, null).length, 1);
    });

    it('large radii are capped (half the short side) and use thicker rows', () => {
        const st = ops.strips({ x: 0, y: 0, w: 2000, h: 1000 }, 5000, null);
        assert.ok(st.length <= 2 * 128 + 1, String(st.length));
    });

    it('clips to the app clip (under its own XF) and the surface, and restores the clip afterwards', () => {
        const t = tracker({ 1: { w: 16, h: 16 } });
        const fr = frame([[13, 0, 0, 50, 50], [17, 2, 0, 0], [19, 0, 0, 40, 40, 0, u(1)], [2, 0, 0, 1, 1, u(1)]]);
        const out = feed(t, [place(0, 0, 200, 200, 1, 0, 0), Buffer.from(video), fr]);
        const p = t.placements[0];
        assert.deepStrictEqual(p.rect, { x: 0, y: 0, w: 80, h: 80 });
        assert.deepStrictEqual(p.clip, { x: 0, y: 0, w: 50, h: 50 });
        assert.deepStrictEqual(p.strips, [{ x: 0, y: 0, w: 50, h: 50 }]);
        const d = decode(out.subarray(out.length - (fr.length + 4 * (7 + 4 + 5 + 4))));
        // CLIP, XF 2, op 19, hole (CLIP in logical px of XF 2: 25x25, CLEAR 0), XF back to the placement, CLIP again, XF 2, RECT
        assert.deepStrictEqual(d.map(x => x[0]), [13, 17, 19, 13, 1, 17, 13, 17, 2]);
        assert.deepStrictEqual(rendererScissor(d[3].slice(1), { s: 2, ox: 0, oy: 0 }), { x: 0, y: 0, w: 50, h: 50 });
        assert.deepStrictEqual(d[5].slice(1), [0, 0, 0]);
        assert.deepStrictEqual(d[6].slice(1).map(f32), [0, 0, 50, 50]);
        assert.deepStrictEqual(d[7].slice(1).map(f32), [2, 0, 0]);
    });

    it('nothing outside the surface: no hole', () => {
        const t = tracker({ 1: { w: 16, h: 16 } });
        const input = u8(Buffer.concat([place(0, 0, 100, 100, 1, 0, 0), Buffer.from(video), frame([[19, 200, 200, 50, 50, 0, u(1)]])]));
        assert.strictEqual(t.filter(input), input);
        assert.strictEqual(t.placements[0].fitted, null);
    });

    it('keeps ALPHA for the picture', () => {
        const t = tracker({ 1: { w: 16, h: 16 } });
        feed(t, [place(0, 0, 100, 100, 1, 0, 0), Buffer.from(video), frame([[16, 0.5], [19, 0, 0, 50, 50, 0, u(1)]])]);
        assert.strictEqual(t.placements[0].alpha, 0.5);
    });

    it('an op 19 for an unknown id draws nothing', () => {
        const t = tracker({ 2: { w: 16, h: 16 } });
        const input = u8(Buffer.concat([place(0, 0, 100, 100, 1, 0, 0), frame([[19, 0, 0, 50, 50, 0, u(2)]])]));
        assert.strictEqual(t.filter(input), input);
    });
});

describe('frame_ops: cut-out matches the strips at any scale', () => {
    const video = u8(mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-cinedrive'));
    it('scale 1.118, offset 84: every hole scissor equals its strip (no 1 px seam)', () => {
        let checked = 0;
        [[1.118, 84, 108], [1.106, 108, 97], [1.25, 97, 84], [0.9, 84, 108], [0.667, 13, 7], [1.5, 0.5, 0.25]].forEach(c => {
            const s = c[0], ox = c[1], oy = c[2];
            for (let X0 = 0; X0 < 60; X0 += 7) {
                for (let W = 20; W < 200; W += 37) {
                    const t = tracker({ 1: { w: 1280, h: 720 } });
                    const fr = frame([[19, X0, X0 / 2, W, W * 0.75, X0 % 3 ? 6 : 0, u(1)]]);
                    const out = feed(t, [place(0, 0, 1200, 700, s, ox, oy), Buffer.from(video), fr]);
                    const p = t.placements[0], tf = { s: Math.fround(s), ox: Math.fround(ox), oy: Math.fround(oy) };
                    if (!p.strips.length) continue;
                    const msg = out.subarray(out.length - (fr.length + 4 * (7 * p.strips.length + 1)));
                    const d = decode(msg).filter(x => x[0] === 13);
                    assert.strictEqual(d.length, p.strips.length);
                    d.forEach((x, k) => { assert.deepStrictEqual(rendererScissor(x.slice(1), tf), p.strips[k], JSON.stringify(c) + ' X0 ' + X0 + ' W ' + W); checked++; });
                }
            }
        });
        assert.ok(checked > 200, String(checked));
    });
    it('logicalSpan: exact for whole spans over a range of scales and offsets', () => {
        let bad = 0, n = 0;
        [1.118, 1.106, 1.25, 0.9, 0.333, 2.718, 7.5].forEach(s => [0, 84, 108.5, 97.25, -13].forEach(o => {
            for (let a0 = -20; a0 < 1900; a0 += 13) {
                for (let len = 1; len < 400; len += 41) {
                    const sp = ops.logicalSpan(a0, a0 + len, s, o), sc = ops.scissor(sp[0], 0, sp[1], 1, { s: s, ox: o, oy: 0 });
                    n++; if (sc.x !== a0 || sc.w !== len) bad++;
                }
            }
        }));
        assert.strictEqual(bad, 0, bad + ' of ' + n);
    });
    it('the app clip is taken as the renderer rounds it out (whole px strips)', () => {
        const t = tracker({ 1: { w: 16, h: 16 } });
        feed(t, [place(0, 0, 300, 300, 1.118, 84, 0), Buffer.from(video), frame([[13, 0.3, 0.3, 50.2, 50.2], [19, 0, 0, 100, 100, 0, u(1)]])]);
        const p = t.placements[0];
        p.strips.forEach(r => [r.x, r.y, r.w, r.h].forEach(v => assert.strictEqual(v, Math.round(v))));
        assert.deepStrictEqual(p.clip, ops.scissor(0.3, 0.3, 50.2, 50.2, { s: 1.118, ox: 84, oy: 0 }));
    });
});

describe('frame_ops: renderer limits', () => {
    const video = u8(mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-cinedrive'));
    it('XF with s >= 64 or a non-finite offset goes back to the placement transform', () => {
        [[64, 0, 0], [100, 0, 0], [2, Infinity, 0], [2, 0, NaN], [-1, 0, 0]].forEach(x => {
            const t = tracker({ 1: { w: 16, h: 16 } });
            feed(t, [place(0, 0, 400, 400, 1, 5, 5), Buffer.from(video), frame([[17, x[0], x[1], x[2]], [19, 0, 0, 40, 40, 0, u(1)]])]);
            assert.deepStrictEqual(t.placements[0].rect, { x: 5, y: 5, w: 40, h: 40 }, JSON.stringify(x));
        });
        assert.deepStrictEqual(ops.validXf(63.9, 1, 2), { s: 63.9, ox: 1, oy: 2 });
    });
    it('GRAD / CARD with more than 64 bands stops the op list (op 19 after it draws nothing)', () => {
        const bands = n => { const a = []; for (let k = 0; k < n; k++) a.push(0, u(0xffffffff)); return a; };
        [[3, 0, 0, 10, 10, u(65)].concat(bands(65)), [6, 0, 0, 10, 10, 2, u(65)].concat(bands(65))].forEach(g => {
            const t = tracker({ 1: { w: 16, h: 16 } });
            const input = u8(Buffer.concat([place(0, 0, 100, 100, 1, 0, 0), Buffer.from(video), frame([g, [19, 0, 0, 50, 50, 0, u(1)]])]));
            assert.strictEqual(t.filter(input), input);
            assert.strictEqual(t.unknownOp, g[0]);
            assert.strictEqual(t.placements.length, 0);
        });
        const ok = tracker({ 1: { w: 16, h: 16 } });
        feed(ok, [place(0, 0, 100, 100, 1, 0, 0), Buffer.from(video), frame([[3, 0, 0, 10, 10, u(64)].concat(bands(64)), [19, 0, 0, 50, 50, 0, u(1)]])]);
        assert.strictEqual(ok.placements.length, 1);
    });
});

describe('frame_ops: video lifetime', () => {
    it('DROP_VIDEO, a new PLACE size and HELLO drop videos; a move keeps them', () => {
        const t = tracker({});
        feed(t, [place(0, 0, 100, 100, 1, 0, 0), Buffer.from(mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-a')), Buffer.from(mgvf.encodeVideoMessage(2, '/dev/shm/mgu-video-b'))]);
        assert.strictEqual(t.videos.size, 2);
        feed(t, [Buffer.from(mgvf.encodeDropVideoMessage(2))]);
        assert.deepStrictEqual(Array.from(t.videos.keys()), [1]);
        feed(t, [place(50, 50, 100, 100, 1, 0, 0)]);
        assert.strictEqual(t.videos.size, 1, 'a move keeps videos');
        const v = t.version;
        feed(t, [place(50, 50, 120, 100, 1, 0, 0)]);
        assert.strictEqual(t.videos.size, 0, 'a new size drops videos');
        assert.ok(t.version > v);
        feed(t, [Buffer.from(mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-a')), message(1, [u(0x41)])]);
        assert.strictEqual(t.videos.size, 0);
        assert.strictEqual(t.place, null);
    });
    it('keeps the last FRAME for a redraw and rewrites it again with new sizes', () => {
        const dims = {}, t = tracker(dims), fr = frame([[19, 0, 0, 64, 64, 0, u(1)]]);
        feed(t, [place(0, 0, 100, 100, 1, 0, 0), Buffer.from(mgvf.encodeVideoMessage(1, '/dev/shm/mgu-video-a')), fr]);
        assert.deepStrictEqual(Buffer.from(t.lastFrame), fr);
        assert.strictEqual(t.rewrite(t.lastFrame), null);
        dims[1] = { w: 32, h: 16 };
        const again = t.rewrite(t.lastFrame);
        assert.ok(again && again.length > fr.length);
        assert.deepStrictEqual(t.placements[0].fitted, { x: 0, y: 16, w: 64, h: 32 });
    });
});
