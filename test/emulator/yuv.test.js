// SPDX-License-Identifier: MIT
'use strict';
// dev/mgvf/yuv.js: I420 -> RGB for both matrices and ranges on known pixels.
// Reference values: 8-bit YCbCr codes of the primaries/greys from the BT.601/BT.709 equations
// (limited: Y 16-235, C 16-240; full: 0-255), computed independently here as integers.
const assert = require('assert');
const { describe, it } = require('../run');
const yuv = require('../../dev/mgvf/yuv');

const near = (got, want, tol, what) => {
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(got[i] - want[i]) <= tol, what + ': got ' + got + ', want ' + want);
};

// [Y, Cb, Cr] -> [R, G, B]
const KNOWN = {
    'BT.709 limited': { m: 1, r: 0, px: [
        [[16, 128, 128], [0, 0, 0]], [[235, 128, 128], [255, 255, 255]], [[126, 128, 128], [128, 128, 128]],
        [[63, 102, 240], [255, 0, 0]], [[173, 42, 26], [0, 255, 0]], [[32, 240, 118], [0, 0, 255]],
        [[219, 16, 138], [255, 255, 0]], [[188, 154, 16], [0, 255, 255]], [[78, 214, 230], [255, 0, 255]]
    ] },
    'BT.601 limited': { m: 0, r: 0, px: [
        [[16, 128, 128], [0, 0, 0]], [[235, 128, 128], [255, 255, 255]],
        [[81, 90, 240], [255, 0, 0]], [[145, 54, 34], [0, 255, 0]], [[41, 240, 110], [0, 0, 255]],
        [[210, 16, 146], [255, 255, 0]], [[170, 166, 16], [0, 255, 255]], [[106, 202, 222], [255, 0, 255]]
    ] },
    'BT.601 full (JPEG)': { m: 0, r: 1, px: [
        [[0, 128, 128], [0, 0, 0]], [[255, 128, 128], [255, 255, 255]], [[128, 128, 128], [128, 128, 128]],
        [[76, 85, 255], [255, 0, 0]], [[150, 44, 21], [0, 255, 0]], [[29, 255, 107], [0, 0, 255]]
    ] },
    'BT.709 full': { m: 1, r: 1, px: [
        [[0, 128, 128], [0, 0, 0]], [[255, 128, 128], [255, 255, 255]],
        [[54, 99, 255], [255, 0, 0]], [[182, 30, 12], [0, 255, 0]], [[18, 255, 116], [0, 0, 255]]
    ] }
};

describe('yuv: known pixels', () => {
    Object.keys(KNOWN).forEach(name => {
        const k = KNOWN[name];
        it(name + ': yuvToRgb', () => {
            k.px.forEach(p => near(yuv.yuvToRgb(p[0][0], p[0][1], p[0][2], k.m, k.r), p[1], 2, name + ' ' + p[0]));
        });
        it(name + ': rgbToYuv gives the reference codes', () => {
            k.px.forEach(p => near(yuv.rgbToYuv(p[1][0], p[1][1], p[1][2], k.m, k.r), p[0], 1, name + ' ' + p[1]));
        });
    });
    it('the matrix matters: the same code is another colour in BT.601 and BT.709', () => {
        const a = yuv.yuvToRgb(63, 102, 240, 1, 0), b = yuv.yuvToRgb(63, 102, 240, 0, 0);
        near(a, [255, 0, 0], 2, '709');
        assert.ok(Math.abs(a[1] - b[1]) > 20 || Math.abs(a[0] - b[0]) > 20, 'BT.601 decode should differ: ' + b);
    });
    it('the range matters: limited black/white codes are grey in full range', () => {
        near(yuv.yuvToRgb(16, 128, 128, 1, 1), [16, 16, 16], 0, 'full 16');
        near(yuv.yuvToRgb(235, 128, 128, 1, 1), [235, 235, 235], 0, 'full 235');
    });
    it('clamps codes outside the limited range', () => {
        assert.deepStrictEqual(yuv.yuvToRgb(0, 128, 128, 1, 0), [0, 0, 0]);
        assert.deepStrictEqual(yuv.yuvToRgb(255, 128, 128, 1, 0), [255, 255, 255]);
    });
    it('round trip RGB -> YCbCr -> RGB stays within 3 for every matrix/range', () => {
        for (let m = 0; m < 2; m++) for (let r = 0; r < 2; r++) {
            for (let c = 0; c < 4096; c += 37) {
                const rgb = [(c * 7) & 255, (c * 13) & 255, (c * 29) & 255], y = yuv.rgbToYuv(rgb[0], rgb[1], rgb[2], m, r);
                near(yuv.yuvToRgb(y[0], y[1], y[2], m, r), rgb, 3, 'm' + m + ' r' + r + ' ' + rgb);
            }
        }
    });
});

describe('yuv: i420ToRgba', () => {
    it('uses one chroma sample per 2x2 block and matches yuvToRgb per pixel', () => {
        const w = 4, h = 4, f = Buffer.alloc(w * h * 3 / 2);
        for (let i = 0; i < w * h; i++) f[i] = 16 + i * 13;           // distinct luma
        f[16] = 90; f[17] = 200; f[18] = 128; f[19] = 16;             // U per block (TL, TR, BL, BR)
        f[20] = 240; f[21] = 60; f[22] = 128; f[23] = 200;            // V per block
        for (let m = 0; m < 2; m++) for (let r = 0; r < 2; r++) {
            const out = yuv.i420ToRgba(f, w, h, m, r);
            assert.strictEqual(out.length, w * h * 4);
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                const b = (y >> 1) * 2 + (x >> 1), o = (y * w + x) * 4;
                assert.deepStrictEqual([out[o], out[o + 1], out[o + 2], out[o + 3]], yuv.yuvToRgb(f[y * w + x], f[16 + b], f[20 + b], m, r).concat([255]), 'px ' + x + ',' + y);
            }
        }
    });
    it('writes into a given buffer', () => {
        const f = Buffer.alloc(16 * 16 * 3 / 2, 128), out = new Uint8Array(16 * 16 * 4);
        assert.strictEqual(yuv.i420ToRgba(f, 16, 16, 1, 0, out), out);
        assert.deepStrictEqual(Array.from(out.slice(0, 4)), yuv.yuvToRgb(128, 128, 128, 1, 0).concat([255]));
    });
});
