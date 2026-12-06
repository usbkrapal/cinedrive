// SPDX-License-Identifier: MIT
'use strict';
// SYNTHETIC test posters: deterministic gradients and shapes, no artwork. Used to make the bundled
// test PNG (packages/ui/scripts/make_synthetic_poster.js) and to tint per-card variants in the PoC.

function hsl(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const f = t => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
    return [Math.round(f(h + 1 / 3) * 255), Math.round(f(h) * 255), Math.round(f(h - 1 / 3) * 255)];
}

/**
 * Straight RGBA w x h: a diagonal two-hue gradient, a soft disc and a horizon band.
 * @param {number} w @param {number} h @param {number} seed any integer
 * @returns {{w:number, h:number, rgba:Buffer}}
 */
function makePoster(w, h, seed) {
    const hue = (seed * 47) % 360, a = hsl(hue, 0.55, 0.32), b = hsl(hue + 140, 0.6, 0.12), sun = hsl(hue + 30, 0.8, 0.7);
    const out = Buffer.alloc(w * h * 4), cx = w * 0.62, cy = h * 0.36, r = Math.min(w, h) * 0.22;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const t = Math.min(1, Math.max(0, (x / w) * 0.35 + (y / h) * 0.65));
            let c0 = a[0] + (b[0] - a[0]) * t, c1 = a[1] + (b[1] - a[1]) * t, c2 = a[2] + (b[2] - a[2]) * t;
            const d = Math.sqrt((x - cx) * (x - cx) + (y - cy) * (y - cy));
            const k = d < r ? 1 : d < r * 1.6 ? 1 - (d - r) / (r * 0.6) : 0;
            c0 += (sun[0] - c0) * k * 0.85; c1 += (sun[1] - c1) * k * 0.85; c2 += (sun[2] - c2) * k * 0.85;
            if (y > h * 0.6) { const m = 0.35 + 0.1 * ((Math.floor(y / 6) + seed) % 2); c0 *= m; c1 *= m; c2 *= m; }
            const o = (y * w + x) * 4;
            out[o] = Math.round(c0); out[o + 1] = Math.round(c1); out[o + 2] = Math.round(c2); out[o + 3] = 255;
        }
    }
    return { w: w, h: h, rgba: out };
}

/** Rotates the hue of a straight RGBA picture by `deg` (card variants of the one bundled poster). */
function tint(src, deg) {
    const out = Buffer.alloc(src.rgba.length), rad = deg * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
    // YIQ-style hue rotation matrix (luma kept)
    const m = [0.299 + 0.701 * c + 0.168 * s, 0.587 - 0.587 * c + 0.330 * s, 0.114 - 0.114 * c - 0.497 * s,
        0.299 - 0.299 * c - 0.328 * s, 0.587 + 0.413 * c + 0.035 * s, 0.114 - 0.114 * c + 0.292 * s,
        0.299 - 0.3 * c + 1.25 * s, 0.587 - 0.588 * c - 1.05 * s, 0.114 + 0.886 * c - 0.203 * s];
    const cl = v => v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
    for (let i = 0; i < out.length; i += 4) {
        const r = src.rgba[i], g = src.rgba[i + 1], b = src.rgba[i + 2];
        out[i] = cl(m[0] * r + m[1] * g + m[2] * b); out[i + 1] = cl(m[3] * r + m[4] * g + m[5] * b); out[i + 2] = cl(m[6] * r + m[7] * g + m[8] * b); out[i + 3] = src.rgba[i + 3];
    }
    return { w: src.w, h: src.h, rgba: out };
}

module.exports = { makePoster: makePoster, tint: tint };
