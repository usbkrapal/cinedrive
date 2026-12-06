// SPDX-License-Identifier: MIT
'use strict';
// PNG decoder for UNTRUSTED input (TMDB logos/profiles, ADR-0025). Written from the PNG
// specification (ISO/IEC 15948): chunk layout, IHDR rules, filter types 0-4, colour types 0/2/3/4/6.
// Unlike packages/ui/png_codec.js (pictures the app ships), the inflate output is capped while it
// streams, on every Node version: the expected size ((rowBytes + 1) * height) is known from IHDR
// (after the size caps), and inflating stops with EPNG_INFLATE as soon as the output passes it, so a
// zlib bomb costs at most one zlib chunk (16 KiB) beyond the image size.
//
//   decodePng(buf, {maxSide = 8192, maxPixels = 4e6, signal, sliceMs = 8}) -> Promise<{w, h, rgba: Buffer}>
//     Memory: one inflate buffer of the declared size (unfiltered in place) + the RGBA output.
//     Unfilter and RGBA conversion run as a generator in ~8 ms slices (slice_runner.js), so the
//     IPC loop is never blocked for a whole picture.
//     straight (not premultiplied) RGBA 8-bit. Supported: bit depths 1/2/4/8/16 as the spec allows,
//     tRNS for grey/RGB/palette. Refused (EPNG_UNSUPPORTED): interlaced (Adam7). Errors: EPNG.

const zlib = require('zlib');
const { runSliced } = require('./slice_runner');

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// PNG cap is lower than JPEG's: TMDB PNGs are logos/profiles, and a 16-bit RGBA PNG needs
// 8 bytes/px of inflated data plus 4 bytes/px of output (4 Mpx -> 48 MiB peak, not 108).
const MAX_PIXELS = 4000000;

function fail(msg, code) { const e = new Error('PNG: ' + msg); e.code = code || 'EPNG'; return e; }

function parse(buf, o) {
    if (!Buffer.isBuffer(buf) || buf.length < 45) throw fail('too short');
    for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw fail('no signature');
    let p = 8, hdr = null, palette = null, trns = null, ended = false;
    const idat = [];
    while (p + 12 <= buf.length) {
        const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8);
        if (len > 0x7fffffff || p + 12 + len > buf.length) throw fail('chunk length');
        const d = buf.slice(p + 8, p + 8 + len);
        if (type === 'IHDR') {
            if (hdr || len !== 13) throw fail('bad IHDR');
            hdr = { w: d.readUInt32BE(0), h: d.readUInt32BE(4), depth: d[8], ctype: d[9], comp: d[10], filter: d[11], interlace: d[12] };
            if (!DEPTHS[hdr.ctype] || DEPTHS[hdr.ctype].indexOf(hdr.depth) < 0) throw fail('bad colour type/depth');
            if (hdr.comp !== 0 || hdr.filter !== 0) throw fail('bad compression/filter method');
            if (hdr.interlace === 1) throw fail('interlaced PNG', 'EPNG_UNSUPPORTED');
            if (hdr.interlace !== 0) throw fail('bad interlace method');
            if (hdr.w < 1 || hdr.h < 1) throw fail('empty image');
            if (hdr.w > o.maxSide || hdr.h > o.maxSide || hdr.w * hdr.h > o.maxPixels) throw fail('image too large ' + hdr.w + 'x' + hdr.h, 'EPNG_TOO_LARGE');
        } else if (!hdr) throw fail('IHDR must come first');
        else if (type === 'PLTE') {
            if (len % 3 || len > 768 || len === 0) throw fail('bad PLTE');
            palette = d;
        } else if (type === 'tRNS') trns = d;
        else if (type === 'IDAT') idat.push(d);
        else if (type === 'IEND') { ended = true; break; }
        p += 12 + len;
    }
    if (!hdr) throw fail('no IHDR');
    if (!idat.length) throw fail('no IDAT');
    if (!ended) throw fail('no IEND');
    if (hdr.ctype === 3 && !palette) throw fail('palette missing');
    return { hdr: hdr, palette: palette, trns: trns, idat: idat };
}

function inflateCapped(parts, cap, signal) {
    // Inflates straight into one buffer of the declared size: no chunk list, no concat copy.
    return new Promise((resolve, reject) => {
        const z = zlib.createInflate();
        const out = Buffer.allocUnsafe(cap);
        let total = 0, done = false;
        const finish = (err, v) => {
            if (done) return;
            done = true;
            if (signal && onAbort) signal.removeEventListener('abort', onAbort);
            if (err) { try { z.destroy(); } catch (e) { /* ignore */ } reject(err); } else resolve(v);
        };
        const onAbort = () => { const e = new Error('canceled'); e.code = 'ECANCELED'; finish(e); };
        if (signal) { if (signal.aborted) { onAbort(); return; } signal.addEventListener('abort', onAbort); }
        z.on('data', c => {
            if (done) return;
            if (total + c.length > cap) { finish(fail('image data larger than declared', 'EPNG_INFLATE')); return; }
            c.copy(out, total);
            total += c.length;
        });
        z.on('error', () => finish(fail('bad zlib data')));
        z.on('end', () => finish(null, total === cap ? out : out.slice(0, total)));
        parts.forEach(b => { if (!done) z.write(b); });
        if (!done) z.end();
    });
}

function paeth(a, b, c) {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Unfilter (in place, inside `raw`) and convert to straight RGBA, one row per `yield`.
 * Row y's bytes live at raw[y * (rowBytes + 1) + 1 ...]; after unfiltering they are the pixel data.
 */
function* pixels(png, raw) {
    const hd = png.hdr, w = hd.w, h = hd.h, ch = CHANNELS[hd.ctype];
    const bpp = ch * hd.depth;
    const rowBytes = Math.ceil(w * bpp / 8), step = Math.max(1, bpp >> 3), stride = rowBytes + 1;
    for (let y = 0; y < h; y++) {
        const ft = raw[y * stride], dst = y * stride + 1, prev = dst - stride;
        if (ft > 4) throw fail('bad filter type');
        if (ft !== 0) {
            for (let i = 0; i < rowBytes; i++) {
                const a = i >= step ? raw[dst + i - step] : 0, b = y > 0 ? raw[prev + i] : 0, c = y > 0 && i >= step ? raw[prev + i - step] : 0;
                let v;
                switch (ft) {
                    case 1: v = a; break;
                    case 2: v = b; break;
                    case 3: v = (a + b) >> 1; break;
                    default: v = paeth(a, b, c);
                }
                raw[dst + i] = (raw[dst + i] + v) & 255;
            }
        }
        if ((y & 7) === 7) yield;
    }
    const out = Buffer.alloc(w * h * 4);
    const d16 = hd.depth === 16;
    const data = raw;
    const sample = (row, x, k) => {                             // channel k of pixel x, scaled to 8 bits
        if (hd.depth >= 8) return d16 ? data[row + (x * ch + k) * 2] : data[row + x * ch + k];
        const bitPos = (x * ch + k) * hd.depth, byte = data[row + (bitPos >> 3)];
        const v = (byte >> (8 - hd.depth - (bitPos & 7))) & ((1 << hd.depth) - 1);
        return hd.ctype === 3 ? v : Math.round(v * 255 / ((1 << hd.depth) - 1));
    };
    const raw16 = (row, x, k) => d16 ? (data[row + (x * ch + k) * 2] << 8) | data[row + (x * ch + k) * 2 + 1] : null;
    const pal = png.palette, trns = png.trns;
    const trnsGrey = trns && hd.ctype === 0 && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
    const trnsRgb = trns && hd.ctype === 2 && trns.length >= 6 ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)] : null;
    for (let y = 0; y < h; y++) {
        const row = y * stride + 1;
        for (let x = 0; x < w; x++) {
            const o4 = (y * w + x) * 4;
            let r, g, b, a = 255;
            if (hd.ctype === 3) {
                const i = sample(row, x, 0);
                if (i * 3 + 2 >= pal.length) throw fail('palette index out of range');
                r = pal[i * 3]; g = pal[i * 3 + 1]; b = pal[i * 3 + 2];
                if (trns && i < trns.length) a = trns[i];
            } else if (hd.ctype === 0 || hd.ctype === 4) {
                r = g = b = sample(row, x, 0);
                if (hd.ctype === 4) a = sample(row, x, 1);
                else if (trnsGrey >= 0) {
                    const rawV = d16 ? raw16(row, x, 0) : hd.depth === 8 ? data[row + x] : (((data[row + ((x * hd.depth) >> 3)] >> (8 - hd.depth - ((x * hd.depth) & 7))) & ((1 << hd.depth) - 1)));
                    if (rawV === trnsGrey) a = 0;
                }
            } else {
                r = sample(row, x, 0); g = sample(row, x, 1); b = sample(row, x, 2);
                if (hd.ctype === 6) a = sample(row, x, 3);
                else if (trnsRgb) {
                    const rv = d16 ? [raw16(row, x, 0), raw16(row, x, 1), raw16(row, x, 2)] : [r, g, b];
                    if (rv[0] === trnsRgb[0] && rv[1] === trnsRgb[1] && rv[2] === trnsRgb[2]) a = 0;
                }
            }
            out[o4] = r; out[o4 + 1] = g; out[o4 + 2] = b; out[o4 + 3] = a;
        }
        if ((y & 3) === 3) yield;
    }
    return { w: w, h: h, rgba: out };
}

async function decodePng(buf, opts) {
    const o = Object.assign({ maxSide: 8192, maxPixels: MAX_PIXELS }, opts || {});
    const png = parse(buf, o);
    const hd = png.hdr, ch = CHANNELS[hd.ctype];
    const rowBytes = Math.ceil(hd.w * ch * hd.depth / 8);
    const expected = (rowBytes + 1) * hd.h;
    const raw = await inflateCapped(png.idat, expected, o.signal);
    if (raw.length < expected) throw fail('image data truncated');
    return runSliced(pixels(png, raw), { sliceMs: o.sliceMs, signal: o.signal });
}

module.exports = { decodePng: decodePng, MAX_PIXELS: MAX_PIXELS };
