// SPDX-License-Identifier: MIT
'use strict';
// Text from baked glyph atlases (ARCHITECTURE §6.5; the renderer has no text engine, MGU_COMPATIBILITY §4.3).
//
// A face module (packages/ui/fonts/*.js, written by tools/bake_fonts.js) is
//   { family, fontName, license, sizes: [{ size, ascent, descent, lineHeight,
//       pieces: [{ key, w, h, alpha: base64(deflate(w*h alpha bytes)) }],
//       glyphs: { codePoint: [piece, x, y, w, h, ox, oy, advance] }, notdef: [...] }] }
// (ox, oy: bitmap offset from the pen position on the baseline; oy is negative above it). Pieces are
// at most 2048 rows; atlases that would be taller are baked as 512-row pieces (glyph_pack.js).
//
// Missing glyphs: the base letter of a canonical decomposition (é -> e), a small map of look-alikes
// (quotes, dashes, spaces), else the font's .notdef box. No shaping, no RTL, no kerning in v1.
const zlib = require('zlib');

/** @typedef {{size:number, weight:string}} TextStyle */

const LOOKALIKE = {
    0x00A0: 0x20, 0x2007: 0x20, 0x2009: 0x20, 0x202F: 0x20, 0x200B: -1, 0x00AD: -1, 0xFEFF: -1,
    0x2010: 0x2D, 0x2011: 0x2D, 0x2012: 0x2013, 0x2015: 0x2014, 0x2212: 0x2D,
    0x2018: 0x27, 0x2019: 0x27, 0x201A: 0x27, 0x201B: 0x27, 0x2032: 0x27,
    0x201C: 0x22, 0x201D: 0x22, 0x201E: 0x22, 0x201F: 0x22, 0x2033: 0x22,
    0x2022: 0xB7, 0x2219: 0xB7, 0x0401: 0x0415, 0x0451: 0x0435, 0x0419: 0x0418, 0x0439: 0x0438
};

/** 32-bit FNV-1a of a string, odd (never 0). */
function hash32(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return (h | 1) >>> 0;
}

/**
 * Atlas id of one piece. The renderer shares atlases by id across apps (kit record.js), so the id
 * covers the content key from the bake, not only family and size.
 */
function atlasIdFor(family, size, pieceIndex, key) {
    return hash32('cinedrive|' + family + '@' + size + '#' + pieceIndex + '|' + key);
}

class TextEngine {
    /**
     * @param {{regular: object, bold: object}} faces face modules by weight
     */
    constructor(faces) {
        if (!faces || !faces.regular) throw new Error('TextEngine: a regular face is required');
        this.faces = { regular: faces.regular, bold: faces.bold || faces.regular };
        /** @type {Map<number, {family:string, size:number, piece:number, w:number, h:number, b64:string, alpha:Buffer|null}>} */
        this.atlases = new Map();
        /** @type {Map<object, number[]>} size entry -> atlas id per piece (the face modules stay untouched) */
        this.pieceIds = new Map();
        Object.keys(this.faces).forEach(weight => {
            const face = this.faces[weight];
            face.sizes.forEach(s => {
                this.pieceIds.set(s, s.pieces.map((p, i) => {
                    const id = atlasIdFor(face.family, s.size, i, p.key);
                    const prev = this.atlases.get(id);
                    if (prev && prev.b64 !== p.alpha) throw new Error('atlas id collision ' + id);
                    this.atlases.set(id, { family: face.family, size: s.size, piece: i, w: p.w, h: p.h, b64: p.alpha, alpha: null });
                    return id;
                }));
            });
        });
        this._widthCache = new Map();
    }

    /** The baked size used for a request: the exact size, else the smallest larger one, else the largest. */
    entry(style) {
        const face = this.faces[style.weight === 'bold' ? 'bold' : 'regular'];
        let best = null;
        for (const s of face.sizes) if (s.size >= style.size && (!best || s.size < best.size)) best = s;
        if (!best) best = face.sizes[face.sizes.length - 1];
        return best;
    }

    /** @returns {{ascent:number, descent:number, lineHeight:number}} in logical px for the style */
    metrics(style) {
        const e = this.entry(style), k = style.size / e.size;
        return { ascent: e.ascent * k, descent: e.descent * k, lineHeight: Math.round(e.lineHeight * k) };
    }

    /** Glyph record for a code point, after the fallbacks; null for an ignorable character. */
    glyph(e, cp) {
        let g = e.glyphs[cp];
        if (g) return g;
        const alt = LOOKALIKE[cp];
        if (alt === -1) return null;
        if (alt !== undefined && e.glyphs[alt]) return e.glyphs[alt];
        let base = -1;
        try { base = String.fromCodePoint(cp).normalize('NFD').codePointAt(0); } catch (err) { base = -1; }
        if (base !== cp && base > 0 && e.glyphs[base]) return e.glyphs[base];
        return e.notdef || e.glyphs[63] || null;
    }

    /** Width of a single line in logical px. */
    measure(str, style) {
        const key = style.weight + '|' + style.size + '|' + str;
        let w = this._widthCache.get(key);
        if (w !== undefined) return w;
        const e = this.entry(style), k = style.size / e.size;
        w = 0;
        for (const ch of String(str)) { const g = this.glyph(e, ch.codePointAt(0)); if (g) w += g[7]; }
        w = w * k;
        if (this._widthCache.size > 4000) this._widthCache.clear();
        this._widthCache.set(key, w);
        return w;
    }

    /** The longest prefix of str (with an ellipsis) that fits maxWidth. */
    ellipsize(str, style, maxWidth) {
        str = String(str);
        if (this.measure(str, style) <= maxWidth) return str;
        const chars = Array.from(str);
        let lo = 0, hi = chars.length;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.measure(chars.slice(0, mid).join('').replace(/\s+$/, '') + '…', style) <= maxWidth) lo = mid; else hi = mid - 1;
        }
        return lo ? chars.slice(0, lo).join('').replace(/\s+$/, '') + '…' : '';
    }

    /**
     * Greedy word wrap into at most maxLines lines; the last line is ellipsized if text remains.
     * Words longer than the width are broken between characters.
     * @returns {string[]}
     */
    wrap(str, style, maxWidth, maxLines) {
        maxLines = maxLines || 1;
        const text = String(str).replace(/\s+/g, ' ').trim();
        if (!text) return [];
        if (!(maxWidth > 0)) return [text];
        const lines = [];
        let line = '';
        for (const w of text.split(' ')) {
            let word = w;
            const tryLine = line ? line + ' ' + word : word;
            if (this.measure(tryLine, style) <= maxWidth) { line = tryLine; continue; }
            if (line) lines.push(line);
            // a word wider than the line: break it between characters
            while (this.measure(word, style) > maxWidth) {
                const chars = Array.from(word);
                let n = 1;
                while (n < chars.length && this.measure(chars.slice(0, n + 1).join(''), style) <= maxWidth) n++;
                if (n >= chars.length) break;
                lines.push(chars.slice(0, n).join(''));
                word = chars.slice(n).join('');
            }
            line = word;
        }
        if (line) lines.push(line);
        if (lines.length <= maxLines) return lines;
        const out = lines.slice(0, maxLines - 1);
        out.push(this.ellipsize(lines.slice(maxLines - 1).join(' '), style, maxWidth));
        return out;
    }

    /**
     * Glyph quads for one line at pen x on baseline y: runs by atlas id, each a flat array of
     * (x y w h u0 v0 u1 v1) per glyph, ready for OpWriter.glyphs().
     * @returns {{runs: Map<number, number[]>, width: number}}
     */
    shape(str, style, x, y) {
        const e = this.entry(style), k = style.size / e.size, runs = new Map();
        let pen = x;
        for (const ch of String(str)) {
            const g = this.glyph(e, ch.codePointAt(0));
            if (!g) continue;
            const gw = g[3], gh = g[4];
            if (gw && gh) {
                const id = this.pieceIds.get(e)[g[0]];
                let q = runs.get(id);
                if (!q) { q = []; runs.set(id, q); }
                q.push(pen + g[5] * k, y + g[6] * k, gw * k, gh * k, g[1], g[2], g[1] + gw, g[2] + gh);
            }
            pen += g[7] * k;
        }
        return { runs: runs, width: pen - x };
    }

    /** Atlas piece for upload (ATLAS message): { w, h, alpha } with the alpha bytes inflated once. */
    atlas(id) {
        const a = this.atlases.get(id);
        if (!a) return null;
        if (!a.alpha) a.alpha = zlib.inflateSync(Buffer.from(a.b64, 'base64'));
        return a;
    }
}

module.exports = { TextEngine: TextEngine, atlasIdFor: atlasIdFor, hash32: hash32 };
