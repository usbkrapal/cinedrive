#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// Bakes the UI's glyph atlases (ARCHITECTURE §6.5) from a TrueType font, with no dependencies:
// a small TrueType reader (cmap 4/12, glyf simple + composite, hmtx, fvar + gvar for variable fonts),
// an anti-aliased scanline rasteriser (signed-area accumulation, non-zero coverage clamped to 1),
// glyph packing with the 2048-row / 512-row piece rule (packages/ui/glyph_pack.js).
// Our own code, written from the OpenType specification; no font tool code copied.
//
//   node tools/bake_fonts.js            write packages/ui/fonts/ui_font_{regular,bold}.js
//   node tools/bake_fonts.js --check    exit 1 if the committed modules differ from a fresh bake
//   node tools/bake_fonts.js --font F [--license L]   another TTF (glyf outlines) and its OFL text;
//                                       see assets/fonts/README.md
// The generated modules carry SPDX OFL-1.1 (they are a derivative of the font, OFL §5); the OFL text
// itself must ship next to them (licenses/Inter-OFL.txt in the release package).
//
// No hinting, no kerning, advances rounded to whole px (crisp text at scale 1).
const fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const { packGlyphs, composePieces } = require('../packages/ui/glyph_pack');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_FONT = path.join(ROOT, 'assets', 'fonts', 'inter', 'Inter-V.ttf');
/** The font's licence text (checked to be the OFL 1.1; the release ships it as licenses/Inter-OFL.txt). */
const DEFAULT_LICENSE = path.join(ROOT, 'assets', 'fonts', 'inter', 'OFL.txt');
const OUT_DIR = path.join(ROOT, 'packages', 'ui', 'fonts');

function range(a, b) { const o = []; for (let c = a; c <= b; c++) o.push(c); return o; }
/** Latin (ASCII + Latin-1 letters and signs), Cyrillic (U+0400-045F), typography and marks used in UI text. */
const CHARSET = [].concat(range(0x20, 0x7e), range(0xa0, 0xff), range(0x400, 0x45f),
    [0x2010, 0x2011, 0x2013, 0x2014, 0x2018, 0x2019, 0x201a, 0x201c, 0x201d, 0x201e, 0x2022, 0x2026, 0x2032, 0x2033,
        0x2116, 0x20bd, 0x20ac, 0x2190, 0x2191, 0x2192, 0x2193, 0x2212, 0x2009, 0x202f,
        0x25cb, 0x25cf]);   // ○ ● radio marks (settings driving mode, wizard language); test: glyph_coverage

/** The faces the UI uses (theme_midnight.js type scale): weight -> axis values and sizes. */
const FACES = [
    { weight: 'regular', family: 'ui-regular', wght: 400, sizes: [24, 30] },
    { weight: 'bold', family: 'ui-bold', wght: 600, sizes: [24, 30, 40, 56] }
];

/* ---------------- TrueType reader ---------------- */
class Font {
    constructor(buf) {
        this.b = buf;
        const n = buf.readUInt16BE(4);
        this.t = {};
        for (let i = 0; i < n; i++) {
            const o = 12 + 16 * i;
            this.t[buf.toString('latin1', o, o + 4)] = { off: buf.readUInt32BE(o + 8), len: buf.readUInt32BE(o + 12) };
        }
        ['head', 'hhea', 'hmtx', 'maxp', 'cmap', 'loca', 'glyf'].forEach(k => { if (!this.t[k]) throw new Error('font lacks table ' + k + ' (TrueType outlines required)'); });
        const head = this.t.head.off, hhea = this.t.hhea.off;
        this.upem = buf.readUInt16BE(head + 18);
        this.longLoca = buf.readInt16BE(head + 50) === 1;
        this.numGlyphs = buf.readUInt16BE(this.t.maxp.off + 4);
        this.ascender = buf.readInt16BE(hhea + 4);
        this.descender = buf.readInt16BE(hhea + 6);
        this.lineGap = buf.readInt16BE(hhea + 8);
        this.numH = buf.readUInt16BE(hhea + 34);
        this.cmap = this._cmap();
        this.axes = this._fvar();
        this.gvar = this.t.gvar ? this._gvarHeader() : null;
    }
    name(id) {
        const t = this.t.name;
        if (!t) return '';
        const b = this.b, o = t.off, count = b.readUInt16BE(o + 2), so = o + b.readUInt16BE(o + 4);
        for (let i = 0; i < count; i++) {
            const r = o + 6 + 12 * i;
            if (b.readUInt16BE(r) === 3 && b.readUInt16BE(r + 4) === 0x409 && b.readUInt16BE(r + 6) === id) {
                const len = b.readUInt16BE(r + 8), off = so + b.readUInt16BE(r + 10), s = [];
                for (let k = 0; k < len; k += 2) s.push(String.fromCharCode(b.readUInt16BE(off + k)));
                return s.join('');
            }
        }
        return '';
    }
    _cmap() {
        const b = this.b, o = this.t.cmap.off, n = b.readUInt16BE(o + 2), map = new Map();
        let best = -1, bestScore = -1;
        for (let i = 0; i < n; i++) {
            const pid = b.readUInt16BE(o + 4 + 8 * i), eid = b.readUInt16BE(o + 6 + 8 * i), off = o + b.readUInt32BE(o + 8 + 8 * i), fmt = b.readUInt16BE(off);
            const score = fmt === 12 && pid === 3 && eid === 10 ? 3 : fmt === 4 && pid === 3 && eid === 1 ? 2 : (fmt === 4 || fmt === 12) && pid === 0 ? 1 : -1;
            if (score > bestScore) { bestScore = score; best = off; }
        }
        if (best < 0) throw new Error('no Unicode cmap (format 4 or 12)');
        const fmt = b.readUInt16BE(best);
        if (fmt === 12) {
            const groups = b.readUInt32BE(best + 12);
            for (let g = 0; g < groups; g++) {
                const r = best + 16 + 12 * g, s = b.readUInt32BE(r), e = b.readUInt32BE(r + 4), gid = b.readUInt32BE(r + 8);
                for (let c = s; c <= e && c <= 0x2ffff; c++) map.set(c, gid + c - s);
            }
        } else {
            const segX2 = b.readUInt16BE(best + 6), ends = best + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ros = deltas + segX2;
            for (let s = 0; s < segX2 / 2; s++) {
                const end = b.readUInt16BE(ends + 2 * s), start = b.readUInt16BE(starts + 2 * s), delta = b.readInt16BE(deltas + 2 * s), ro = b.readUInt16BE(ros + 2 * s);
                for (let c = start; c <= end && c !== 0xffff; c++) {
                    let gid;
                    if (!ro) gid = (c + delta) & 0xffff;
                    else { gid = b.readUInt16BE(ros + 2 * s + ro + 2 * (c - start)); if (gid) gid = (gid + delta) & 0xffff; }
                    if (gid) map.set(c, gid);
                }
            }
        }
        return map;
    }
    _fvar() {
        const t = this.t.fvar;
        if (!t) return [];
        const b = this.b, o = t.off, ao = o + b.readUInt16BE(o + 4), count = b.readUInt16BE(o + 8), size = b.readUInt16BE(o + 10), axes = [];
        for (let i = 0; i < count; i++) {
            const r = ao + i * size;
            axes.push({ tag: b.toString('latin1', r, r + 4), min: b.readInt32BE(r + 4) / 65536, def: b.readInt32BE(r + 8) / 65536, max: b.readInt32BE(r + 12) / 65536 });
        }
        return axes;
    }
    /** Normalized coordinates (-1..1) for user axis values {tag: value}; no avar support (refused if present). */
    coords(user) {
        if (this.t.avar) throw new Error('fonts with avar are not supported by this baker');
        return this.axes.map(a => {
            const v = Math.max(a.min, Math.min(a.max, user && user[a.tag] != null ? user[a.tag] : a.def));
            return v < a.def ? (v - a.def) / (a.def - a.min) : v > a.def ? (v - a.def) / (a.max - a.def) : 0;
        });
    }
    advance(gid) { const i = Math.min(gid, this.numH - 1); return this.b.readUInt16BE(this.t.hmtx.off + 4 * i); }
    lsb(gid) {
        const o = this.t.hmtx.off;
        return gid < this.numH ? this.b.readInt16BE(o + 4 * gid + 2) : this.b.readInt16BE(o + 4 * this.numH + 2 * (gid - this.numH));
    }
    _loca(gid) {
        const o = this.t.loca.off;
        return this.longLoca ? [this.b.readUInt32BE(o + 4 * gid), this.b.readUInt32BE(o + 4 * gid + 4)] : [this.b.readUInt16BE(o + 2 * gid) * 2, this.b.readUInt16BE(o + 2 * gid + 2) * 2];
    }
    /** Raw glyph: {simple: {pts:[{x,y,on}], ends:[]}} or {components: [...]}, plus xMin. */
    _raw(gid) {
        const se = this._loca(gid), b = this.b, g = this.t.glyf.off + se[0];
        if (se[1] <= se[0]) return { pts: [], ends: [], xMin: 0 };
        const nc = b.readInt16BE(g), xMin = b.readInt16BE(g + 2);
        if (nc >= 0) {
            const ends = [];
            for (let i = 0; i < nc; i++) ends.push(b.readUInt16BE(g + 10 + 2 * i));
            const n = nc ? ends[nc - 1] + 1 : 0;
            let p = g + 10 + 2 * nc;
            p += 2 + b.readUInt16BE(p);
            const flags = [];
            while (flags.length < n) {
                const f = b[p++];
                flags.push(f);
                if (f & 8) { let r = b[p++]; while (r-- > 0) flags.push(f); }
            }
            const pts = flags.map(f => ({ x: 0, y: 0, on: !!(f & 1) }));
            let v = 0;
            for (let i = 0; i < n; i++) {
                const f = flags[i];
                if (f & 2) { const d = b[p++]; v += f & 16 ? d : -d; } else if (!(f & 16)) { v += b.readInt16BE(p); p += 2; }
                pts[i].x = v;
            }
            v = 0;
            for (let i = 0; i < n; i++) {
                const f = flags[i];
                if (f & 4) { const d = b[p++]; v += f & 32 ? d : -d; } else if (!(f & 32)) { v += b.readInt16BE(p); p += 2; }
                pts[i].y = v;
            }
            return { pts: pts, ends: ends, xMin: xMin };
        }
        const comps = [];
        let p = g + 10, more = true;
        while (more) {
            const flags = b.readUInt16BE(p), cg = b.readUInt16BE(p + 2);
            p += 4;
            let a1, a2;
            if (flags & 1) { a1 = b.readInt16BE(p); a2 = b.readInt16BE(p + 2); p += 4; } else { a1 = b.readInt8(p); a2 = b.readInt8(p + 1); p += 2; }
            let m = [1, 0, 0, 1];
            const f2 = o => b.readInt16BE(o) / 16384;
            if (flags & 8) { const s = f2(p); m = [s, 0, 0, s]; p += 2; }
            else if (flags & 0x40) { m = [f2(p), 0, 0, f2(p + 2)]; p += 4; }
            else if (flags & 0x80) { m = [f2(p), f2(p + 2), f2(p + 4), f2(p + 6)]; p += 8; }
            comps.push({ gid: cg, dx: flags & 2 ? a1 : 0, dy: flags & 2 ? a2 : 0, m: m });
            more = !!(flags & 0x20);
        }
        return { components: comps, xMin: xMin };
    }
    _gvarHeader() {
        const b = this.b, o = this.t.gvar.off;
        const h = { axisCount: b.readUInt16BE(o + 4), sharedCount: b.readUInt16BE(o + 6), sharedOff: o + b.readUInt32BE(o + 8), glyphCount: b.readUInt16BE(o + 12), flags: b.readUInt16BE(o + 14), dataOff: o + b.readUInt32BE(o + 16), offs: o + 20 };
        h.shared = [];
        for (let i = 0; i < h.sharedCount; i++) { const t = []; for (let a = 0; a < h.axisCount; a++) t.push(b.readInt16BE(h.sharedOff + (i * h.axisCount + a) * 2) / 16384); h.shared.push(t); }
        return h;
    }
    /**
     * Per-point deltas [[dx, dy] x nPoints] for glyph gid at normalized coords (null: none).
     * origPts: the default points (incl. 4 phantom points) for IUP; ends: contour ends (simple glyphs).
     */
    _deltas(gid, coords, origPts, ends) {
        const h = this.gvar;
        if (!h || gid >= h.glyphCount || coords.every(c => c === 0)) return null;
        const b = this.b, long = h.flags & 1;
        const off = i => long ? b.readUInt32BE(h.offs + 4 * i) : b.readUInt16BE(h.offs + 2 * i) * 2;
        const start = off(gid), end = off(gid + 1);
        if (end <= start) return null;
        const base = h.dataOff + start, n = origPts.length;
        let count = b.readUInt16BE(base);
        const sharedPts = count & 0x8000;
        count &= 0x0fff;
        let dataP = base + b.readUInt16BE(base + 2), hp = base + 4;
        let shared = null;
        if (sharedPts) { const r = readPoints(b, dataP); shared = r.points; dataP = r.next; }
        const total = origPts.map(() => [0, 0]);
        let any = false;
        for (let t = 0; t < count; t++) {
            const size = b.readUInt16BE(hp), idx = b.readUInt16BE(hp + 2);
            hp += 4;
            let peak;
            if (idx & 0x8000) { peak = []; for (let a = 0; a < h.axisCount; a++) peak.push(b.readInt16BE(hp + 2 * a) / 16384); hp += 2 * h.axisCount; }
            else peak = h.shared[idx & 0x0fff];
            let istart = null, iend = null;
            if (idx & 0x4000) {
                istart = []; iend = [];
                for (let a = 0; a < h.axisCount; a++) istart.push(b.readInt16BE(hp + 2 * a) / 16384);
                hp += 2 * h.axisCount;
                for (let a = 0; a < h.axisCount; a++) iend.push(b.readInt16BE(hp + 2 * a) / 16384);
                hp += 2 * h.axisCount;
            }
            const chunkEnd = dataP + size;
            let p = dataP, pts = shared;
            if (idx & 0x2000) { const r = readPoints(b, p); pts = r.points; p = r.next; }
            dataP = chunkEnd;
            const scalar = tupleScalar(coords, peak, istart, iend);
            if (!scalar) continue;
            const all = pts === null;
            const k = all ? n : pts.length;
            const xs = readDeltas(b, p, k), ys = readDeltas(b, xs.next, k);
            let d;
            if (all) d = xs.values.map((x, i) => [x, ys.values[i]]);
            else d = iup(origPts, ends, pts, xs.values, ys.values);
            for (let i = 0; i < n; i++) { total[i][0] += d[i][0] * scalar; total[i][1] += d[i][1] * scalar; }
            any = true;
        }
        return any ? total : null;
    }
    /**
     * Outline in font units at the given normalized coords: { contours: [[{x,y,on}]], advance }.
     */
    outline(gid, coords, depth) {
        if ((depth || 0) > 8) throw new Error('composite glyph nesting too deep');
        const raw = this._raw(gid), adv = this.advance(gid), lsb = this.lsb(gid);
        const p0 = raw.xMin - lsb;
        const phantom = [{ x: p0, y: 0 }, { x: p0 + adv, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }];
        if (raw.components) {
            const pts = raw.components.map(c => ({ x: c.dx, y: c.dy })).concat(phantom);
            const d = coords ? this._deltas(gid, coords, pts, null) : null;
            if (d) pts.forEach((pt, i) => { pt.x += d[i][0]; pt.y += d[i][1]; });
            const n = raw.components.length, ox = pts[n].x, contours = [];
            raw.components.forEach((c, i) => {
                const sub = this.outline(c.gid, coords, (depth || 0) + 1);
                sub.contours.forEach(ct => contours.push(ct.map(q => ({ x: c.m[0] * q.x + c.m[2] * q.y + pts[i].x - ox, y: c.m[1] * q.x + c.m[3] * q.y + pts[i].y, on: q.on }))));
            });
            return { contours: contours, advance: pts[n + 1].x - pts[n].x };
        }
        const pts = raw.pts.map(q => ({ x: q.x, y: q.y, on: q.on })).concat(phantom.map(q => ({ x: q.x, y: q.y, on: true })));
        const d = coords ? this._deltas(gid, coords, pts, raw.ends) : null;
        if (d) pts.forEach((pt, i) => { pt.x += d[i][0]; pt.y += d[i][1]; });
        const n = raw.pts.length, ox = pts[n].x, contours = [];
        let s = 0;
        raw.ends.forEach(e => { contours.push(pts.slice(s, e + 1).map(q => ({ x: q.x - ox, y: q.y, on: q.on }))); s = e + 1; });
        return { contours: contours, advance: pts[n + 1].x - pts[n].x };
    }
}

function readPoints(b, p) {
    let count = b[p++];
    if (count === 0) return { points: null, next: p };
    if (count & 0x80) count = ((count & 0x7f) << 8) | b[p++];
    const pts = [];
    let v = 0;
    while (pts.length < count) {
        const c = b[p++], run = (c & 0x7f) + 1, words = c & 0x80;
        for (let i = 0; i < run && pts.length < count; i++) {
            if (words) { v += b.readUInt16BE(p); p += 2; } else v += b[p++];
            pts.push(v);
        }
    }
    return { points: pts, next: p };
}
function readDeltas(b, p, count) {
    const values = [];
    while (values.length < count) {
        const c = b[p++], run = (c & 0x3f) + 1;
        for (let i = 0; i < run && values.length < count; i++) {
            if (c & 0x80) values.push(0);
            else if (c & 0x40) { values.push(b.readInt16BE(p)); p += 2; }
            else values.push(b.readInt8(p++));
        }
    }
    return { values: values, next: p };
}
function tupleScalar(coords, peak, start, end) {
    let s = 1;
    for (let a = 0; a < peak.length; a++) {
        const pk = peak[a], v = coords[a] || 0;
        if (pk === 0) continue;
        if (v === 0) return 0;
        if (start) {
            const st = start[a], en = end[a];
            if (st > pk || pk > en || (st < 0 && en > 0 && pk !== 0)) continue;
            if (v < st || v > en) return 0;
            if (v < pk) s *= (v - st) / (pk - st); else if (v > pk) s *= (en - v) / (en - pk);
        } else {
            if (v < Math.min(0, pk) || v > Math.max(0, pk)) return 0;
            s *= v / pk;
        }
    }
    return s;
}
/** Interpolates untouched points (IUP) per contour; phantom points and untouched contours get 0. */
function iup(orig, ends, pts, xs, ys) {
    const n = orig.length, d = orig.map(() => [0, 0]), touched = new Array(n).fill(false);
    pts.forEach((pi, k) => { if (pi < n) { d[pi] = [xs[k], ys[k]]; touched[pi] = true; } });
    if (!ends) return d;
    let s = 0;
    ends.forEach(e => {
        const idx = [];
        for (let i = s; i <= e; i++) if (touched[i]) idx.push(i);
        if (idx.length === 1) { for (let i = s; i <= e; i++) if (!touched[i]) d[i] = d[idx[0]].slice(); }
        else if (idx.length > 1) {
            for (let k = 0; k < idx.length; k++) {
                const a = idx[k], b = idx[(k + 1) % idx.length];
                let i = a === e ? s : a + 1;
                while (i !== b) {
                    for (let ax = 0; ax < 2; ax++) {
                        const key = ax ? 'y' : 'x', c = orig[i][key], c1 = orig[a][key], c2 = orig[b][key], d1 = d[a][ax], d2 = d[b][ax];
                        let v;
                        if (c1 === c2) v = d1 === d2 ? d1 : 0;
                        else {
                            const lo = Math.min(c1, c2), hi = Math.max(c1, c2), dlo = c1 < c2 ? d1 : d2, dhi = c1 < c2 ? d2 : d1;
                            v = c <= lo ? dlo : c >= hi ? dhi : dlo + (c - lo) / (hi - lo) * (dhi - dlo);
                        }
                        d[i][ax] = v;
                    }
                    i = i === e ? s : i + 1;
                }
            }
        }
        s = e + 1;
    });
    return d;
}

/* ---------------- rasteriser ---------------- */
/** Contours (font units) -> line segments in px (y down), quadratic curves flattened. */
function flatten(contours, scale) {
    const lines = [];
    contours.forEach(ct => {
        if (ct.length < 2) return;
        const pts = ct.map(p => ({ x: p.x * scale, y: -p.y * scale, on: p.on }));
        // start at an on-curve point (or the midpoint of two off-curve points)
        let startI = pts.findIndex(p => p.on), start;
        if (startI < 0) { start = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2, on: true }; startI = 0; pts.splice(1, 0, start); startI = 1; }
        start = pts[startI];
        const seq = pts.slice(startI + 1).concat(pts.slice(0, startI)).concat([start]);
        let cur = start, ctrl = null;
        const quad = (p0, c, p1) => {
            const dd = Math.abs(p0.x - 2 * c.x + p1.x) + Math.abs(p0.y - 2 * c.y + p1.y);
            const steps = Math.max(1, Math.min(32, Math.ceil(Math.sqrt(dd * 4))));
            let px = p0.x, py = p0.y;
            for (let i = 1; i <= steps; i++) {
                const t = i / steps, mt = 1 - t;
                const x = mt * mt * p0.x + 2 * mt * t * c.x + t * t * p1.x, y = mt * mt * p0.y + 2 * mt * t * c.y + t * t * p1.y;
                lines.push([px, py, x, y]); px = x; py = y;
            }
        };
        seq.forEach(p => {
            if (p.on) { if (ctrl) quad(cur, ctrl, p); else lines.push([cur.x, cur.y, p.x, p.y]); cur = p; ctrl = null; }
            else if (ctrl) { const mid = { x: (ctrl.x + p.x) / 2, y: (ctrl.y + p.y) / 2 }; quad(cur, ctrl, mid); cur = mid; ctrl = p; }
            else ctrl = p;
        });
    });
    return lines;
}

/** Coverage bitmap of line segments (px, y down) in a w x h box. */
function rasterize(lines, w, h) {
    const W = w + 2, acc = new Float32Array(W * h + 2);
    lines.forEach(l => {
        let x0 = l[0], y0 = l[1], x1 = l[2], y1 = l[3];
        if (y0 === y1) return;
        let dir = 1;
        if (y0 > y1) { dir = -1; let t = x0; x0 = x1; x1 = t; t = y0; y0 = y1; y1 = t; }
        const dxdy = (x1 - x0) / (y1 - y0);
        let x = x0;
        if (y0 < 0) { x -= y0 * dxdy; y0 = 0; }
        const yEnd = Math.min(y1, h);
        for (let y = Math.floor(y0); y < yEnd; y++) {
            const ls = y * W, dy = Math.min(y + 1, yEnd) - Math.max(y, y0), xn = x + dxdy * dy, d = dy * dir;
            const xa = Math.max(0, Math.min(x, xn)), xb = Math.max(0, Math.max(x, xn));
            const xaf = Math.floor(xa), xai = xaf, xbc = Math.ceil(xb), xbi = xbc;
            if (xbi <= xai + 1) {
                const xmf = 0.5 * (x + xn) - xaf;
                acc[ls + xai] += d - d * xmf;
                acc[ls + xai + 1] += d * xmf;
            } else {
                const s = 1 / (xb - xa), x0f = xa - xaf, a0 = 0.5 * s * (1 - x0f) * (1 - x0f), x1f = xb - xbc + 1, am = 0.5 * s * x1f * x1f;
                acc[ls + xai] += d * a0;
                if (xbi === xai + 2) acc[ls + xai + 1] += d * (1 - a0 - am);
                else {
                    const a1 = s * (1.5 - x0f);
                    acc[ls + xai + 1] += d * (a1 - a0);
                    for (let xi = xai + 2; xi < xbi - 1; xi++) acc[ls + xi] += d * s;
                    const a2 = a1 + (xbi - xai - 3) * s;
                    acc[ls + xbi - 1] += d * (1 - a2 - am);
                }
                acc[ls + xbi] += d * am;
            }
            x = xn;
        }
    });
    const out = Buffer.alloc(w * h);
    for (let y = 0; y < h; y++) {
        let sum = 0;
        for (let xx = 0; xx < W; xx++) {
            sum += acc[y * W + xx];
            if (xx < w) out[y * w + xx] = Math.min(255, Math.round(Math.min(1, Math.abs(sum)) * 255));
        }
    }
    return out;
}

/** One glyph at a pixel size: { w, h, ox, oy, adv, alpha } (ox/oy from pen on the baseline). */
function renderGlyph(font, gid, coords, size) {
    const scale = size / font.upem, o = font.outline(gid, coords), adv = Math.round(o.advance * scale);
    const lines = flatten(o.contours, scale);
    if (!lines.length) return { w: 0, h: 0, ox: 0, oy: 0, adv: adv, alpha: Buffer.alloc(0) };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    lines.forEach(l => { minX = Math.min(minX, l[0], l[2]); maxX = Math.max(maxX, l[0], l[2]); minY = Math.min(minY, l[1], l[3]); maxY = Math.max(maxY, l[1], l[3]); });
    const ox = Math.floor(minX), oy = Math.floor(minY), w = Math.ceil(maxX) - ox + 1, h = Math.ceil(maxY) - oy + 1;
    const alpha = rasterize(lines.map(l => [l[0] - ox, l[1] - oy, l[2] - ox, l[3] - oy]), w, h);
    return { w: w, h: h, ox: ox, oy: oy, adv: adv, alpha: alpha };
}

/* ---------------- bake ---------------- */
function bakeSize(font, coords, size, charset) {
    const scale = size / font.upem, bitmaps = new Map(), metrics = {};
    const items = [];
    const add = (id, gid) => {
        const g = renderGlyph(font, gid, coords, size);
        metrics[id] = g;
        if (g.w && g.h) { bitmaps.set(id, g); items.push({ id: id, w: g.w, h: g.h }); }
    };
    charset.forEach(cp => { const gid = font.cmap.get(cp); if (gid) add(cp, gid); });
    add('notdef', 0);
    const pack = packGlyphs(items);
    const pieces = composePieces(pack, bitmaps);
    const glyph = id => { const g = metrics[id], pl = pack.place.get(id) || { piece: 0, x: 0, y: 0 }; return [pl.piece, pl.x, pl.y, g.w, g.h, g.ox, g.oy, g.adv]; };
    const glyphs = {};
    Object.keys(metrics).filter(k => k !== 'notdef').map(Number).sort((a, b) => a - b).forEach(cp => { glyphs[cp] = glyph(cp); });
    return {
        size: size,
        ascent: Math.round(font.ascender * scale), descent: Math.round(-font.descender * scale),
        lineHeight: Math.round((font.ascender - font.descender + font.lineGap) * scale),
        pieces: pieces.map((a, i) => ({ key: crypto.createHash('sha1').update(a).digest('hex').slice(0, 12), w: pack.pieces[i].w, h: pack.pieces[i].h, alpha: zlib.deflateSync(a, { level: 9 }).toString('base64') })),
        glyphs: glyphs, notdef: glyph('notdef')
    };
}

function bakeFace(font, face, fontInfo) {
    const coords = font.axes.length ? font.coords({ wght: face.wght }) : null;
    const sizes = face.sizes.map(s => bakeSize(font, coords, s, CHARSET));
    return {
        family: face.family, weight: face.weight, fontName: fontInfo.name, fontVersion: fontInfo.version,
        fontSha256: fontInfo.sha256, axes: font.axes.length ? { wght: face.wght } : null, license: 'OFL-1.1',
        copyright: fontInfo.copyright, sizes: sizes
    };
}

function moduleText(face) {
    // alpha strings change only when the font or the rasteriser changes; zlib output may differ between
    // Node versions, so --check compares the decoded pixels, not these bytes
    return '// SPDX-License-Identifier: OFL-1.1\n\'use strict\';\n' +
        '// GENERATED by tools/bake_fonts.js - do not edit. Glyph atlases of ' + face.fontName + ' ' + face.fontVersion + '\n' +
        '// (' + (face.axes ? 'wght ' + face.axes.wght : 'static') + '), a derivative of the font, licensed under the SIL Open Font\n' +
        '// License 1.1, not under the project\'s MIT licence. The licence text (assets/fonts/inter/OFL.txt)\n' +
        '// must ship with every copy of this file (licenses/Inter-OFL.txt in the release). ' + face.copyright + '\n' +
        'module.exports = ' + JSON.stringify(face) + ';\n';
}

function fontInfo(file, buf, font, licenseFile) {
    const licenseText = fs.readFileSync(licenseFile, 'utf8');
    if (!/SIL OPEN FONT LICENSE Version 1\.1/.test(licenseText)) throw new Error(licenseFile + ': not the OFL 1.1 text');
    return {
        name: font.name(1) || path.basename(file), version: (font.name(5) || '').replace(/;.*$/, ''),
        copyright: font.name(0), sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
}

/** Bakes all faces; returns { file: text } for packages/ui/fonts. */
function bakeAll(fontFile, licenseFile) {
    const buf = fs.readFileSync(fontFile), font = new Font(buf), info = fontInfo(fontFile, buf, font, licenseFile || DEFAULT_LICENSE);
    const out = {};
    FACES.forEach(face => { out['ui_font_' + face.weight + '.js'] = { face: bakeFace(font, face, info) }; });
    Object.keys(out).forEach(k => { out[k].text = moduleText(out[k].face); });
    return out;
}

/** Decoded comparison of two face objects (pixels and metrics; not the deflate bytes). */
function sameFace(a, b) {
    const strip = f => JSON.stringify(Object.assign({}, f, { sizes: f.sizes.map(s => Object.assign({}, s, { pieces: s.pieces.map(p => ({ key: p.key, w: p.w, h: p.h })) })) }));
    if (strip(a) !== strip(b)) return false;
    return a.sizes.every((s, i) => s.pieces.every((p, j) => zlib.inflateSync(Buffer.from(p.alpha, 'base64')).equals(zlib.inflateSync(Buffer.from(b.sizes[i].pieces[j].alpha, 'base64')))));
}

module.exports = { Font: Font, renderGlyph: renderGlyph, rasterize: rasterize, flatten: flatten, bakeAll: bakeAll, sameFace: sameFace, tupleScalar: tupleScalar, iup: iup, readPoints: readPoints, readDeltas: readDeltas, CHARSET: CHARSET, FACES: FACES, DEFAULT_FONT: DEFAULT_FONT, DEFAULT_LICENSE: DEFAULT_LICENSE, OUT_DIR: OUT_DIR };

if (require.main === module) {
    const args = process.argv.slice(2), fi = args.indexOf('--font'), li = args.indexOf('--license');
    const file = fi >= 0 ? path.resolve(args[fi + 1]) : DEFAULT_FONT;
    const baked = bakeAll(file, li >= 0 ? path.resolve(args[li + 1]) : DEFAULT_LICENSE);
    if (args.indexOf('--check') >= 0) {
        let ok = true;
        Object.keys(baked).forEach(name => {
            const p = path.join(OUT_DIR, name);
            let committed = null;
            try { committed = require(p); } catch (e) { committed = null; }
            if (!committed || !sameFace(committed, baked[name].face)) { ok = false; console.log('stale: packages/ui/fonts/' + name); }
        });
        console.log(ok ? 'font atlases up to date' : 'run: node tools/bake_fonts.js');
        process.exit(ok ? 0 : 1);
    }
    if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR);
    Object.keys(baked).forEach(name => {
        fs.writeFileSync(path.join(OUT_DIR, name), baked[name].text);
        const f = baked[name].face;
        console.log(name + ': ' + f.sizes.map(s => s.size + 'px ' + s.pieces.map(p => p.w + 'x' + p.h).join('+') + ' (' + Object.keys(s.glyphs).length + ' glyphs)').join(', ') + ', ' + Math.round(baked[name].text.length / 1024) + ' KiB');
    });
}
