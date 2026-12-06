// SPDX-License-Identifier: MIT
'use strict';
// FAKE image.get for the FAKE Core: generates synthetic RGBA pictures (gradient + bands + a
// corner mark, colours from the path hash) in the exact shape Core writes after decoding a TMDB
// JPEG: rgba8888, premultiplied (opaque here, so equal), row stride w*4, file <imgDir>/<key>.rgba.

const fs = require('fs'), path = require('path'), crypto = require('crypto');

const WIDTH = { w92: 92, w154: 154, w185: 185, w300: 300, w342: 342, w500: 500, w780: 780, w1280: 1024, original: 1024 };

function naturalSize(imgPath, size) {
    const w = WIDTH[size] || 300;
    const wide = /^\/fake_(backdrop|still)_/.test(imgPath);
    return { w: w, h: Math.max(1, Math.min(1024, Math.round(wide ? w * 9 / 16 : w * 3 / 2))) };
}

function hsv(h, s, v) {
    const i = Math.floor(h * 6), f = h * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
    const m = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
    return m.map(x => Math.round(x * 255));
}

/** @returns {Buffer} w*h*4 RGBA */
function render(imgPath, w, h) {
    const d = crypto.createHash('sha1').update(imgPath).digest();
    const c1 = hsv(d[0] / 255, 0.55, 0.85), c2 = hsv(d[1] / 255, 0.7, 0.25);
    const band = 2 + d[2] % 5, buf = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
        const t = h > 1 ? y / (h - 1) : 0;
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4;
            const stripe = Math.floor((x + y) / Math.max(4, Math.floor(w / (band * 4)))) % band === 0 ? 0.85 : 1;
            const mark = x < w / 6 && y < w / 6;
            for (let k = 0; k < 3; k++) buf[o + k] = mark ? 255 - c2[k] : Math.round((c1[k] * (1 - t) + c2[k] * t) * stripe);
            buf[o + 3] = 255;
        }
    }
    return buf;
}

/**
 * @param {string} imgDir @param {{path, size, w?, h?, fit}} a
 * @returns {{key, file, w, h, stride, bytes, format, premultiplied}}
 */
function getImage(imgDir, a) {
    const nat = naturalSize(a.path, a.size);
    let w = nat.w, h = nat.h;
    if (a.fit !== 'none' && (a.w || a.h)) {
        if (a.w && a.h) {
            if (a.fit === 'contain') { const s = Math.min(a.w / nat.w, a.h / nat.h); w = Math.max(1, Math.round(nat.w * s)); h = Math.max(1, Math.round(nat.h * s)); }
            else { w = a.w; h = a.h; }
        } else if (a.w) { h = Math.max(1, Math.min(1024, Math.round(nat.h * a.w / nat.w))); w = a.w; }
        else { w = Math.max(1, Math.min(1024, Math.round(nat.w * a.h / nat.h))); h = a.h; }
    }
    const key = crypto.createHash('sha1').update([a.path, a.size, w, h, a.fit].join('|')).digest('hex').slice(0, 24);
    const file = path.join(imgDir, key + '.rgba');
    if (!fs.existsSync(file)) {
        const tmp = file + '.tmp' + process.pid;
        fs.writeFileSync(tmp, render(a.path, w, h), { mode: 0o640 });
        fs.renameSync(tmp, file);
    }
    return { key: key, file: file, w: w, h: h, stride: w * 4, bytes: w * h * 4, format: 'rgba8888', premultiplied: true };
}

module.exports = { getImage: getImage, render: render, naturalSize: naturalSize };
