// SPDX-License-Identifier: MIT
'use strict';
// TEST-ONLY baseline JPEG encoder: makes synthetic FIXTURE JPEGs with the features the decoder must
// handle (grayscale, 4:4:4 and 4:2:0, restart intervals, Huffman codes longer than 9 bits) and
// hostile variants (a progressive SOF2 header, truncation). Written for these tests from T.81
// (forward DCT, quantisation with the Annex K.1 luminance/chrominance tables scaled by quality,
// canonical Huffman codes from code-length counts). Not used by Core.
//
//   encodeJpeg(rgba, w, h, {quality = 90, gray = false, subsample = true, restart = 0, sof = 0xc0})

const { ZIGZAG } = require('../jpeg_decoder');

const QL = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const QC = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99]
    .concat(new Array(32).fill(99));

const COS = new Float64Array(64);
for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) COS[x * 8 + u] = (u === 0 ? Math.SQRT1_2 : 1) / 2 * Math.cos((2 * x + 1) * u * Math.PI / 16);

function scaleQ(base, quality) {
    const s = quality < 50 ? 5000 / quality : 200 - 2 * quality;
    return base.map(v => Math.max(1, Math.min(255, Math.floor((v * s + 50) / 100))));
}

/** Canonical codes from {counts[16], values}: symbol -> [code, length] */
function codes(counts, values) {
    const out = {};
    let code = 0, k = 0;
    for (let len = 1; len <= 16; len++) {
        for (let i = 0; i < counts[len - 1]; i++) out[values[k++]] = [code++, len];
        code <<= 1;
    }
    return out;
}

// DC: 12 symbols of length 4. AC: EOB and ZRL length 2, then 64 symbols length 8, 96 of length 12.
const DC_COUNTS = [0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const DC_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_VALUES = [0x00, 0xf0];
for (let s = 1; s <= 10; s++) for (let r = 0; r <= 15; r++) AC_VALUES.push((r << 4) | s);
const AC_COUNTS = [0, 2, 0, 0, 0, 0, 0, 64, 0, 0, 0, 96, 0, 0, 0, 0];
const DC_CODES = codes(DC_COUNTS, DC_VALUES), AC_CODES = codes(AC_COUNTS, AC_VALUES);

function encodeJpeg(rgba, w, h, opts) {
    const o = Object.assign({ quality: 90, gray: false, subsample: true, restart: 0, sof: 0xc0 }, opts || {});
    const ncomp = o.gray ? 1 : 3;
    const hs = !o.gray && o.subsample ? 2 : 1;
    const mcuW = 8 * hs, mcuH = 8 * hs;
    const mx = Math.ceil(w / mcuW), my = Math.ceil(h / mcuH);
    const PW = mx * mcuW, PH = my * mcuH;
    const planes = [new Float64Array(PW * PH), new Float64Array(PW * PH), new Float64Array(PW * PH)];
    for (let y = 0; y < PH; y++) {
        for (let x = 0; x < PW; x++) {
            const sx = Math.min(w - 1, x), sy = Math.min(h - 1, y), i = (sy * w + sx) * 4;
            const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
            planes[0][y * PW + x] = 0.299 * r + 0.587 * g + 0.114 * b;
            planes[1][y * PW + x] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
            planes[2][y * PW + x] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
        }
    }
    const qY = scaleQ(QL, o.quality), qC = scaleQ(QC, o.quality);
    const out = [];
    let acc = 0, nbits = 0;
    const byte = b => { out.push(b); if (b === 0xff) out.push(0); };
    const put = (code, len) => {
        for (let i = len - 1; i >= 0; i--) {
            acc = (acc << 1) | ((code >> i) & 1);
            if (++nbits === 8) { byte(acc); acc = 0; nbits = 0; }
        }
    };
    const flush = () => { while (nbits) put(1, 1); };
    const sizeOf = v => { let a = Math.abs(v), s = 0; while (a) { s++; a >>= 1; } return s; };
    const pred = [0, 0, 0];
    const blk = new Float64Array(64);

    function block(ci, bx, by, sub) {
        const P = planes[ci], q = ci === 0 ? qY : qC;
        for (let v = 0; v < 8; v++) {
            for (let u = 0; u < 8; u++) {
                let sum = 0;
                for (let y = 0; y < 8; y++) {
                    for (let x = 0; x < 8; x++) {
                        let px;
                        if (sub) {
                            const X = (bx * 8 + x) * 2, Y = (by * 8 + y) * 2;
                            px = (P[Y * PW + X] + P[Y * PW + X + 1] + P[(Y + 1) * PW + X] + P[(Y + 1) * PW + X + 1]) / 4;
                        } else px = P[(by * 8 + y) * PW + bx * 8 + x];
                        sum += COS[y * 8 + v] * COS[x * 8 + u] * (px - 128);
                    }
                }
                blk[v * 8 + u] = Math.round(sum / q[v * 8 + u]);
            }
        }
        const diff = blk[0] - pred[ci];
        pred[ci] = blk[0];
        const s = sizeOf(diff);
        put(DC_CODES[s][0], DC_CODES[s][1]);
        if (s) put(diff < 0 ? diff + (1 << s) - 1 : diff, s);
        let run = 0;
        for (let k = 1; k < 64; k++) {
            const val = blk[ZIGZAG[k]];
            if (val === 0) { run++; continue; }
            while (run > 15) { put(AC_CODES[0xf0][0], AC_CODES[0xf0][1]); run -= 16; }
            const sz = Math.min(10, sizeOf(val));
            const c = AC_CODES[(run << 4) | sz];
            put(c[0], c[1]);
            put(val < 0 ? val + (1 << sz) - 1 : val, sz);
            run = 0;
        }
        if (run) put(AC_CODES[0][0], AC_CODES[0][1]);
    }

    let n = 0, rst = 0;
    for (let by = 0; by < my; by++) {
        for (let bx = 0; bx < mx; bx++) {
            if (o.restart && n > 0 && n % o.restart === 0) {
                flush();
                out.push(0xff, 0xd0 + (rst++ & 7));
                pred[0] = pred[1] = pred[2] = 0;
            }
            for (let v = 0; v < hs; v++) for (let u = 0; u < hs; u++) block(0, bx * hs + u, by * hs + v, false);
            if (ncomp === 3) { block(1, bx, by, hs === 2); block(2, bx, by, hs === 2); }
            n++;
        }
    }
    flush();

    const seg = (m, body) => { const len = body.length + 2; return [0xff, m, len >> 8, len & 255].concat(body); };
    const dqt = t => [t === qY ? 0 : 1].concat(Array.from(ZIGZAG).map(z => t[z]));
    let head = [0xff, 0xd8];
    head = head.concat(seg(0xdb, dqt(qY).concat(ncomp === 3 ? dqt(qC) : [])));
    const sof = [8, h >> 8, h & 255, w >> 8, w & 255, ncomp, 1, (hs << 4) | hs, 0];
    if (ncomp === 3) sof.push(2, 0x11, 1, 3, 0x11, 1);
    head = head.concat(seg(o.sof, sof));
    head = head.concat(seg(0xc4, [0x00].concat(DC_COUNTS, DC_VALUES)));
    head = head.concat(seg(0xc4, [0x10].concat(AC_COUNTS, AC_VALUES)));
    if (o.restart) head = head.concat(seg(0xdd, [o.restart >> 8, o.restart & 255]));
    const sos = [ncomp, 1, 0x00];
    if (ncomp === 3) sos.push(2, 0x00, 3, 0x00);
    sos.push(0, 63, 0);
    head = head.concat(seg(0xda, sos));
    return Buffer.concat([Buffer.from(head), Buffer.from(out), Buffer.from([0xff, 0xd9])]);
}

module.exports = { encodeJpeg: encodeJpeg };
