#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// Generates apps/cinedrive/icon.png: a 140x140 transparent PNG with a minimalist glyph
// (wide rounded display outline with a play triangle and a mount bar under it) in the
// accent colour #278CFF. Adapted from mgu-lampa tools/make_icon.js (MIT, ours).
// No dependencies: shapes are rasterised with 4x4 supersampling and the PNG is written
// with zlib. The pixels are deterministic, so test/app_manifest.test.js can check that the
// committed icon is current (it compares decoded pixels: zlib bytes differ between Node versions).
//
//   node tools/make_icon.js [out.png]      (default apps/cinedrive/icon.png)
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const SIZE = 140, SS = 4, COLOR = [0x27, 0x8c, 0xff];
const APP_ID = 'cinedrive';

// Signed tests in icon pixel coordinates (0..140).
function inRoundRect(x, y, r) {
    if (x < r.x || y < r.y || x > r.x + r.w || y > r.y + r.h) return false;
    const cx = Math.max(r.x + r.rad, Math.min(r.x + r.w - r.rad, x));
    const cy = Math.max(r.y + r.rad, Math.min(r.y + r.h - r.rad, y));
    const dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= r.rad * r.rad;
}
function inset(r, d) { return { x: r.x + d, y: r.y + d, w: r.w - 2 * d, h: r.h - 2 * d, rad: Math.max(0, r.rad - d) }; }
function inTriangle(x, y, a, b, c) {
    const s = (p, q, px, py) => (q[0] - p[0]) * (py - p[1]) - (q[1] - p[1]) * (px - p[0]);
    const d1 = s(a, b, x, y), d2 = s(b, c, x, y), d3 = s(c, a, x, y);
    const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(neg && pos);
}

const SCREEN = { x: 8, y: 22, w: 124, h: 80, rad: 18 };
const SCREEN_IN = inset(SCREEN, 9);
// Play triangle, optically centred in the screen.
const TRI = [[58, 42], [58, 82], [90, 62]];
// A slim mount bar under the display.
const MOUNT = { x: 44, y: 112, w: 52, h: 8, rad: 4 };

function inside(x, y) {
    if (inRoundRect(x, y, SCREEN) && !inRoundRect(x, y, SCREEN_IN)) return true;
    if (inRoundRect(x, y, MOUNT)) return true;
    return inTriangle(x, y, TRI[0], TRI[1], TRI[2]);
}

function rasterize() {
    const rgba = Buffer.alloc(SIZE * SIZE * 4);
    for (let py = 0; py < SIZE; py++) {
        for (let px = 0; px < SIZE; px++) {
            let hit = 0;
            for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
                if (inside(px + (sx + 0.5) / SS, py + (sy + 0.5) / SS)) hit++;
            }
            const o = (py * SIZE + px) * 4;
            if (!hit) continue;
            rgba[o] = COLOR[0]; rgba[o + 1] = COLOR[1]; rgba[o + 2] = COLOR[2];
            rgba[o + 3] = Math.round(255 * hit / (SS * SS));
        }
    }
    return rgba;
}

let CRC_TABLE = null;
function crc32(buf) {
    if (!CRC_TABLE) {
        CRC_TABLE = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            CRC_TABLE[n] = c;
        }
    }
    let c = -1;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    len.writeUInt32BE(data.length, 0);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;   // 8-bit RGBA, no interlace
    const stride = width * 4, raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0;                                          // filter: none
        rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

function iconPng() { return encodePng(SIZE, SIZE, rasterize()); }

module.exports = { iconPng: iconPng, rasterize: rasterize, encodePng: encodePng, crc32: crc32, SIZE: SIZE, COLOR: COLOR, APP_ID: APP_ID };

if (require.main === module) {
    const out = path.resolve(process.argv[2] || path.join(__dirname, '..', 'apps', APP_ID, 'icon.png'));
    const png = iconPng();
    fs.writeFileSync(out, png);
    console.log('icon ' + SIZE + 'x' + SIZE + ' -> ' + out + ' (' + png.length + ' bytes)');
}
