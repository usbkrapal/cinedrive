// SPDX-License-Identifier: MIT
'use strict';
// YCbCr <-> RGB for MGVF frames (development tools only): BT.601 / BT.709 matrices, limited
// (16-235 / 16-240) and full (0-255) range, 8 bit. Used by the emulator page (served as a plain
// script: window.CinedriveYuv) and by Node (require). Formulas from ITU-R BT.601 / BT.709:
//   Y' = (Y - 16) / 219, Pb = (U - 128) / 224, Pr = (V - 128) / 224        (limited)
//   Y' = Y / 255,        Pb = (U - 128) / 255, Pr = (V - 128) / 255        (full)
//   R = Y' + 2(1-Kr) Pr;  B = Y' + 2(1-Kb) Pb;  G = (Y' - Kr R - Kb B) / Kg
// with Kr, Kb = 0.299, 0.114 (BT.601) or 0.2126, 0.0722 (BT.709).
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.CinedriveYuv = factory();
}(this, function () {
    const K = [{ r: 0.299, b: 0.114 }, { r: 0.2126, b: 0.0722 }];     // index = MGVF matrix word

    /**
     * Conversion coefficients for one matrix/range.
     * @param {number} matrix 0 BT.601, 1 BT.709 @param {number} range 0 limited, 1 full
     */
    function coeffs(matrix, range) {
        const k = K[matrix === 1 ? 1 : 0], kg = 1 - k.r - k.b;
        const full = range === 1;
        const ys = full ? 1 / 255 : 1 / 219, yo = full ? 0 : 16, cs = full ? 1 / 255 : 1 / 224;
        return {
            ys: ys * 255, yo: yo,
            rv: 2 * (1 - k.r) * cs * 255,
            gu: -(2 * k.b * (1 - k.b) / kg) * cs * 255,
            gv: -(2 * k.r * (1 - k.r) / kg) * cs * 255,
            bu: 2 * (1 - k.b) * cs * 255,
            kr: k.r, kb: k.b, kg: kg, full: full
        };
    }
    const clamp8 = v => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

    /**
     * One pixel YCbCr -> RGB (0..255 each).
     * @returns {number[]} [r, g, b]
     */
    function yuvToRgb(y, u, v, matrix, range) {
        const c = coeffs(matrix, range), yy = (y - c.yo) * c.ys, uu = u - 128, vv = v - 128;
        return [clamp8(yy + c.rv * vv), clamp8(yy + c.gu * uu + c.gv * vv), clamp8(yy + c.bu * uu)];
    }

    /**
     * One pixel RGB (0..255) -> YCbCr in the given matrix/range.
     * @returns {number[]} [y, u, v]
     */
    function rgbToYuv(r, g, b, matrix, range) {
        const c = coeffs(matrix, range);
        const R = r / 255, G = g / 255, B = b / 255;
        const Y = c.kr * R + c.kg * G + c.kb * B;
        const Pb = (B - Y) / (2 * (1 - c.kb)), Pr = (R - Y) / (2 * (1 - c.kr));
        if (c.full) return [clamp8(Y * 255), clamp8(128 + Pb * 255), clamp8(128 + Pr * 255)];
        return [clamp8(16 + Y * 219), clamp8(128 + Pb * 224), clamp8(128 + Pr * 224)];
    }

    /**
     * Converts a packed I420 frame (Y w*h, U and V (w/2)*(h/2)) to RGBA.
     * @param {Uint8Array} src frame bytes (Buffer works)
     * @param {number} w even @param {number} h even
     * @param {number} matrix @param {number} range
     * @param {Uint8Array|Uint8ClampedArray} [out] w*h*4 bytes (allocated when omitted)
     * @returns {Uint8Array|Uint8ClampedArray} out
     */
    function i420ToRgba(src, w, h, matrix, range, out) {
        out = out || new Uint8ClampedArray(w * h * 4);
        const c = coeffs(matrix, range), cw = w >> 1, uo = w * h, vo = uo + cw * (h >> 1);
        // lookup tables: luma and the chroma terms, so the inner loop has adds only
        const ly = new Float32Array(256), rv = new Float32Array(256), gu = new Float32Array(256), gv = new Float32Array(256), bu = new Float32Array(256);
        for (let i = 0; i < 256; i++) {
            ly[i] = (i - c.yo) * c.ys + 0.5;               // + 0.5: rounding by truncation below
            rv[i] = c.rv * (i - 128); gu[i] = c.gu * (i - 128); gv[i] = c.gv * (i - 128); bu[i] = c.bu * (i - 128);
        }
        for (let y = 0; y < h; y++) {
            const yrow = y * w, crow = (y >> 1) * cw;
            let o = yrow * 4;
            for (let x = 0; x < w; x++) {
                const L = ly[src[yrow + x]], ci = crow + (x >> 1), U = src[uo + ci], V = src[vo + ci];
                let r = L + rv[V], g = L + gu[U] + gv[V], b = L + bu[U];
                out[o] = r < 0 ? 0 : r > 255 ? 255 : r | 0;
                out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g | 0;
                out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b | 0;
                out[o + 3] = 255;
                o += 4;
            }
        }
        return out;
    }

    return { coeffs: coeffs, yuvToRgb: yuvToRgb, rgbToYuv: rgbToYuv, i420ToRgba: i420ToRgba };
}));
