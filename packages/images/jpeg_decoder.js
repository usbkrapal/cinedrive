// SPDX-License-Identifier: MIT
'use strict';
// Baseline and progressive JPEG decoder in plain JavaScript for Core's image.get (ADR-0025,
// ARCHITECTURE §6.4). Written for CINEDRIVE from the JPEG standard (ITU-T T.81 / ISO 10918-1:
// markers, Huffman decoding F.2.2, progressive decoding G.1.2 / G.2 (spectral selection and
// successive approximation, EOB runs), dequantisation, the 8x8 inverse DCT A.3.3) and the JFIF colour
// transform; no third-party code. Untrusted input (bytes from the network):
//   - every read is bounds-checked; malformed data throws err.code 'EJPEG' (never a hang: all loops
//     are bounded by the declared image size, which is capped before any allocation, and by the
//     number of scans, at most maxScans (64));
//   - caps: maxSide (default 8192) per side and maxPixels (default 9 000 000) before allocating;
//     progressive pictures keep every coefficient until the last scan (2 bytes per sample), so they
//     have a lower cap, maxProgressivePixels (default 4 000 000: TMDB's w1280 poster is 2.46 Mpx);
//   - supported: baseline and extended-sequential Huffman, 8-bit (SOF0/SOF1), progressive Huffman
//     8-bit (SOF2), 1 or 3 components, sampling factors 1..4, restart intervals, several scans;
//     Adobe APP14 RGB.
//   - refused with err.code 'EJPEG_UNSUPPORTED': lossless, arithmetic coding, 12-bit, CMYK/YCCK
//     (4 components), DNL (height 0).
// TMDB (image.tmdb.org) serves some sizes of some pictures as progressive JPEG and others as baseline,
// with no fixed rule per size (STATUS.md, 0.1.6), so both must decode.
//
//   decodeJpeg(buf, opts)                 -> {w, h, rgba: Buffer}   (sync; alpha 255)
//   decodeJpegAsync(buf, opts)            -> Promise of the same; yields to the event loop about
//                                            every opts.sliceMs (8) ms so IPC stays responsive
//   jpegInfo(buf)                         -> {w, h, components, progressive} without decoding

const ZIGZAG = new Int32Array([0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63]);
const DEFAULTS = { maxSide: 8192, maxPixels: 9000000, maxProgressivePixels: 4000000, maxScans: 64 };

function fail(msg) { const e = new Error('JPEG: ' + msg); e.code = 'EJPEG'; return e; }
function unsupported(msg) { const e = new Error('JPEG: unsupported ' + msg); e.code = 'EJPEG_UNSUPPORTED'; return e; }

// IDCT basis: COS[x*8+u] = C(u)/2 * cos((2x+1)uπ/16)
const COS = new Float64Array(64);
for (let x = 0; x < 8; x++) {
    for (let u = 0; u < 8; u++) COS[x * 8 + u] = (u === 0 ? Math.SQRT1_2 : 1) / 2 * Math.cos((2 * x + 1) * u * Math.PI / 16);
}

/** Canonical Huffman table (T.81 Annex C) with a 9-bit fast lookup. */
function buildHuffman(counts, values) {
    const lookup = new Int32Array(512).fill(-1);       // (len << 8) | value for codes ≤ 9 bits
    const maxcode = new Int32Array(18).fill(-1), valptr = new Int32Array(17), mincode = new Int32Array(17);
    let code = 0, k = 0;
    for (let len = 1; len <= 16; len++) {
        valptr[len] = k;
        mincode[len] = code;
        const n = counts[len - 1];
        for (let i = 0; i < n; i++) {
            if (len <= 9) {
                const shift = 9 - len, base = code << shift;
                for (let j = 0; j < (1 << shift); j++) lookup[base + j] = (len << 8) | values[k];
            }
            code++; k++;
        }
        if (n) maxcode[len] = code - 1;
        if (code > (1 << len)) throw fail('bad Huffman table');
        code <<= 1;
    }
    maxcode[17] = 0x7fffffff;
    return { lookup: lookup, maxcode: maxcode, valptr: valptr, mincode: mincode, values: values };
}

function parse(buf, opts) {
    if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) throw fail('not a buffer');
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw fail('no SOI');
    const st = { buf: buf, qt: [null, null, null, null], dc: [null, null, null, null], ac: [null, null, null, null], frame: null, restart: 0, adobe: -1, scans: [] };
    const u16 = p => { if (p + 1 >= buf.length) throw fail('truncated'); return (buf[p] << 8) | buf[p + 1]; };
    let pos = 2;
    for (;;) {
        if (pos >= buf.length) throw fail('no EOI');
        if (buf[pos] !== 0xff) throw fail('marker expected');
        while (pos < buf.length && buf[pos] === 0xff) pos++;      // fill bytes
        if (pos >= buf.length) throw fail('truncated');
        const m = buf[pos++];
        if (m === 0xd9) break;                                      // EOI
        if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) continue;
        const len = u16(pos);
        if (len < 2 || pos + len > buf.length) throw fail('segment length');
        const s = pos + 2, e = pos + len;
        if (m === 0xdb) {                                           // DQT
            let p = s;
            while (p < e) {
                const pq = buf[p] >> 4, tq = buf[p] & 15;
                p++;
                if (tq > 3 || pq > 1) throw fail('bad DQT');
                if (p + (pq ? 128 : 64) > e) throw fail('DQT length');
                const t = new Int32Array(64);
                for (let i = 0; i < 64; i++) { t[ZIGZAG[i]] = pq ? (buf[p] << 8) | buf[p + 1] : buf[p]; p += pq ? 2 : 1; }
                st.qt[tq] = t;
            }
        } else if (m === 0xc4) {                                    // DHT
            let p = s;
            while (p < e) {
                if (p + 17 > e) throw fail('DHT length');
                const tc = buf[p] >> 4, th = buf[p] & 15;
                if (tc > 1 || th > 3) throw fail('bad DHT');
                const counts = [];
                let total = 0;
                for (let i = 0; i < 16; i++) { counts.push(buf[p + 1 + i]); total += buf[p + 1 + i]; }
                p += 17;
                if (total > 256 || p + total > e) throw fail('DHT values');
                const values = new Uint8Array(total);
                for (let i = 0; i < total; i++) values[i] = buf[p + i];
                p += total;
                (tc === 0 ? st.dc : st.ac)[th] = buildHuffman(counts, values);
            }
        } else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {       // SOF baseline / extended / progressive Huffman
            if (st.frame) throw fail('two frames');
            const progressive = m === 0xc2;
            if (e - s < 6) throw fail('SOF length');
            const precision = buf[s], h = u16(s + 1), w = u16(s + 3), nc = buf[s + 5];
            if (precision !== 8) throw unsupported(precision + '-bit precision');
            if (h === 0) throw unsupported('DNL (height 0)');
            if (w === 0) throw fail('width 0');
            if (nc === 4) throw unsupported('CMYK/YCCK');
            if (nc !== 1 && nc !== 3) throw fail('component count ' + nc);
            if (e - s < 6 + nc * 3) throw fail('SOF length');
            if (w > opts.maxSide || h > opts.maxSide || w * h > opts.maxPixels || (progressive && w * h > opts.maxProgressivePixels)) {
                const err = fail('image too large ' + w + 'x' + h);
                err.code = 'EJPEG_TOO_LARGE';
                throw err;
            }
            const comps = [];
            for (let i = 0; i < nc; i++) {
                const p = s + 6 + i * 3;
                const c = { id: buf[p], h: buf[p + 1] >> 4, v: buf[p + 1] & 15, tq: buf[p + 2] };
                if (c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4 || c.tq > 3) throw fail('bad component');
                comps.push(c);
            }
            const hmax = Math.max.apply(null, comps.map(c => c.h)), vmax = Math.max.apply(null, comps.map(c => c.v));
            const mcusX = Math.ceil(w / (8 * hmax)), mcusY = Math.ceil(h / (8 * vmax));
            comps.forEach(c => {
                c.bw = mcusX * c.h;            // blocks per line (padded to whole MCUs)
                c.bh = mcusY * c.v;
                c.stride = c.bw * 8;
                c.plane = new Uint8Array(c.bw * 8 * c.bh * 8);
                c.pred = 0;
                // progressive: every coefficient of every block (natural order) until the last scan
                c.coefs = progressive ? new Int16Array(c.bw * c.bh * 64) : null;
                c.q = null;
            });
            st.frame = { w: w, h: h, comps: comps, hmax: hmax, vmax: vmax, mcusX: mcusX, mcusY: mcusY, progressive: progressive };
        } else if ((m >= 0xc3 && m <= 0xcb && m !== 0xc4 && m !== 0xc8) || (m >= 0xcd && m <= 0xcf)) {
            throw unsupported(m === 0xc3 || m === 0xc7 || m === 0xcb || m === 0xcf ? 'lossless JPEG' : m >= 0xc9 ? 'arithmetic-coded JPEG' : 'JPEG process (SOF ' + m.toString(16) + ')');
        } else if (m === 0xdd) {                                    // DRI
            st.restart = u16(s);
        } else if (m === 0xee) {                                    // APP14 Adobe
            if (e - s >= 12 && buf.toString('latin1', s, s + 5) === 'Adobe') st.adobe = buf[s + 11];
        } else if (m === 0xda) {                                    // SOS
            if (!st.frame) throw fail('SOS before SOF');
            const ns = buf[s];
            if (ns < 1 || ns > 4 || e - s < 1 + ns * 2 + 3) throw fail('SOS length');
            if (st.scans.length >= opts.maxScans) throw fail('too many scans');
            const pr = s + 1 + ns * 2, ss = buf[pr], se = buf[pr + 1], ah = buf[pr + 2] >> 4, al = buf[pr + 2] & 15;
            const prog = st.frame.progressive;
            if (prog) {
                // G.1.1.1.1: a DC scan has Ss = Se = 0; an AC scan has one component and 1 <= Ss <= Se <= 63
                if (ss > se || se > 63 || (ss === 0 && se !== 0) || (ss > 0 && ns !== 1) || ah > 13 || al > 13) throw fail('bad progressive scan');
            }
            const sc = [];
            for (let i = 0; i < ns; i++) {
                const id = buf[s + 1 + i * 2], tables = buf[s + 2 + i * 2];
                const c = st.frame.comps.filter(x => x.id === id)[0];
                if (!c) throw fail('SOS names an unknown component');
                const dc = st.dc[tables >> 4], ac = st.ac[tables & 15];
                // a progressive DC refinement reads raw bits only; DC scans use no AC table, AC scans no DC table
                const needDc = !prog || (ss === 0 && ah === 0), needAc = !prog || ss > 0;
                if ((needDc && !dc) || (needAc && !ac)) throw fail('missing Huffman table');
                if (!st.qt[c.tq]) throw fail('missing quantisation table');
                if (!c.q) c.q = st.qt[c.tq];
                sc.push({ c: c, dc: dc, ac: ac, q: st.qt[c.tq] });
            }
            st.scans.push({ comps: sc, start: e, restart: st.restart, ss: ss, se: se, ah: ah, al: al });
            pos = skipEntropy(buf, e);
            continue;
        }
        pos = e;
    }
    if (!st.frame) throw fail('no frame');
    if (!st.scans.length) throw fail('no scan');
    return st;
}

/** Position of the first marker (0xFF not followed by 0x00 or RSTn) at or after p. */
function skipEntropy(buf, p) {
    while (p < buf.length) {
        if (buf[p] === 0xff && p + 1 < buf.length) {
            const n = buf[p + 1];
            if (n !== 0 && !(n >= 0xd0 && n <= 0xd7) && n !== 0xff) return p;
            p += n === 0xff ? 1 : 2;
            continue;
        }
        p++;
    }
    return p;
}

/** 8x8 inverse DCT of dequantised coefficients blk (natural order) into plane at off; tmp is scratch.
 *  acs false: only the DC coefficient is set (a flat block). */
function idct(blk, tmp, acs, plane, off, stride) {
    if (!acs) {
        let v = Math.round(blk[0] / 8 + 128);
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        for (let y = 0; y < 8; y++) { const o = off + y * stride; for (let x = 0; x < 8; x++) plane[o + x] = v; }
        return;
    }
    // rows: tmp[y*8+x] = sum_u COS[x*8+u] * blk[y*8+u]
    for (let y = 0; y < 8; y++) {
        const r0 = y * 8;
        for (let x = 0; x < 8; x++) {
            const cb = x * 8;
            tmp[r0 + x] = COS[cb] * blk[r0] + COS[cb + 1] * blk[r0 + 1] + COS[cb + 2] * blk[r0 + 2] + COS[cb + 3] * blk[r0 + 3] +
                COS[cb + 4] * blk[r0 + 4] + COS[cb + 5] * blk[r0 + 5] + COS[cb + 6] * blk[r0 + 6] + COS[cb + 7] * blk[r0 + 7];
        }
    }
    for (let x = 0; x < 8; x++) {
        for (let y = 0; y < 8; y++) {
            const cb = y * 8;
            let v = COS[cb] * tmp[x] + COS[cb + 1] * tmp[8 + x] + COS[cb + 2] * tmp[16 + x] + COS[cb + 3] * tmp[24 + x] +
                COS[cb + 4] * tmp[32 + x] + COS[cb + 5] * tmp[40 + x] + COS[cb + 6] * tmp[48 + x] + COS[cb + 7] * tmp[56 + x];
            v = Math.round(v + 128);
            plane[off + y * stride + x] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
    }
}

/** After the last progressive scan: dequantise and transform every stored block into the planes, one
 *  block row per step; each component's coefficients are freed as soon as it is done. */
function* progressiveOutput(st) {
    const blk = new Float64Array(64), tmp = new Float64Array(64);
    for (let i = 0; i < st.frame.comps.length; i++) {
        const c = st.frame.comps[i], co = c.coefs, q = c.q;
        if (!q) { c.coefs = null; c.plane.fill(128); continue; }     // never in a scan: mid-grey
        for (let by = 0; by < c.bh; by++) {
            for (let bx = 0; bx < c.bw; bx++) {
                const base = (by * c.bw + bx) * 64;
                let acs = false;
                blk[0] = co[base] * q[0];
                for (let z = 1; z < 64; z++) { const v = co[base + z]; blk[z] = v * q[z]; if (v !== 0) acs = true; }
                idct(blk, tmp, acs, c.plane, by * 8 * c.stride + bx * 8, c.stride);
            }
            yield by;
        }
        c.coefs = null;
    }
}

/** Decodes one scan; a generator so the async driver can pause between MCU rows. */
function* decodeScan(st, scan) {
    const buf = st.buf, end = buf.length, f = st.frame;
    let p = scan.start, bitBuf = 0, bitCnt = 0, atMarker = false, pad = 0;
    const blk = new Float64Array(64), tmp = new Float64Array(64);

    function fill() {
        while (bitCnt <= 24) {
            let b = 0;
            if (!atMarker && p < end) {
                b = buf[p];
                if (b === 0xff) {
                    const n = p + 1 < end ? buf[p + 1] : 0xd9;
                    if (n === 0) p += 2; else { atMarker = true; b = 0; }
                } else p++;
            }
            if (atMarker || p >= end) { if (++pad > 4096) throw fail('entropy data ran out'); }
            bitBuf = ((bitBuf << 8) | b) >>> 0;
            bitCnt += 8;
        }
    }
    function bits(n) {
        if (n === 0) return 0;
        if (bitCnt < n) fill();
        const v = (bitBuf >>> (bitCnt - n)) & ((1 << n) - 1);
        bitCnt -= n;
        bitBuf = bitCnt === 0 ? 0 : (bitBuf & ((1 << bitCnt) >>> 0) - 1) >>> 0;
        return v;
    }
    function huff(t) {
        if (bitCnt < 16) fill();
        const look = t.lookup[(bitBuf >>> (bitCnt - 9)) & 511];
        if (look >= 0) {
            const len = look >> 8;
            bitCnt -= len;
            bitBuf = bitCnt === 0 ? 0 : (bitBuf & ((1 << bitCnt) >>> 0) - 1) >>> 0;
            return look & 255;
        }
        let code = bits(1), len = 1;
        while (code > t.maxcode[len]) {
            code = (code << 1) | bits(1);
            if (++len > 16) throw fail('bad Huffman code');
        }
        const idx = t.valptr[len] + code - t.mincode[len];
        if (idx < 0 || idx >= t.values.length) throw fail('bad Huffman code');
        return t.values[idx];
    }
    function extend(v, s) { return v < (1 << (s - 1)) ? v - (1 << s) + 1 : v; }

    function block(sc, bx, by) {
        const c = sc.c, q = sc.q;
        blk.fill(0);
        const t = huff(sc.dc);
        if (t > 16) throw fail('bad DC size');
        c.pred += t ? extend(bits(t), t) : 0;
        blk[0] = c.pred * q[0];
        let k = 1, acs = false;
        while (k < 64) {
            const rs = huff(sc.ac), r = rs >> 4, s = rs & 15;
            if (s === 0) {
                if (r === 15) { k += 16; continue; }
                break;
            }
            k += r;
            if (k > 63) throw fail('coefficient index');
            const z = ZIGZAG[k];
            blk[z] = extend(bits(s), s) * q[z];
            acs = true;
            k++;
        }
        idct(blk, tmp, acs, c.plane, by * 8 * c.stride + bx * 8, c.stride);
    }

    // Progressive scans (G.1.2.1 DC, G.1.2.2 AC first, G.1.2.3 AC refinement) only update the stored
    // coefficients of a block (natural order, already shifted by Al); the IDCT runs after the last scan.
    let eobrun = 0;
    const ss = scan.ss, se = scan.se, al = scan.al;
    const p1 = 1 << al, m1 = -1 << al;
    function dcFirst(sc, bx, by) {
        const c = sc.c, t = huff(sc.dc);
        if (t > 16) throw fail('bad DC size');
        c.pred += t ? extend(bits(t), t) : 0;
        c.coefs[(by * c.bw + bx) * 64] = c.pred * p1;
    }
    function dcRefine(sc, bx, by) {
        if (bits(1)) { const c = sc.c; c.coefs[(by * c.bw + bx) * 64] |= p1; }
    }
    function acFirst(sc, bx, by) {
        if (eobrun > 0) { eobrun--; return; }
        const c = sc.c, co = c.coefs, base = (by * c.bw + bx) * 64;
        for (let k = ss; k <= se;) {
            const rs = huff(sc.ac), r = rs >> 4, s = rs & 15;
            if (s === 0) {
                if (r < 15) { eobrun = (1 << r) - 1; if (r) eobrun += bits(r); break; }
                k += 16;
                continue;
            }
            k += r;
            if (k > 63) throw fail('coefficient index');
            co[base + ZIGZAG[k]] = extend(bits(s), s) * p1;
            k++;
        }
    }
    function acRefine(sc, bx, by) {
        const c = sc.c, co = c.coefs, base = (by * c.bw + bx) * 64;
        let k = ss;
        if (eobrun === 0) {
            for (; k <= se; k++) {
                const rs = huff(sc.ac);
                let r = rs >> 4, s = rs & 15;
                if (s) {
                    if (s !== 1) throw fail('bad refinement size');
                    s = bits(1) ? p1 : m1;
                } else if (r !== 15) {
                    eobrun = 1 << r;
                    if (r) eobrun += bits(r);
                    break;
                }
                // skip r zero-history coefficients, refining the non-zero ones on the way
                for (; k <= se; k++) {
                    const z = base + ZIGZAG[k];
                    if (co[z] !== 0) {
                        if (bits(1) && (co[z] & p1) === 0) co[z] += co[z] >= 0 ? p1 : m1;
                    } else {
                        if (r === 0) break;
                        r--;
                    }
                }
                if (s) {
                    if (k > se) throw fail('coefficient index');
                    co[base + ZIGZAG[k]] = s;
                }
            }
        }
        if (eobrun > 0) {
            // inside an end-of-band run: only correction bits for coefficients that are already non-zero
            for (; k <= se; k++) {
                const z = base + ZIGZAG[k];
                if (co[z] !== 0 && bits(1) && (co[z] & p1) === 0) co[z] += co[z] >= 0 ? p1 : m1;
            }
            eobrun--;
        }
    }

    function restart() {
        bitBuf = 0; bitCnt = 0; pad = 0;
        // expect RSTn at p (possibly after fill bytes); be lenient: search forward
        let q = p;
        while (q + 1 < end && !(buf[q] === 0xff && buf[q + 1] >= 0xd0 && buf[q + 1] <= 0xd7)) {
            if (buf[q] === 0xff && buf[q + 1] !== 0 && buf[q + 1] !== 0xff) break;      // another marker: stop
            q++;
        }
        if (q + 1 < end && buf[q] === 0xff && buf[q + 1] >= 0xd0 && buf[q + 1] <= 0xd7) q += 2;
        p = q;
        atMarker = false;
        eobrun = 0;
        scan.comps.forEach(sc => { sc.c.pred = 0; });
    }

    scan.comps.forEach(sc => { sc.c.pred = 0; });
    const unit = !f.progressive ? block : ss === 0 ? (scan.ah === 0 ? dcFirst : dcRefine) : (scan.ah === 0 ? acFirst : acRefine);
    const ri = scan.restart;
    let n = 0;
    if (scan.comps.length === 1) {
        // non-interleaved: blocks of the component in raster order, only those covering the image
        const sc = scan.comps[0], c = sc.c;
        const bw = Math.ceil(Math.ceil(f.w * c.h / f.hmax) / 8), bh = Math.ceil(Math.ceil(f.h * c.v / f.vmax) / 8);
        for (let by = 0; by < bh; by++) {
            for (let bx = 0; bx < bw; bx++) {
                if (ri && n > 0 && n % ri === 0) restart();
                unit(sc, bx, by);
                n++;
            }
            yield by;
        }
    } else {
        for (let my = 0; my < f.mcusY; my++) {
            for (let mx = 0; mx < f.mcusX; mx++) {
                if (ri && n > 0 && n % ri === 0) restart();
                for (let i = 0; i < scan.comps.length; i++) {
                    const sc = scan.comps[i], c = sc.c;
                    for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) unit(sc, mx * c.h + h, my * c.v + v);
                }
                n++;
            }
            yield my;
        }
    }
}

/** Colour conversion to RGBA; a generator for the same reason. */
function* toRgba(st, out) {
    const f = st.frame, w = f.w, h = f.h, comps = f.comps;
    // a step converts about 16 K pixels (12 rows of a 1280 px picture): this is the longest step of
    // the decoder, so it sets how far a slice can run over sliceMs (dev/jpeg_bench.js)
    const rowsPerStep = Math.max(1, Math.floor(16384 / w));
    if (comps.length === 1) {
        const c = comps[0], sx = c.h / f.hmax, sy = c.v / f.vmax;
        for (let y = 0; y < h; y++) {
            const row = Math.floor(y * sy) * c.stride;
            for (let x = 0; x < w; x++) {
                const v = c.plane[row + Math.floor(x * sx)], o = (y * w + x) * 4;
                out[o] = v; out[o + 1] = v; out[o + 2] = v; out[o + 3] = 255;
            }
            if ((y + 1) % rowsPerStep === 0) yield y;
        }
        return;
    }
    const rgb = st.adobe === 0 || (comps[0].id === 0x52 && comps[1].id === 0x47 && comps[2].id === 0x42);
    // Subsampled components are upsampled bilinearly between sample centres (like libjpeg's
    // "fancy" upsampling): smoother chroma edges than repeating samples.
    const axis = (n, factor, avail) => {
        const i0 = new Int32Array(n), i1 = new Int32Array(n), fr = new Float32Array(n);
        for (let k = 0; k < n; k++) {
            if (factor === 1) { i0[k] = k; i1[k] = k; continue; }
            let pos = (k + 0.5) * factor - 0.5;
            if (pos < 0) pos = 0;
            if (pos > avail - 1) pos = avail - 1;
            const a = Math.floor(pos);
            i0[k] = a; i1[k] = Math.min(avail - 1, a + 1); fr[k] = pos - a;
        }
        return { i0: i0, i1: i1, f: fr, full: factor === 1 };
    };
    const ax = comps.map(c => axis(w, c.h / f.hmax, Math.max(1, Math.ceil(w * c.h / f.hmax))));
    const ay = comps.map(c => axis(h, c.v / f.vmax, Math.max(1, Math.ceil(h * c.v / f.vmax))));
    const sampleOf = (k, x, y) => {
        const c = comps[k], X = ax[k], Y = ay[k], p = c.plane, s = c.stride;
        if (X.full && Y.full) return p[y * s + x];
        const r0 = Y.i0[y] * s, r1 = Y.i1[y] * s, fy = Y.f[y], x0 = X.i0[x], x1 = X.i1[x], fx = X.f[x];
        const top = p[r0 + x0] + (p[r0 + x1] - p[r0 + x0]) * fx, bot = p[r1 + x0] + (p[r1 + x1] - p[r1 + x0]) * fx;
        return top + (bot - top) * fy;
    };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const Y = sampleOf(0, x, y), Cb = sampleOf(1, x, y), Cr = sampleOf(2, x, y);
            const o = (y * w + x) * 4;
            let r, g, b;
            if (rgb) { r = Y; g = Cb; b = Cr; } else {
                r = Y + 1.402 * (Cr - 128); g = Y - 0.344136 * (Cb - 128) - 0.714136 * (Cr - 128); b = Y + 1.772 * (Cb - 128);
            }
            r = Math.round(r); g = Math.round(g); b = Math.round(b);
            out[o] = r < 0 ? 0 : r > 255 ? 255 : r;
            out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
            out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
            out[o + 3] = 255;
        }
        if ((y + 1) % rowsPerStep === 0) yield y;
    }
}

function* decodeAll(buf, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const st = parse(buf, o);
    for (let i = 0; i < st.scans.length; i++) yield* decodeScan(st, st.scans[i]);
    if (st.frame.progressive) yield* progressiveOutput(st);
    const out = Buffer.alloc(st.frame.w * st.frame.h * 4);
    yield* toRgba(st, out);
    return { w: st.frame.w, h: st.frame.h, rgba: out };
}

function decodeJpeg(buf, opts) {
    const g = decodeAll(buf, opts);
    for (;;) { const r = g.next(); if (r.done) return r.value; }
}

function decodeJpegAsync(buf, opts) {
    const sliceMs = (opts && opts.sliceMs) || 8;
    const signal = opts && opts.signal;
    return new Promise((resolve, reject) => {
        let g;
        try { g = decodeAll(buf, opts); } catch (e) { reject(e); return; }
        const step = () => {
            if (signal && signal.aborted) { const e = new Error('canceled'); e.code = 'ECANCELED'; reject(e); return; }
            const until = Date.now() + sliceMs;
            try {
                for (;;) {
                    const r = g.next();
                    if (r.done) { resolve(r.value); return; }
                    if (Date.now() >= until) break;
                }
            } catch (e) { reject(e); return; }
            setImmediate(step);
        };
        step();
    });
}

/** Header facts without decoding (no size caps applied). */
function jpegInfo(buf) {
    if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    let p = 2;
    while (p + 9 < buf.length) {
        if (buf[p] !== 0xff) return null;
        const m = buf[p + 1];
        if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { p += m === 0xff ? 1 : 2; continue; }
        const len = (buf[p + 2] << 8) | buf[p + 3];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
            return { w: (buf[p + 7] << 8) | buf[p + 8], h: (buf[p + 5] << 8) | buf[p + 6], components: buf[p + 9], progressive: m === 0xc2 || m === 0xc6 || m === 0xca || m === 0xce };
        }
        if (m === 0xda || m === 0xd9) return null;
        p += 2 + len;
    }
    return null;
}

module.exports = { decodeJpeg: decodeJpeg, decodeJpegAsync: decodeJpegAsync, jpegInfo: jpegInfo, ZIGZAG: ZIGZAG };
