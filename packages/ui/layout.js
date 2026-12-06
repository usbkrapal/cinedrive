// SPDX-License-Identifier: MIT
'use strict';
// A small flex-like layout engine for the retained scene (ARCHITECTURE §6.2: layout is its own pass).
// Two passes: measure(node, availW, availH) -> intrinsic size, arrange(node, x, y, w, h) -> absolute
// frames in logical px (rounded to whole px). Supported:
//   - fixed width/height, minWidth/minHeight, padding (n | [v, h] | [t, r, b, l]), gap;
//   - row / column: justify (start|center|end|spaceBetween) on the main axis, align
//     (start|center|end|stretch) on the cross axis (alignSelf per child), grow (share of free space);
//   - stack: children over each other; child fill: true takes the inner box, else alignX / alignY;
//   - grid: columns, cellWidth / cellHeight (else from the width), gap / rowGap;
//   - scroll: a row (direction 'x') or column ('y') whose content may be larger than the box, moved by
//     node.state.scroll (clamped to the content);
//   - text: natural width, wrapped to maxLines when narrower (needs ctx.text); image: fixed size.
// Arrange marks a node paint-dirty only when its frame (or its text lines) actually changed.

/** @param {any} p @returns {number[]} [top, right, bottom, left] */
function pad(p) {
    if (p == null) return [0, 0, 0, 0];
    if (typeof p === 'number') return [p, p, p, p];
    if (p.length === 2) return [p[0], p[1], p[0], p[1]];
    return [p[0], p[1], p[2], p[3]];
}
function visibleChildren(node) { return node.children.filter(c => c.props.visible !== false); }
function clampMin(v, min) { return min != null && v < min ? min : v; }
function finite(v) { return typeof v === 'number' && isFinite(v); }

function textStyle(node, ctx) {
    const st = node.props.style || (ctx.theme && ctx.theme.type.body) || { size: 30, weight: 'regular' };
    return st;
}

/** Lines of a text node at width w (w Infinity: one natural line). */
function textLines(node, w, ctx) {
    const p = node.props, st = textStyle(node, ctx), s = p.text == null ? '' : String(p.text);
    if (!s) return [];
    if (!finite(w)) return [s];
    if ((p.maxLines || 1) > 1) return ctx.text.wrap(s, st, w, p.maxLines);
    return [ctx.text.ellipsize(s.replace(/\s+/g, ' '), st, w)];
}

/**
 * Intrinsic size of a node given the space offered.
 * @returns {{w:number, h:number}}
 */
function measure(node, availW, availH, ctx) {
    const p = node.props;
    if (p.visible === false) return { w: 0, h: 0 };
    let w, h;
    if (node.kind === 'text') {
        const st = textStyle(node, ctx), lh = ctx.text.metrics(st).lineHeight;
        const natural = ctx.text.measure(String(p.text == null ? '' : p.text).replace(/\s+/g, ' '), st);
        const limit = p.width != null ? p.width : availW;
        w = p.width != null ? p.width : Math.ceil(finite(limit) ? Math.min(natural, limit) : natural);
        h = p.height != null ? p.height : textLines(node, finite(limit) ? Math.max(1, limit) : Infinity, ctx).length * lh;
        return { w: clampMin(w, p.minWidth), h: clampMin(h, p.minHeight) };
    }
    if (node.kind === 'image' || node.kind === 'ring' || node.kind === 'video') {
        w = p.width || 0;
        h = p.height != null ? p.height : (p.aspect ? Math.round(w / p.aspect) : 0);
        return { w: w, h: h };
    }
    const pd = pad(p.padding), px = pd[1] + pd[3], py = pd[0] + pd[2];
    const innerW = (p.width != null ? p.width : availW) - px, innerH = (p.height != null ? p.height : availH) - py;
    const kids = visibleChildren(node), gap = p.gap || 0;
    let cw = 0, ch = 0;
    if (node.kind === 'row' || (node.kind === 'scroll' && p.direction !== 'y')) {
        kids.forEach(c => { const m = measure(c, Infinity, innerH, ctx); cw += m.w; ch = Math.max(ch, m.h); });
        cw += Math.max(0, kids.length - 1) * gap;
    } else if (node.kind === 'column' || node.kind === 'scroll') {
        kids.forEach(c => { const m = measure(c, innerW, Infinity, ctx); ch += m.h; cw = Math.max(cw, m.w); });
        ch += Math.max(0, kids.length - 1) * gap;
    } else if (node.kind === 'stack') {
        kids.forEach(c => { const m = measure(c, innerW, innerH, ctx); cw = Math.max(cw, m.w); ch = Math.max(ch, m.h); });
    } else if (node.kind === 'grid') {
        const g = gridGeometry(node, innerW, ctx);
        cw = g.cols * g.cellW + (g.cols - 1) * g.colGap;
        ch = g.rows * g.cellH + Math.max(0, g.rows - 1) * g.rowGap;
    }
    w = p.width != null ? p.width : cw + px;
    h = p.height != null ? p.height : ch + py;
    if (node.kind === 'scroll') {
        if (p.width == null && p.direction !== 'y' && finite(availW)) w = Math.min(w, availW);
        if (p.height == null && p.direction === 'y' && finite(availH)) h = Math.min(h, availH);
    }
    return { w: clampMin(w, p.minWidth), h: clampMin(h, p.minHeight) };
}

function gridGeometry(node, innerW, ctx) {
    const p = node.props, kids = visibleChildren(node);
    const cols = Math.max(1, p.columns || 1), colGap = p.gap || 0, rowGap = p.rowGap != null ? p.rowGap : colGap;
    let cellW = p.cellWidth;
    if (cellW == null) cellW = finite(innerW) ? Math.floor((innerW - colGap * (cols - 1)) / cols) : kids.reduce((m, c) => Math.max(m, measure(c, Infinity, Infinity, ctx).w), 0);
    let cellH = p.cellHeight;
    if (cellH == null) cellH = kids.reduce((m, c) => Math.max(m, measure(c, cellW, Infinity, ctx).h), 0);
    return { cols: cols, rows: Math.ceil(kids.length / cols), cellW: cellW, cellH: cellH, colGap: colGap, rowGap: rowGap };
}

function setFrame(node, x, y, w, h) {
    x = Math.round(x); y = Math.round(y); w = Math.max(0, Math.round(w)); h = Math.max(0, Math.round(h));
    const f = node.frame;
    if (f.x !== x || f.y !== y || f.w !== w || f.h !== h) {
        node.frame = { x: x, y: y, w: w, h: h };
        node.markPaintDirty();
    }
}

function alignOffset(mode, free) {
    if (mode === 'center') return free / 2;
    if (mode === 'end') return free;
    return 0;
}

/** Lays out children along one axis (row/column and scroll content). */
function arrangeLine(node, kids, horizontal, x0, y0, innerMain, innerCross, ctx, justify) {
    const p = node.props, gap = p.gap || 0;
    const ms = kids.map(c => horizontal ? measure(c, Infinity, innerCross, ctx) : measure(c, innerCross, Infinity, ctx));
    let fixed = 0, grow = 0;
    kids.forEach((c, i) => { if (c.props.grow > 0) grow += c.props.grow; else fixed += horizontal ? ms[i].w : ms[i].h; });
    const gaps = Math.max(0, kids.length - 1) * gap;
    const free = innerMain - fixed - gaps;
    let pos = 0, between = gap;
    if (!grow && finite(innerMain)) {
        if (justify === 'spaceBetween' && kids.length > 1) between = gap + Math.max(0, free) / (kids.length - 1);
        else pos = alignOffset(justify, Math.max(0, free));
    }
    let extent = 0;
    kids.forEach((c, i) => {
        const cp = c.props;
        let main = cp.grow > 0 ? Math.max(0, free) * cp.grow / grow : (horizontal ? ms[i].w : ms[i].h);
        const mode = cp.alignSelf || p.align || 'start';
        let cross;
        if (mode === 'stretch') cross = innerCross;
        else if (horizontal) cross = cp.grow > 0 ? measure(c, main, innerCross, ctx).h : ms[i].h;
        else cross = c.kind === 'text' ? Math.min(ms[i].w, innerCross) : ms[i].w;
        const off = mode === 'stretch' ? 0 : alignOffset(mode, innerCross - cross);
        if (horizontal) arrange(c, x0 + pos, y0 + off, main, cross, ctx);
        else arrange(c, x0 + off, y0 + pos, cross, main, ctx);
        pos += main + (i < kids.length - 1 ? between : 0);
        extent = pos;
    });
    return extent;
}

/** Places a node and its subtree at an absolute rect. */
function arrange(node, x, y, w, h, ctx) {
    const p = node.props;
    if (p.visible === false) return;
    setFrame(node, x, y, w, h);
    if (node.kind === 'text') {
        const lines = textLines(node, node.frame.w, ctx), key = lines.join('\n');
        if (node._linesKey !== key) { node._lines = lines; node._linesKey = key; node.markPaintDirty(); }
        return;
    }
    if (node.kind === 'image' || node.kind === 'ring' || node.kind === 'video') return;
    const f = node.frame, pd = pad(p.padding);
    const ix = f.x + pd[3], iy = f.y + pd[0], iw = f.w - pd[1] - pd[3], ih = f.h - pd[0] - pd[2];
    const kids = visibleChildren(node);
    if (node.kind === 'row') arrangeLine(node, kids, true, ix, iy, iw, ih, ctx, p.justify);
    else if (node.kind === 'column') arrangeLine(node, kids, false, ix, iy, ih, iw, ctx, p.justify);
    else if (node.kind === 'stack') {
        kids.forEach(c => {
            if (c.props.fill) { arrange(c, ix, iy, iw, ih, ctx); return; }
            const m = measure(c, iw, ih, ctx);
            arrange(c, ix + alignOffset(c.props.alignX, iw - m.w), iy + alignOffset(c.props.alignY, ih - m.h), m.w, m.h, ctx);
        });
    } else if (node.kind === 'grid') {
        const g = gridGeometry(node, iw, ctx);
        kids.forEach((c, i) => {
            const col = i % g.cols, row = Math.floor(i / g.cols);
            arrange(c, ix + col * (g.cellW + g.colGap), iy + row * (g.cellH + g.rowGap), g.cellW, g.cellH, ctx);
        });
    } else if (node.kind === 'scroll') {
        const horizontal = p.direction !== 'y';
        const st = node.state;
        // content extent at offset 0 first, then the clamped offset
        const innerMain = horizontal ? iw : ih, innerCross = horizontal ? ih : iw;
        const ms = kids.map(c => horizontal ? measure(c, Infinity, innerCross, ctx) : measure(c, innerCross, Infinity, ctx));
        const content = ms.reduce((a, m) => a + (horizontal ? m.w : m.h), 0) + Math.max(0, kids.length - 1) * (p.gap || 0);
        st.content = content;
        st.viewport = innerMain;
        st.max = Math.max(0, content - innerMain);
        st.scroll = Math.max(0, Math.min(st.max, st.scroll || 0));
        if (horizontal) arrangeLine(node, kids, true, ix - st.scroll, iy, Infinity, ih, ctx, 'start');
        else arrangeLine(node, kids, false, ix, iy - st.scroll, Infinity, iw, ctx, 'start');
    }
}

module.exports = { measure: measure, arrange: arrange, pad: pad };
