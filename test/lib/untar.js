// SPDX-License-Identifier: MIT
'use strict';
// Minimal ustar reader for packaging tests (regular files only). From mgu-lampa
// test/release_component.test.js (MIT, ours).
const zlib = require('zlib');

/** @param {Buffer} tgz @returns {{name, size, mode, uid, gid, mtime, type, data}[]} */
function untgz(tgz) {
    const buf = zlib.gunzipSync(tgz), out = [];
    for (let at = 0; at + 512 <= buf.length;) {
        const h = buf.slice(at, at + 512);
        if (h.every(b => b === 0)) break;
        const str = (o, n) => h.toString('utf8', o, o + n).replace(/\0[\s\S]*$/, '');
        const num = (o, n) => parseInt(str(o, n).trim() || '0', 8);
        const prefix = str(345, 155), name = (prefix ? prefix + '/' : '') + str(0, 100), size = num(124, 12);
        out.push({ name: name, size: size, mode: num(100, 8), uid: num(108, 8), gid: num(116, 8), mtime: num(136, 12),
            type: str(156, 1) || '0', data: buf.slice(at + 512, at + 512 + size) });
        at += 512 + Math.ceil(size / 512) * 512;
    }
    return out;
}

module.exports = { untgz: untgz };
