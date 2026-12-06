// SPDX-License-Identifier: MIT
'use strict';
// Geometry, premultiplication and resampling for image.get (docs/CORE_API.md §5).
//
//   geometry(sw, sh, {fit, w?, h?, maxSide = 1024}) -> {crop: {x, y, w, h}, dw, dh}
//     cover   = exactly w x h, centre-cropped (one of w/h missing: like contain)
//     contain = inside the w x h box (a missing side is unbounded up to maxSide), aspect kept
//     none    = natural size, shrunk to fit maxSide
//   premultiply(rgba) in place (straight -> premultiplied alpha)
//   resize(rgba, sw, sh, crop, dw, dh) -> Buffer dw*dh*4
//     separable: area averaging when shrinking (no aliasing on posters), bilinear when enlarging.
//     Run it on premultiplied data so edges of transparent logos do not get dark fringes.
//   premultiplySteps / resizeSteps: the same work as generators (yield every few rows) for
//     slice_runner.runSliced, so Core's IPC loop is not blocked while a big picture is scaled.

const { runSync } = require('./slice_runner');

function clampDim(v, max) { return Math.max(1, Math.min(max, Math.round(v))); }

function geometry(sw, sh, o) {
    const maxSide = o.maxSide || 1024;
    const full = { x: 0, y: 0, w: sw, h: sh };
    const fitInside = (bw, bh) => {
        const s = Math.min(bw / sw, bh / sh);
        return { crop: full, dw: clampDim(sw * s, maxSide), dh: clampDim(sh * s, maxSide) };
    };
    if (o.fit === 'cover' && o.w && o.h) {
        const s = Math.max(o.w / sw, o.h / sh);
        const cw = Math.min(sw, o.w / s), ch = Math.min(sh, o.h / s);
        return { crop: { x: (sw - cw) / 2, y: (sh - ch) / 2, w: cw, h: ch }, dw: o.w, dh: o.h };
    }
    if (o.fit === 'cover' || o.fit === 'contain') {
        if (!o.w && !o.h) return fitInside(Math.min(sw, maxSide), Math.min(sh, maxSide));
        return fitInside(o.w || maxSide, o.h || maxSide);
    }
    return sw <= maxSide && sh <= maxSide ? { crop: full, dw: sw, dh: sh } : fitInside(maxSide, maxSide);
}

function* premultiplySteps(rgba) {
    for (let i = 0; i < rgba.length; i += 4) {
        if ((i & 0x3ffff) === 0 && i > 0) yield;             // every 64 Ki pixels
        const a = rgba[i + 3];
        if (a === 255) continue;
        rgba[i] = Math.round(rgba[i] * a / 255);
        rgba[i + 1] = Math.round(rgba[i + 1] * a / 255);
        rgba[i + 2] = Math.round(rgba[i + 2] * a / 255);
    }
    return rgba;
}
function premultiply(rgba) { return runSync(premultiplySteps(rgba)); }

/** Per output index: source indices and weights along one axis. */
function weights(start, len, srcMax, dlen) {
    const scale = len / dlen, out = [];
    for (let j = 0; j < dlen; j++) {
        const idx = [], wt = [];
        if (scale >= 1) {
            const a = start + j * scale, b = a + scale;
            let total = 0;
            for (let i = Math.floor(a); i < Math.ceil(b) && i < srcMax; i++) {
                const ov = Math.min(b, i + 1) - Math.max(a, i);
                if (ov <= 0 || i < 0) continue;
                idx.push(i); wt.push(ov); total += ov;
            }
            for (let k = 0; k < wt.length; k++) wt[k] /= total || 1;
        } else {
            let c = start + (j + 0.5) * scale - 0.5;
            c = Math.max(start, Math.min(start + len - 1, c));
            const i0 = Math.max(0, Math.min(srcMax - 1, Math.floor(c))), i1 = Math.min(srcMax - 1, i0 + 1), f = c - Math.floor(c);
            idx.push(i0); wt.push(1 - f);
            if (f > 0) { idx.push(i1); wt.push(f); }
        }
        out.push({ idx: idx, wt: wt });
    }
    return out;
}

function* resizeSteps(src, sw, sh, crop, dw, dh) {
    const c = crop || { x: 0, y: 0, w: sw, h: sh };
    if (c.x === 0 && c.y === 0 && c.w === sw && c.h === sh && dw === sw && dh === sh) return Buffer.from(src);
    const y0 = Math.max(0, Math.floor(c.y)), y1 = Math.min(sh, Math.ceil(c.y + c.h));
    const rows = y1 - y0;
    const wx = weights(c.x, c.w, sw, dw);
    const tmp = new Uint8ClampedArray(rows * dw * 4);
    for (let y = 0; y < rows; y++) {
        const so = (y0 + y) * sw * 4, to = y * dw * 4;
        for (let j = 0; j < dw; j++) {
            const e = wx[j];
            let r = 0, g = 0, b = 0, a = 0;
            for (let k = 0; k < e.idx.length; k++) {
                const p = so + e.idx[k] * 4, f = e.wt[k];
                r += src[p] * f; g += src[p + 1] * f; b += src[p + 2] * f; a += src[p + 3] * f;
            }
            const q = to + j * 4;
            tmp[q] = r; tmp[q + 1] = g; tmp[q + 2] = b; tmp[q + 3] = a;
        }
        if ((y & 7) === 7) yield;
    }
    const wy = weights(c.y - y0, c.h, rows, dh);
    const out = Buffer.alloc(dw * dh * 4);
    for (let i = 0; i < dh; i++) {
        const e = wy[i], oo = i * dw * 4;
        for (let j = 0; j < dw; j++) {
            let r = 0, g = 0, b = 0, a = 0;
            for (let k = 0; k < e.idx.length; k++) {
                const p = (e.idx[k] * dw + j) * 4, f = e.wt[k];
                r += tmp[p] * f; g += tmp[p + 1] * f; b += tmp[p + 2] * f; a += tmp[p + 3] * f;
            }
            const q = oo + j * 4;
            out[q] = Math.min(255, Math.round(r)); out[q + 1] = Math.min(255, Math.round(g)); out[q + 2] = Math.min(255, Math.round(b)); out[q + 3] = Math.min(255, Math.round(a));
        }
        if ((i & 7) === 7) yield;
    }
    return out;
}
function resize(src, sw, sh, crop, dw, dh) { return runSync(resizeSteps(src, sw, sh, crop, dw, dh)); }

module.exports = { geometry: geometry, premultiply: premultiply, resize: resize, premultiplySteps: premultiplySteps, resizeSteps: resizeSteps };
