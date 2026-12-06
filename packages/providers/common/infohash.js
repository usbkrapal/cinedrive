// SPDX-License-Identifier: MIT
'use strict';
// BitTorrent v1 infohash helpers (API_COMPATIBILITY §5.2 "Infohash extraction"):
// take xt=urn:btih:<v> from a magnet; 40 hex → lowercase; 32 chars base32 → hex; reject anything else.

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** @param {*} v @returns {string|null} 40-hex lowercase infohash, or null */
function normalizeInfohash(v) {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    if (/^[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
    if (/^[A-Za-z2-7]{32}$/.test(s)) return base32ToHex(s.toUpperCase());
    return null;
}

function base32ToHex(s) {
    let bits = 0, value = 0, hex = '';
    for (let i = 0; i < s.length; i++) {
        value = (value << 5) | B32.indexOf(s.charAt(i));
        bits += 5;
        while (bits >= 8) {
            bits -= 8;
            const byte = (value >>> bits) & 0xff;
            hex += (byte < 16 ? '0' : '') + byte.toString(16);
        }
        value &= (1 << bits) - 1;
    }
    return hex.length === 40 ? hex : null;
}

/** @param {*} magnet @returns {string|null} infohash from the first urn:btih xt parameter */
function infohashFromMagnet(magnet) {
    if (typeof magnet !== 'string' || !/^magnet:\?/i.test(magnet)) return null;
    const query = magnet.slice(magnet.indexOf('?') + 1).split('&');
    for (let i = 0; i < query.length; i++) {
        const eq = query[i].indexOf('=');
        if (eq < 0) continue;
        const key = query[i].slice(0, eq).toLowerCase();
        if (key !== 'xt' && !/^xt\.\d+$/.test(key)) continue;
        let val;
        try { val = decodeURIComponent(query[i].slice(eq + 1)); } catch (e) { continue; }
        const m = /^urn:btih:(.+)$/i.exec(val);
        if (m) {
            const h = normalizeInfohash(m[1]);
            if (h) return h;
        }
    }
    return null;
}

/** @param {string} infohash 40-hex @param {string} [name] @returns {string} minimal magnet URI */
function magnetFromInfohash(infohash, name) {
    let m = 'magnet:?xt=urn:btih:' + infohash;
    if (name) m += '&dn=' + encodeURIComponent(name);
    return m;
}

module.exports = { normalizeInfohash: normalizeInfohash, infohashFromMagnet: infohashFromMagnet, magnetFromInfohash: magnetFromInfohash };
