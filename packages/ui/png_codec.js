// SPDX-License-Identifier: MIT
'use strict';
// Minimal PNG codec (RFC 2083 / ISO 15948) for pictures the UI ships or generates itself.
// decode: 8-bit greyscale, grey+alpha, RGB, RGBA, palette (no transparency chunk other than for
// palettes), non-interlaced, filters 0-4. encode: 8-bit RGBA, filter 0. The image size is checked
// before inflating, and the inflate output is capped with zlib's maxOutputLength where Node honours it;
// Node 8.16.2 (the head unit) ignores that option, so there a crafted PNG can still inflate past the
// expected size before the length check: NOT safe for untrusted input on the car. Use it only for
// pictures the app ships or generates itself; TMDB posters are JPEG and are decoded by Core
// (ARCHITECTURE §6.4), not here.
const zlib = require('zlib');

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_SIDE = 4096;

let crcTable = null;
function crc32(buf) {
    if (!crcTable) {
        crcTable = new Int32Array(256);
        for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; }
    }
    let c = -1;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * @param {Buffer} png
 * @param {{maxSide?: number}} [opts]
 * @returns {{w:number, h:number, rgba:Buffer}} straight (not premultiplied) RGBA
 */
function decodePng(png, opts) {
    const maxSide = (opts && opts.maxSide) || MAX_SIDE;
    if (!Buffer.isBuffer(png) || png.length < 33 || !png.slice(0, 8).equals(SIG)) throw new Error('not a PNG');
    let w = 0, h = 0, depth = 0, ctype = -1, interlace = 0, palette = null, trns = null;
    const idat = [];
    for (let at = 8; at + 12 <= png.length;) {
        const len = png.readUInt32BE(at), type = png.toString('latin1', at + 4, at + 8);
        if (at + 12 + len > png.length) throw new Error('PNG truncated');
        const data = png.slice(at + 8, at + 8 + len);
        if (png.readUInt32BE(at + 8 + len) !== crc32(png.slice(at + 4, at + 8 + len))) throw new Error('PNG CRC mismatch in ' + type);
        if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
        else if (type === 'PLTE') palette = data;
        else if (type === 'tRNS') trns = data;
        else if (type === 'IDAT') idat.push(data);
        else if (type === 'IEND') break;
        at += 12 + len;
    }
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
    if (!channels || depth !== 8) throw new Error('unsupported PNG (colour type ' + ctype + ', depth ' + depth + ')');
    if (interlace) throw new Error('interlaced PNG not supported');
    if (!(w > 0 && h > 0 && w <= maxSide && h <= maxSide)) throw new Error('PNG size ' + w + 'x' + h + ' out of range');
    if (ctype === 3 && !palette) throw new Error('PNG palette missing');
    const stride = w * channels, expect = (stride + 1) * h;
    const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expect + 1 });
    if (raw.length < expect) throw new Error('PNG data short');
    const cur = Buffer.alloc(stride), prev = Buffer.alloc(stride), out = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
        const ft = raw[y * (stride + 1)], row = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        for (let i = 0; i < stride; i++) {
            const a = i >= channels ? cur[i - channels] : 0, b = prev[i], c = i >= channels ? prev[i - channels] : 0;
            let v = row[i];
            if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1; else if (ft === 4) v += paeth(a, b, c);
            else if (ft !== 0) throw new Error('bad PNG filter ' + ft);
            cur[i] = v & 255;
        }
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4, s = x * channels;
            if (ctype === 6) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3]; }
            else if (ctype === 2) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = 255; }
            else if (ctype === 0) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = 255; }
            else if (ctype === 4) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = cur[s + 1]; }
            else {
                const k = cur[s];
                if (k * 3 + 2 >= palette.length) throw new Error('PNG palette index out of range');
                out[o] = palette[k * 3]; out[o + 1] = palette[k * 3 + 1]; out[o + 2] = palette[k * 3 + 2];
                out[o + 3] = trns && k < trns.length ? trns[k] : 255;
            }
        }
        cur.copy(prev);
    }
    return { w: w, h: h, rgba: out };
}

function chunk(type, data) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.slice(4), data])), 0);
    return Buffer.concat([head, data, crc]);
}

/** 8-bit RGBA PNG, filter 0, zlib level 9 (deterministic for the same input). */
function encodePng(w, h, rgba) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
    return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Straight RGBA -> premultiplied RGBA (what the renderer's IMAGE message takes). */
function premultiply(rgba) {
    const out = Buffer.alloc(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
        const a = rgba[i + 3];
        out[i] = Math.round(rgba[i] * a / 255); out[i + 1] = Math.round(rgba[i + 1] * a / 255); out[i + 2] = Math.round(rgba[i + 2] * a / 255); out[i + 3] = a;
    }
    return out;
}

module.exports = { decodePng: decodePng, encodePng: encodePng, premultiply: premultiply, crc32: crc32 };
