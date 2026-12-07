// SPDX-License-Identifier: MIT
'use strict';
// Draw-op writer for the mgu-render/1 FRAME payload (kit/renderd/PROTOCOL.md "Draw ops"): u32 op, then
// f32 coordinates in logical px and u32 colours 0xRRGGBBAA. Only the ops the scene needs are here;
// op 18 is the native/iterio picture form `x y w h r id` (not the kit recorder's upstream image form).
// Written from the protocol table (facts), not copied from the kit's record.js.

const OP = Object.freeze({ CLEAR: 1, RECT: 2, GRAD: 3, RRECT: 4, RSTROKE: 5, CARD: 6, ARC: 8, LINE: 9, GLYPHS: 11, CLIP: 13, NOCLIP: 14, QUAD: 15, ALPHA: 16, PICTURE: 18, VIDEO: 19 });

const colorCache = new Map();
/**
 * '#RGB', '#RRGGBB' or '#RRGGBBAA' (or a u32 0xRRGGBBAA) -> u32 0xRRGGBBAA.
 * @param {string|number} c
 * @returns {number}
 */
function color(c) {
    if (typeof c === 'number') return c >>> 0;
    let v = colorCache.get(c);
    if (v !== undefined) return v;
    const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(String(c));
    if (!m) throw new Error('bad colour ' + c);
    let h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (h.length === 6) h += 'ff';
    v = parseInt(h, 16) >>> 0;
    colorCache.set(c, v);
    return v;
}

class OpWriter {
    /** @param {number} [words] initial capacity in 32-bit words */
    constructor(words) {
        this._alloc(words || 1024);
        this.n = 0;
        /** @type {Set<number>} glyph atlas ids the ops use */
        this.atlases = new Set();
        /** @type {Set<number>} picture ids the ops use */
        this.pictures = new Set();
    }
    _alloc(words) {
        const buf = new ArrayBuffer(words * 4), old = this.u;
        this.u = new Uint32Array(buf);
        this.f = new Float32Array(buf);
        if (old) this.u.set(old.subarray(0, this.n));
    }
    _grow(k) {
        if (this.n + k <= this.u.length) return;
        let len = this.u.length * 2;
        while (len < this.n + k) len *= 2;
        this._alloc(len);
    }
    reset() { this.n = 0; this.atlases.clear(); this.pictures.clear(); return this; }
    /** @returns {Uint32Array} a view of the words written (valid until the next write) */
    words() { return this.u.subarray(0, this.n); }
    _f(v) { this.f[this.n++] = v; }
    _u(v) { this.u[this.n++] = v >>> 0; }

    clear(c) { this._grow(2); this._u(OP.CLEAR); this._u(color(c)); return this; }
    rect(x, y, w, h, c) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(6); this._u(OP.RECT); this._f(x); this._f(y); this._f(w); this._f(h); this._u(color(c));
        return this;
    }
    rrect(x, y, w, h, r, c) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(7); this._u(OP.RRECT); this._f(x); this._f(y); this._f(w); this._f(h); this._f(Math.min(r, w / 2, h / 2)); this._u(color(c));
        return this;
    }
    rstroke(x, y, w, h, r, lw, c) {
        if (!(w > 0 && h > 0 && lw > 0)) return this;
        this._grow(8); this._u(OP.RSTROKE); this._f(x); this._f(y); this._f(w); this._f(h); this._f(Math.min(r, w / 2, h / 2)); this._f(lw); this._u(color(c));
        return this;
    }
    /** Vertical gradient; stops [[t 0..1, colour], ...] */
    grad(x, y, w, h, stops) { return this._grad(OP.GRAD, x, y, w, h, 0, stops); }
    /** Rounded rect with a vertical gradient */
    card(x, y, w, h, r, stops) { return this._grad(OP.CARD, x, y, w, h, Math.min(r, w / 2, h / 2), stops); }
    _grad(op, x, y, w, h, r, stops) {
        if (!(w > 0 && h > 0) || !stops.length) return this;
        this._grow(7 + stops.length * 2);
        this._u(op); this._f(x); this._f(y); this._f(w); this._f(h);
        if (op === OP.CARD) this._f(r);
        this._u(stops.length);
        for (const s of stops) { this._f(s[0]); this._u(color(s[1])); }
        return this;
    }
    line(xa, ya, xb, yb, width, c) {
        this._grow(7); this._u(OP.LINE); this._f(xa); this._f(ya); this._f(xb); this._f(yb); this._f(width); this._u(color(c));
        return this;
    }
    /** Ring sector between radii r0 and r1, degrees clockwise from 12 o'clock, round caps. */
    arc(cx, cy, r0, r1, a0, a1, c) {
        this._grow(12); this._u(OP.ARC); this._f(cx); this._f(cy); this._f(r0); this._f(r1); this._f(a0); this._f(a1); this._u(color(c));
        this._u(1); this._u(0); this._f(0); this._f(0);        // flags: round caps, no colour ramp
        return this;
    }
    /** Convex quad with anti-aliased edges; p: [x0, y0, ... x3, y3]. */
    quad(p, c) {
        this._grow(10); this._u(OP.QUAD);
        for (let i = 0; i < 8; i++) this._f(p[i]);
        this._u(color(c));
        return this;
    }
    /**
     * One GLYPHS run: quads is a flat array of (x y w h u0 v0 u1 v1) per glyph, uv in atlas px.
     * @param {number} atlasId @param {string|number} c @param {number[]} quads
     */
    glyphs(atlasId, c, quads) {
        const k = quads.length / 8;
        if (!k) return this;
        this._grow(4 + quads.length);
        this._u(OP.GLYPHS); this._u(atlasId); this._u(color(c)); this._u(k);
        for (let i = 0; i < quads.length; i++) this._f(quads[i]);
        this.atlases.add(atlasId);
        return this;
    }
    clip(x, y, w, h) { this._grow(5); this._u(OP.CLIP); this._f(x); this._f(y); this._f(Math.max(0, w)); this._f(Math.max(0, h)); return this; }
    noclip() { this._grow(1); this._u(OP.NOCLIP); return this; }
    alpha(a) { this._grow(2); this._u(OP.ALPHA); this._f(a); return this; }
    /** Native picture (IMAGE message 10) id drawn over the rect, corner radius r (op 18, iterio/native form). */
    picture(x, y, w, h, r, id) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(7); this._u(OP.PICTURE); this._f(x); this._f(y); this._f(w); this._f(h); this._f(r || 0); this._u(id);
        this.pictures.add(id);
        return this;
    }
    /**
     * Video (op 19, PROTOCOL.md "Video"): the newest frame of video id (named by the VIDEO message) fitted
     * into the rect, aspect kept, corner radius r. Draws nothing inside a LAYER or before the first frame.
     */
    video(x, y, w, h, r, id) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(7); this._u(OP.VIDEO); this._f(x); this._f(y); this._f(w); this._f(h); this._f(r || 0); this._u(id);
        return this;
    }
    /** Appends recorded words and their resource sets. */
    append(words, atlases, pictures) {
        this._grow(words.length);
        this.u.set(words, this.n);
        this.n += words.length;
        if (atlases) atlases.forEach(a => this.atlases.add(a));
        if (pictures) pictures.forEach(p => this.pictures.add(p));
        return this;
    }
}

/** Fixed word counts per op (GRAD/CARD/GLYPHS are variable). */
const FIXED = { 1: 2, 2: 6, 4: 7, 5: 8, 8: 12, 9: 7, 13: 5, 14: 1, 15: 10, 16: 2, 18: 7, 19: 7 };
const NAMES = {};
Object.keys(OP).forEach(k => { NAMES[OP[k]] = k; });

/**
 * Decodes a FRAME payload into readable lines (tests, snapshots, debugging). Throws on an op it does
 * not know or a truncated op.
 * @param {Uint32Array} u
 * @returns {string[]}
 */
function disassemble(u) {
    const f = new Float32Array(u.buffer, u.byteOffset, u.length), out = [];
    const num = v => { const r = Math.round(v * 100) / 100; return String(r === 0 ? 0 : r); };
    const col = v => '#' + ('00000000' + (v >>> 0).toString(16)).slice(-8);
    let i = 0;
    while (i < u.length) {
        const op = u[i];
        let size = FIXED[op];
        if (op === OP.GRAD) size = 6 + 2 * u[i + 5];
        else if (op === OP.CARD) size = 7 + 2 * u[i + 6];
        else if (op === OP.GLYPHS) size = 4 + 8 * u[i + 3];
        if (!size || i + size > u.length) throw new Error('bad op ' + op + ' at word ' + i);
        const a = [];
        switch (op) {
        case OP.CLEAR: a.push(col(u[i + 1])); break;
        case OP.RECT: a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4]), col(u[i + 5])); break;
        case OP.RRECT: a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4]), 'r' + num(f[i + 5]), col(u[i + 6])); break;
        case OP.RSTROKE: a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4]), 'r' + num(f[i + 5]), 'lw' + num(f[i + 6]), col(u[i + 7])); break;
        case OP.GRAD: case OP.CARD: {
            const card = op === OP.CARD, k = u[i + (card ? 6 : 5)];
            a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4]));
            if (card) a.push('r' + num(f[i + 5]));
            for (let s = 0; s < k; s++) a.push(num(f[i + size - 2 * k + 2 * s]) + ':' + col(u[i + size - 2 * k + 2 * s + 1]));
            break;
        }
        case OP.LINE: a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4]), 'w' + num(f[i + 5]), col(u[i + 6])); break;
        case OP.ARC: for (let k = 1; k < 7; k++) a.push(num(f[i + k])); a.push(col(u[i + 7])); break;
        case OP.QUAD: for (let k = 1; k < 9; k++) a.push(num(f[i + k])); a.push(col(u[i + 9])); break;
        case OP.GLYPHS: {
            const k = u[i + 3];
            a.push('atlas=' + u[i + 1], col(u[i + 2]), 'n=' + k);
            const xs = [];
            for (let g = 0; g < k; g++) { const b = i + 4 + g * 8; xs.push(num(f[b]) + ',' + num(f[b + 1]) + ' ' + num(f[b + 2]) + 'x' + num(f[b + 3]) + '@' + num(f[b + 4]) + ',' + num(f[b + 5])); }
            a.push('[' + xs.join(' | ') + ']');
            break;
        }
        case OP.CLIP: a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4])); break;
        case OP.NOCLIP: break;
        case OP.ALPHA: a.push(num(f[i + 1])); break;
        case OP.VIDEO: a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4]), 'r' + num(f[i + 5]), 'id=' + u[i + 6]); break;
        case OP.PICTURE: a.push(num(f[i + 1]), num(f[i + 2]), num(f[i + 3]), num(f[i + 4]), 'r' + num(f[i + 5]), 'id=' + u[i + 6]); break;
        default: break;
        }
        out.push(NAMES[op] + (a.length ? ' ' + a.join(' ') : ''));
        i += size;
    }
    return out;
}

module.exports = { OP: OP, OpWriter: OpWriter, color: color, disassemble: disassemble };
