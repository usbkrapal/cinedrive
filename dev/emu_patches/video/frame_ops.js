// SPDX-License-Identifier: MIT
'use strict';
// Emulator video support, the stream side (development only; runs in the emulator page as
// window.CinedriveFrameOps and in Node tests). Written from the protocol facts in
// docs/MGU_COMPATIBILITY.md §4.1-4.5 (framing, draw ops, VIDEO / DROP_VIDEO / op 19); no renderer
// code copied.
//
// The kit emulator draws the app with the car's draw engine compiled to WebAssembly, which ignores
// op 19. The tracker below watches the client->renderer messages the page feeds it:
//   PLACE (2)        placement; a new w or h drops every video (as the renderer does)
//   SHOW (3)         shown or not
//   VIDEO (13)       id -> /dev/shm/mgu-video-<name>        DROP_VIDEO (14)  id dropped
//   FRAME (7)        walks the op list, keeping XF (17), CLIP (13) / NOCLIP (14) and ALPHA (16) state,
//                    and records every op 19 `x y w h r id` as a placement in screen pixels.
// For each op 19 whose video has a frame (size known), it inserts right after the op a "hole":
// CLIP + CLEAR 0x00000000 strips covering the fitted picture (aspect kept, centred, corners rounded
// by one-pixel stairs), then restores the app's clip. The WebGL canvas is transparent there, so the
// video canvas placed UNDER it shows through, and whatever the app draws after op 19 (an OSD) is
// drawn over the hole: the painter's order of the car is kept. The video canvas draws the picture
// clipped to the same strips, so hole and picture match pixel for pixel.
// Not modelled: op 19 under ALPHA < 1 (the hole is fully clear; the picture is drawn with that
// alpha over the page background, not over the app's content), embed placement (X_MODE 2).
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.CinedriveFrameOps = factory();
}(this, function () {
    const T = { HELLO: 1, PLACE: 2, SHOW: 3, FRAME: 7, VIDEO: 13, DROP_VIDEO: 14 };
    const OP = { CLEAR: 1, GRAD: 3, CARD: 6, TRIS: 10, GLYPHS: 11, CLIP: 13, NOCLIP: 14, ALPHA: 16, XF: 17, VIDEO: 19 };
    // argument words per op (after the op word); -1: variable (computed below)
    const ARGS = [null, 1, 5, -1, 6, 7, -1, 8, 11, 6, -1, -1, 3, 4, 0, 9, 1, 3, 6, 6];
    const MAX_STRIP_ROWS = 128;     // rounded-corner rows per corner; bigger radii use thicker rows
    const MAX_BANDS = 64, MAX_PRIMS = 100000;
    const fr = Math.fround;

    /** XF (17) as the renderer takes it: 0 < s < 64 and finite offsets, else back to the placement's (null) */
    function validXf(s, ox, oy) { return s > 0 && s < 64 && isFinite(ox) && isFinite(oy) ? { s: s, ox: ox, oy: oy } : null; }

    /**
     * The renderer's scissor for CLIP x y w h (logical px) under transform t: float32 maths
     * (x*s+ox, w*s, x+w), then floor / ceil to whole device px.
     * @returns {{x:number,y:number,w:number,h:number}} device px (relative to the placement)
     */
    function scissor(x, y, w, h, t) {
        const s = fr(t.s), dx = fr(fr(fr(x) * s) + fr(t.ox)), dy = fr(fr(fr(y) * s) + fr(t.oy));
        const sx = Math.floor(dx), sy = Math.floor(dy);
        return { x: sx, y: sy, w: Math.max(0, Math.ceil(fr(dx + fr(fr(w) * s))) - sx), h: Math.max(0, Math.ceil(fr(dy + fr(fr(h) * s))) - sy) };
    }

    /**
     * Logical [start, length] (float32) whose scissor under scale s and offset o is exactly the device
     * span a0..a1 (whole px). The span is aimed a fraction of a pixel inside, then checked with the
     * renderer's float32 maths, so float error cannot widen the cut-out past the video canvas's strip.
     */
    function logicalSpan(a0, a1, s, o) {
        s = fr(s); o = fr(o);
        const hits = (l, n) => { const d = fr(fr(l * s) + o); return Math.floor(d) === a0 && Math.ceil(fr(d + fr(n * s))) === a1; };
        const insets = [0.25, 0.125, 0.375, 0.0625, 0.4375];
        for (let k = 0; k < insets.length; k++) {
            const l = fr((a0 + insets[k] - o) / s), n = fr((a1 - a0 - 2 * insets[k]) / s);
            if (hits(l, n)) return [l, n];
        }
        return [fr((a0 + 0.25 - o) / s), fr((a1 - a0 - 0.5) / s)];   // past float precision (|px| > 2^22): best effort
    }

    /** number of argument words of the op at word index i, or -1 when unknown / truncated */
    function argCount(dv, i, nwords) {
        const op = dv.getUint32(i * 4, true);
        if (op < 1 || op >= ARGS.length) return -1;
        const a = ARGS[op];
        if (a >= 0) return a;
        const at = k => (i + k < nwords ? dv.getUint32((i + k) * 4, true) : -1);
        // the renderer stops the whole op list past these counts (64 bands, 100000 triangles / glyphs)
        if (op === OP.GRAD) { const n = at(5); return n < 0 || n > MAX_BANDS ? -1 : 5 + 2 * n; }
        if (op === OP.CARD) { const n = at(6); return n < 0 || n > MAX_BANDS ? -1 : 6 + 2 * n; }
        if (op === OP.TRIS) { const n = at(1); return n < 0 || n > MAX_PRIMS ? -1 : 1 + 9 * n; }
        if (op === OP.GLYPHS) { const n = at(3); return n < 0 || n > MAX_PRIMS ? -1 : 3 + 8 * n; }
        return -1;
    }

    /** {x, y, w, h} intersection, or null when empty */
    function intersect(a, b) {
        if (!a) return b; if (!b) return a;
        const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
        return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
    }

    /**
     * The picture's rect: vw x vh fitted into r (aspect kept, centred).
     * @returns {{x:number,y:number,w:number,h:number}}
     */
    function fit(r, vw, vh) {
        const s = Math.min(r.w / vw, r.h / vh), w = vw * s, h = vh * s;
        return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w: w, h: h };
    }

    /**
     * Integer device-pixel strips covering a rounded rect (stairs at the corners), clipped.
     * @param {{x:number,y:number,w:number,h:number}} f fitted picture (device px)
     * @param {number} radius device px
     * @param {{x:number,y:number,w:number,h:number}|null} clip device px
     * @returns {Array<{x:number,y:number,w:number,h:number}>}
     */
    function strips(f, radius, clip) {
        const X0 = Math.round(f.x), X1 = Math.round(f.x + f.w), Y0 = Math.round(f.y), Y1 = Math.round(f.y + f.h);
        const out = [], add = r => { const c = intersect(r, clip); if (c) out.push(c); };
        if (X1 <= X0 || Y1 <= Y0) return out;
        const rd = Math.min(radius > 0 ? radius : 0, (X1 - X0) / 2, (Y1 - Y0) / 2);
        if (rd < 1) { add({ x: X0, y: Y0, w: X1 - X0, h: Y1 - Y0 }); return out; }
        const R = Math.ceil(rd), step = Math.max(1, Math.ceil(R / MAX_STRIP_ROWS));
        for (let i = 0; i < R; i += step) {
            const hgt = Math.min(step, R - i), dy = rd - (i + hgt / 2);
            const ins = Math.round(rd - Math.sqrt(Math.max(0, rd * rd - dy * dy)));
            add({ x: X0 + ins, y: Y0 + i, w: X1 - X0 - 2 * ins, h: hgt });
            add({ x: X0 + ins, y: Y1 - i - hgt, w: X1 - X0 - 2 * ins, h: hgt });
        }
        if (Y1 - Y0 - 2 * R > 0) add({ x: X0, y: Y0 + R, w: X1 - X0, h: Y1 - Y0 - 2 * R });
        return out;
    }

    class Tracker {
        /**
         * @param {{dims?: function(number): ({w:number,h:number}|null)}} [opts] dims(id): the video's
         *   frame size once a frame was read (null before: op 19 draws nothing then).
         */
        constructor(opts) {
            this.dims = (opts && opts.dims) || (() => null);
            this.reset();
        }
        reset() {
            this.place = null;          // {x, y, w, h, s, ox, oy}
            this.shown = false;
            this.videos = new Map();    // id -> {path}
            this.lastFrame = null;      // the last FRAME message as received (Uint8Array copy)
            this.placements = [];       // the last FRAME's op 19s: {id, rect, fitted, strips, alpha, ...} (screen px)
            this.unknownOp = null;      // op number that stopped the last walk, if any
            this.version = 0;           // bumps when videos change (the page redraws)
        }
        /**
         * Watches one chunk of whole messages; returns the bytes to feed the renderer (FRAMEs with holes).
         * @param {Uint8Array} u8 @returns {Uint8Array}
         */
        filter(u8) {
            const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), parts = [];
            let o = 0, from = 0, changed = false;
            while (o + 8 <= u8.length) {
                const type = dv.getUint32(o, true), len = dv.getUint32(o + 4, true);
                if (o + 8 + len > u8.length) break;
                const p = new DataView(u8.buffer, u8.byteOffset + o + 8, len);
                let rep = null;
                if (type === T.HELLO) { this.reset(); }
                else if (type === T.PLACE && len >= 28) this._place(p);
                else if (type === T.SHOW && len >= 4) this.shown = p.getUint32(0, true) !== 0;
                else if (type === T.VIDEO && len >= 8) { this.videos.set(p.getUint32(0, true), { path: videoPath(u8, o + 12, len - 4) }); this.version++; }
                else if (type === T.DROP_VIDEO && len >= 4) { this.videos.delete(p.getUint32(0, true)); this.version++; }
                else if (type === T.FRAME) {
                    this.lastFrame = u8.slice(o, o + 8 + len);
                    rep = this.rewrite(this.lastFrame);
                }
                if (rep) {
                    parts.push(u8.subarray(from, o), rep);
                    from = o + 8 + len; changed = true;
                }
                o += 8 + len;
            }
            if (!changed) return u8;
            parts.push(u8.subarray(from));
            return concat(parts);
        }
        _place(p) {
            const pl = { x: p.getInt32(0, true), y: p.getInt32(4, true), w: p.getInt32(8, true), h: p.getInt32(12, true), s: p.getFloat32(16, true), ox: p.getFloat32(20, true), oy: p.getFloat32(24, true) };
            if (this.place && (pl.w !== this.place.w || pl.h !== this.place.h) && this.videos.size) { this.videos.clear(); this.version++; }
            this.place = pl;
        }
        /**
         * Walks a whole FRAME message; records op 19 placements; returns a new message with holes, or null
         * when nothing needs to change.
         * @param {Uint8Array} msg whole FRAME message (8-byte header + payload)
         * @returns {Uint8Array|null}
         */
        rewrite(msg) {
            const pl = this.place, len = msg.length - 8, nwords = len >> 2;
            const dv = new DataView(msg.buffer, msg.byteOffset + 8, len);
            const f = i => dv.getFloat32(i * 4, true), u = i => dv.getUint32(i * 4, true);
            this.placements = []; this.unknownOp = null;
            let xf = null, clip = null, alpha = 1;           // xf null: the placement's; clip: {words, xf}
            const inserts = [];                              // {at: word index after op 19, words: number[] (u32 bits)}
            let i = 0;
            while (i < nwords) {
                const n = argCount(dv, i, nwords), op = u(i);
                if (n < 0 || i + 1 + n > nwords) { this.unknownOp = op; break; }
                if (op === OP.XF) xf = validXf(f(i + 1), f(i + 2), f(i + 3));
                else if (op === OP.CLIP) clip = { words: [u(i + 1), u(i + 2), u(i + 3), u(i + 4)], xf: xf };
                else if (op === OP.NOCLIP) clip = null;
                else if (op === OP.ALPHA) alpha = f(i + 1);
                else if (op === OP.VIDEO && pl) {
                    const id = u(i + 6), d = this.videos.has(id) ? this.dims(id) : null;
                    const t = xf || { s: pl.s, ox: pl.ox, oy: pl.oy };
                    const dev = (x, y, w, h) => ({ x: x * t.s + t.ox, y: y * t.s + t.oy, w: w * t.s, h: h * t.s });
                    const rect = dev(f(i + 1), f(i + 2), f(i + 3), f(i + 4));
                    let dclip = { x: 0, y: 0, w: pl.w, h: pl.h };
                    if (clip) {
                        // the app's clip as the renderer's scissor (whole device px), so strips cut by it stay whole
                        const ct = clip.xf || { s: pl.s, ox: pl.ox, oy: pl.oy }, cw = new DataView(new Uint32Array(clip.words).buffer);
                        dclip = intersect(dclip, scissor(cw.getFloat32(0, true), cw.getFloat32(4, true), cw.getFloat32(8, true), cw.getFloat32(12, true), ct));
                    }
                    const plc = { id: id, rect: shift(rect, pl), radius: Math.max(0, f(i + 5)) * t.s, alpha: alpha, clip: dclip ? shift(dclip, pl) : null, fitted: null, strips: [] };
                    if (d && dclip) {
                        const ft = fit(rect, d.w, d.h), st = strips(ft, plc.radius, dclip);
                        if (st.length) {
                            plc.fitted = shift(ft, pl); plc.strips = st.map(r => shift(r, pl));
                            inserts.push({ at: i + 7, words: holeWords(st, t, clip, xf) });
                        }
                    }
                    this.placements.push(plc);
                }
                i += 1 + n;
            }
            if (!inserts.length) return null;
            const extra = inserts.reduce((a, x) => a + x.words.length, 0), out = new Uint8Array(msg.length + extra * 4);
            const odv = new DataView(out.buffer);
            out.set(msg.subarray(0, 8)); odv.setUint32(4, len + extra * 4, true);
            let src = 0, dst = 8;
            for (const ins of inserts) {
                out.set(msg.subarray(8 + src * 4, 8 + ins.at * 4), dst); dst += (ins.at - src) * 4; src = ins.at;
                for (const w of ins.words) { odv.setUint32(dst, w >>> 0, true); dst += 4; }
            }
            out.set(msg.subarray(8 + src * 4), dst);
            return out;
        }
    }

    function shift(r, pl) { return { x: r.x + pl.x, y: r.y + pl.y, w: r.w, h: r.h }; }
    function fbits(x) { const b = new DataView(new ArrayBuffer(4)); b.setFloat32(0, x, true); return b.getUint32(0, true); }
    function xfWords(x) { return x ? [OP.XF, fbits(x.s), fbits(x.ox), fbits(x.oy)] : [OP.XF, 0, 0, 0]; }
    /**
     * CLIP + CLEAR 0 per strip (whole device px back to logical px under transform t, chosen so the
     * renderer's scissor is exactly the strip), then the app's clip again.
     */
    function holeWords(st, t, clip, xf) {
        const w = [];
        for (const r of st) {
            const sx = logicalSpan(r.x, r.x + r.w, t.s, t.ox), sy = logicalSpan(r.y, r.y + r.h, t.s, t.oy);
            w.push(OP.CLIP, fbits(sx[0]), fbits(sy[0]), fbits(sx[1]), fbits(sy[1]), OP.CLEAR, 0);
        }
        if (!clip) w.push(OP.NOCLIP);
        else if (sameXf(clip.xf, xf)) w.push(OP.CLIP, clip.words[0], clip.words[1], clip.words[2], clip.words[3]);
        else w.push.apply(w, xfWords(clip.xf).concat([OP.CLIP, clip.words[0], clip.words[1], clip.words[2], clip.words[3]], xfWords(xf)));
        return w;
    }
    function sameXf(a, b) { return a === b || (!!a && !!b && a.s === b.s && a.ox === b.ox && a.oy === b.oy); }
    function videoPath(u8, at, n) {
        let s = '';
        for (let k = 0; k < n && u8[at + k]; k++) s += String.fromCharCode(u8[at + k]);
        try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
    }
    function concat(parts) {
        const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    }

    return { Tracker: Tracker, fit: fit, strips: strips, intersect: intersect, argCount: argCount, scissor: scissor, logicalSpan: logicalSpan, validXf: validXf, OP: OP, T: T };
}));
