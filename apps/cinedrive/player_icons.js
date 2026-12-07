// SPDX-License-Identifier: MIT
'use strict';
// The player's icons, drawn for CINEDRIVE with renderer ops (LINE, ARC, QUAD, RRECT, all anti-aliased by the
// renderer). No picture, no atlas: they cost no picture budget and no room in the shared glyph texture.
// Each icon has a grid [width, height]; it is scaled to its node and centred in it. Line icons have a stroke of 5 in a
// 48 px grid, the seek marks are solid triangles. edge [[px, colour], ...] draws the same shapes px wider under the
// icon: the dark edge that keeps it readable over a bright film.
const ui = require('../../packages/ui');

const W = 5;           // stroke of the line icons

/** Draws in grid units: at (x, y), k px per unit, every shape g px wider on all sides. */
class Pen {
    constructor(w, x, y, k, g, c) { this.w = w; this.x = x; this.y = y; this.k = k; this.g = g; this.c = c; }
    line(xa, ya, xb, yb, width) { const t = this, k = t.k; t.w.line(t.x + xa * k, t.y + ya * k, t.x + xb * k, t.y + yb * k, (width || W) * k + 2 * t.g, t.c); return t; }
    rrect(x, y, w, h, r) { const t = this, k = t.k, g = t.g; t.w.rrect(t.x + x * k - g, t.y + y * k - g, w * k + 2 * g, h * k + 2 * g, r * k + g, t.c); return t; }
    /** x, y, w, h: the outer side (the renderer draws a stroke inside its box). */
    rstroke(x, y, w, h, r, lw) { const t = this, k = t.k, g = t.g; t.w.rstroke(t.x + x * k - g, t.y + y * k - g, w * k + 2 * g, h * k + 2 * g, r * k + g, lw * k + 2 * g, t.c); return t; }
    ring(x, y, r, lw) { const t = this, k = t.k; t.w.arc(t.x + x * k, t.y + y * k, (r - lw / 2) * k - t.g, (r + lw / 2) * k + t.g, 0, 360, t.c); return t; }
    /** A solid triangle with rounded corners: upright side at x from y0 to y1, tip at (tip, middle). */
    triangle(x, tip, y0, y1, round) {
        const t = this, k = t.k, X = t.x + x * k, T = t.x + tip * k, a = t.y + y0 * k, b = t.y + y1 * k;
        if (!t.g) t.w.quad([X, a, T, (a + b) / 2, T, (a + b) / 2, X, b], t.c);      // an edge needs only the outline
        return t.line(x, y0, tip, (y0 + y1) / 2, round).line(tip, (y0 + y1) / 2, x, y1, round).line(x, y1, x, y0, round);
    }
}

const BIG = [48, 48], ONE = [18, 26], TWO = [34, 26];
const ICONS = {
    play: [BIG, p => p.triangle(16, 39, 9.5, 38.5, 5)],
    pause: [BIG, p => p.rrect(10, 7, 10, 34, 3).rrect(28, 7, 10, 34, 3)],
    back: [BIG, p => p.line(41, 24, 7, 24).line(21, 10, 7, 24).line(7, 24, 21, 38)],
    // seek: one triangle for the short step, two for the long one; the seconds stand beside it
    rewind: [ONE, p => p.triangle(15, 3, 3, 23, 4)],
    forward: [ONE, p => p.triangle(3, 15, 3, 23, 4)],
    rewind2: [TWO, p => p.triangle(15, 3, 3, 23, 4).triangle(31, 19, 3, 23, 4)],
    forward2: [TWO, p => p.triangle(3, 15, 3, 23, 4).triangle(19, 31, 3, 23, 4)],
    next: [BIG, p => p.triangle(12, 32, 11, 37, 5).line(41, 10.5, 41, 37.5)],
    // sound: five bars of a level meter
    audio: [BIG, p => p.line(6.5, 20, 6.5, 28).line(15.5, 11, 15.5, 37).line(24.5, 17, 24.5, 31).line(33.5, 8, 33.5, 40).line(42.5, 20, 42.5, 28)],
    close: [BIG, p => p.line(11, 11, 37, 37).line(37, 11, 11, 37)],
    subs: [BIG, p => p.rstroke(4, 7.5, 40, 33, 9, 4.5).line(14, 30, 24, 30, 4.5).line(33, 30, 34, 30, 4.5)],
    // a screen with a stroke through it
    screenOff: [BIG, p => p.rstroke(4, 9, 40, 30, 8, 4.5).line(9, 42, 39, 6, 4.5)],
    alert: [BIG, p => p.ring(24, 24, 19, 4.5).line(24, 14, 24, 26).line(24, 33.5, 24, 34)]
};

class IconNode extends ui.Node {
    // text: the icon's name, so that a tap does not survive play turning into pause (ui_host pressSignature)
    constructor(props) { super('Icon', 'stack', Object.assign({ text: props.name, litWith: !!props.focusColor }, props)); }
    paintSelf(w) {
        const f = this.frame, p = this.props, icon = ICONS[p.name], g = icon[0], k = Math.min(f.w / g[0], f.h / g[1]);
        const x = f.x + (f.w - g[0] * k) / 2, y = f.y + (f.h - g[1] * k) / 2, lit = !!p.focusColor && this.isLit();
        const draw = (grow, c) => icon[1](new Pen(w, x, y, k, grow, c));
        if (p.edge && !lit) p.edge.forEach(e => draw(e[0], e[1]));
        draw(0, lit ? p.focusColor : p.color);
    }
}
/** Size of a seek mark's grid, px at scale 1. */
function sizeOf(name) { return { width: ICONS[name][0][0], height: ICONS[name][0][1] }; }
/** @param {{key: string, name: string, width: number, height: number, color: string, focusColor?: string, edge?: Array}} props */
function Icon(props) { return new IconNode(Object.assign(sizeOf(props.name), props)); }

module.exports = { Icon: Icon, NAMES: Object.keys(ICONS) };
