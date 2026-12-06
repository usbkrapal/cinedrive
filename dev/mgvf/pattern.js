// SPDX-License-Identifier: MIT
'use strict';
// Synthetic moving test pattern as I420 (development and test source only; our own drawing).
// Layout, in fractions of the frame height:
//   0.00-0.60  seven 75 % colour bars (grey, yellow, cyan, green, magenta, red, blue), SMPTE-like;
//              a black box at the top left with the frame counter in decimal (5x7 digit font)
//   0.60-0.68  reverse "castellation" bars (blue, black, magenta, black, cyan, black, grey)
//   0.68-0.86  bottom row: dark blue, 100 % white, purple, black, three PLUGE steps, black;
//              a white box moves left to right, 8 px a frame
//   0.86-1.00  the frame counter as 32 bits, MSB first, one block each: white 1, black 0
//              (machine-readable: decodeCounter() reads it back from RGBA)
// Works for any even size 16..2048 (tiny sizes simply lose detail).
const yuv = require('./yuv');

const BARS = [[191, 191, 191], [191, 191, 0], [0, 191, 191], [0, 191, 0], [191, 0, 191], [191, 0, 0], [0, 0, 191]];
const CASTLE = [[0, 0, 191], [16, 16, 16], [191, 0, 191], [16, 16, 16], [0, 191, 191], [16, 16, 16], [191, 191, 191]];
const BOTTOM = [[0, 33, 76], [255, 255, 255], [50, 0, 106], [16, 16, 16], [6, 6, 6], [16, 16, 16], [26, 26, 26], [16, 16, 16]];
const BAND = { bars: 0.60, castle: 0.68, bottom: 0.86 };
const BITS = 32;
// 5x7 digits, rows top-down, 5 bits a row (MSB = left)
const DIGITS = [
    [14, 17, 19, 21, 25, 17, 14], [4, 12, 4, 4, 4, 4, 14], [14, 17, 1, 2, 4, 8, 31], [31, 2, 4, 2, 1, 17, 14], [2, 6, 10, 18, 31, 2, 2],
    [31, 16, 30, 1, 1, 17, 14], [6, 8, 16, 30, 17, 17, 14], [31, 1, 2, 4, 8, 8, 8], [14, 17, 17, 14, 17, 17, 14], [14, 17, 17, 15, 1, 2, 12]
];

/** x range [x0, x1) of column i of n across width w */
function col(i, n, w) { return [Math.round(i * w / n), Math.round((i + 1) * w / n)]; }

class Pattern {
    /**
     * @param {number} w even @param {number} h even
     * @param {number} matrix 0 BT.601, 1 BT.709 @param {number} range 0 limited, 1 full
     */
    constructor(w, h, matrix, range) {
        this.w = w; this.h = h; this.matrix = matrix; this.range = range;
        this.cw = w >> 1; this.ch = h >> 1;
        this.ySize = w * h; this.cSize = this.cw * this.ch;
        this.bg = Buffer.alloc(this.ySize + 2 * this.cSize);
        this._background();
    }
    /** fills rect [x0,x1)x[y0,y1) (luma px) with an RGB colour; chroma by 2x2 block (block's top-left decides) */
    _fill(buf, x0, y0, x1, y1, c) {
        const w = this.w, cw = this.cw, YUV = yuv.rgbToYuv(c[0], c[1], c[2], this.matrix, this.range);
        x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(w, x1); y1 = Math.min(this.h, y1);
        if (x1 <= x0 || y1 <= y0) return;
        for (let y = y0; y < y1; y++) buf.fill(YUV[0], y * w + x0, y * w + x1);
        const cx0 = (x0 + 1) >> 1, cx1 = (x1 + 1) >> 1, cy0 = (y0 + 1) >> 1, cy1 = (y1 + 1) >> 1;
        for (let y = cy0; y < cy1; y++) {
            buf.fill(YUV[1], this.ySize + y * cw + cx0, this.ySize + y * cw + cx1);
            buf.fill(YUV[2], this.ySize + this.cSize + y * cw + cx0, this.ySize + this.cSize + y * cw + cx1);
        }
    }
    _background() {
        const w = this.w, h = this.h, yb = Math.round(h * BAND.bars), yc = Math.round(h * BAND.castle), yd = Math.round(h * BAND.bottom);
        BARS.forEach((c, i) => { const x = col(i, 7, w); this._fill(this.bg, x[0], 0, x[1], yb, c); });
        CASTLE.forEach((c, i) => { const x = col(i, 7, w); this._fill(this.bg, x[0], yb, x[1], yc, c); });
        BOTTOM.forEach((c, i) => { const x = col(i, 8, w); this._fill(this.bg, x[0], yc, x[1], yd, c); });
    }
    /**
     * Frame n of the pattern.
     * @param {number} n frame counter (u32) @param {Buffer} [out] frameSize bytes
     * @returns {Buffer}
     */
    frame(n, out) {
        n = n >>> 0;
        const w = this.w, h = this.h;
        out = out || Buffer.alloc(this.bg.length);
        this.bg.copy(out);
        const W = [255, 255, 255], B = [0, 0, 0];
        // moving box in the bottom row
        const yc = Math.round(h * BAND.castle), yd = Math.round(h * BAND.bottom), bs = Math.max(2, (yd - yc) & ~1);
        const span = Math.max(1, w - bs), bx = ((n * 8) % span) & ~1;
        this._fill(out, bx, yc, bx + bs, yc + bs, W);
        // counter bits
        for (let i = 0; i < BITS; i++) {
            const x = col(i, BITS, w), bit = (n >>> (BITS - 1 - i)) & 1;
            this._fill(out, x[0], yd, x[1], h, bit ? W : B);
        }
        // decimal counter, top left
        const s = String(n), px = Math.max(1, Math.floor(h / 90)), gw = 6 * px, pad = 2 * px;
        this._fill(out, 0, 0, pad * 2 + s.length * gw, pad * 2 + 7 * px, B);
        for (let k = 0; k < s.length; k++) {
            const d = DIGITS[s.charCodeAt(k) - 48];
            for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) {
                if (d[r] & (16 >> c)) this._fill(out, pad + k * gw + c * px, pad + r * px, pad + k * gw + (c + 1) * px, pad + (r + 1) * px, W);
            }
        }
        return out;
    }
}

/**
 * Reads the counter back from a sampler over the picture (normalised coordinates).
 * @param {function(number, number): number[]} sample (u, v in 0..1) -> [r, g, b]
 * @returns {number} the counter (u32)
 */
function decodeCounter(sample) {
    let n = 0;
    const v = (BAND.bottom + 1) / 2;
    for (let i = 0; i < BITS; i++) {
        const p = sample((i + 0.5) / BITS, v), lum = (p[0] + p[1] + p[2]) / 3;
        n = ((n << 1) | (lum > 128 ? 1 : 0)) >>> 0;
    }
    return n;
}
/** @param {Uint8Array} rgba @param {number} w @param {number} h */
function rgbaSampler(rgba, w, h) {
    return (u, v) => { const x = Math.min(w - 1, Math.floor(u * w)), y = Math.min(h - 1, Math.floor(v * h)), o = (y * w + x) * 4; return [rgba[o], rgba[o + 1], rgba[o + 2]]; };
}
/** Centre of bar i (0..6) in normalised coordinates, and its 75 % RGB colour. */
function barProbe(i) { return { u: (i + 0.5) / 7, v: BAND.bars / 2, rgb: BARS[i].slice() }; }

module.exports = { Pattern: Pattern, decodeCounter: decodeCounter, rgbaSampler: rgbaSampler, barProbe: barProbe, BARS: BARS, BAND: BAND, BITS: BITS };
