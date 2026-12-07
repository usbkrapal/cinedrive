// SPDX-License-Identifier: MIT
'use strict';
// Retained scene graph (ARCHITECTURE §6.2). Every node keeps the op words it recorded for itself;
// a change marks only that node paint-dirty (visual props) or the tree layout-dirty (size inputs).
// A frame is the concatenation of the cached buffers in paint order, plus CLIP ops for scroll
// views and the focus ring on top. Layout runs only when something that affects size changed, and
// re-records only nodes whose frame really moved (layout.js setFrame). Scrolling moves the frames of the
// scroll view's content without a layout (scrollBy).
//
// Node types (factories below): Screen, Container (column), Row, Column, Stack, Grid, ScrollView,
// Text, Image, Video, Button, FocusRing.
// The focus ring goes round the focused node, or round its child named by props.ringKey (a poster card
// rings only its poster, not the caption under it: TASKS U-18).
// For content over a picture (the player): halo / focusHalo [[px, colour], ...] draws the node's box grown by px under
// it (focusHalo instead while focused); a text's edge [[px, colour], ...] draws eight dark copies px away
// on a circle under the glyphs, one GLYPHS op per entry. litWith: the node follows the focus of the button around it
// (focusBackground, focusHalo, a text's focusColor). ringGrow: the ring's box is that many px larger on each side (the
// renderer draws the ring inside its box). scene.quiet: focus stays where it is but is not drawn.
const { OpWriter } = require('./op_writer');
const layout = require('./layout');

// props that change sizes (layout pass); anything else only repaints the node
const LAYOUT_PROPS = ['width', 'height', 'minWidth', 'minHeight', 'padding', 'gap', 'rowGap', 'align', 'justify', 'grow',
    'alignSelf', 'alignX', 'alignY', 'fill', 'shrink', 'visible', 'text', 'style', 'maxLines', 'columns', 'cellWidth', 'cellHeight', 'direction', 'aspect'];

let seq = 0;

class Node {
    /**
     * @param {string} type public type name (Screen, Row, ...)
     * @param {string} kind layout kind: row | column | stack | grid | scroll | text | image | ring
     * @param {object} [props]
     */
    constructor(type, kind, props) {
        this.type = type;
        this.kind = kind;
        this.props = Object.assign({}, props || {});
        this.key = this.props.key != null ? String(this.props.key) : type.toLowerCase() + '#' + (++seq);
        this.children = [];
        this.parent = null;
        this.scene = null;
        this.frame = { x: 0, y: 0, w: 0, h: 0 };
        this.state = { scroll: 0 };
        this.focused = false;
        this.pressed = false;
        this._rec = null;          // { words, atlases, pictures } recorded for this node only
        this._dirty = true;
    }
    /** Adds children (arrays are flattened one level; null skipped). */
    add() {
        for (let i = 0; i < arguments.length; i++) {
            const a = arguments[i];
            (Array.isArray(a) ? a : [a]).forEach(c => {
                if (!c) return;
                c.parent = this;
                this.children.push(c);
                if (this.scene) this.scene._attach(c);
            });
        }
        this.markLayoutDirty();
        return this;
    }
    /** Inserts nodes before a child (null: at the end). */
    insert(nodes, before) {
        const i = before ? this.children.indexOf(before) : -1;
        nodes.forEach(c => { c.parent = this; if (this.scene) this.scene._attach(c); });
        this.children.splice.apply(this.children, [i < 0 ? this.children.length : i, 0].concat(nodes));
        this.markLayoutDirty();
        return this;
    }
    remove(node) {
        const i = this.children.indexOf(node);
        if (i < 0) return this;
        this.children.splice(i, 1);
        node.parent = null;
        if (this.scene) this.scene._detach(node);
        this.markLayoutDirty();
        return this;
    }
    removeAll() {
        this.children.forEach(c => { c.parent = null; if (this.scene) this.scene._detach(c); });
        this.children = [];
        this.markLayoutDirty();
        return this;
    }
    /** Changes props; size-affecting ones schedule a layout, others a repaint of this node. */
    set(props) {
        let lay = false, paint = false;
        Object.keys(props).forEach(k => {
            if (this.props[k] === props[k]) return;
            this.props[k] = props[k];
            if (LAYOUT_PROPS.indexOf(k) >= 0) lay = true; else paint = true;
        });
        if (lay) this.markLayoutDirty();
        if (paint || lay) this.markPaintDirty();
        return this;
    }
    markPaintDirty() {
        this._dirty = true;
        if (this.scene) this.scene.dirty = true;
    }
    markLayoutDirty() {
        if (this.scene) { this.scene.needsLayout = true; this.scene.dirty = true; }
    }
    /** Nearest ancestor (or self) matching fn. */
    closest(fn) { let n = this; while (n) { if (fn(n)) return n; n = n.parent; } return null; }
    isShown() { let n = this; while (n) { if (n.props.visible === false) return false; n = n.parent; } return true; }
    /** Depth-first, paint order. */
    walk(fn) { fn(this); this.children.forEach(c => c.walk(fn)); }

    /** Drawn as focused: itself, or with litWith the button around it. */
    isLit() {
        if (!this.scene || this.scene.quiet) return false;
        const n = this.props.litWith ? this.closest(p => !!p.props.focusable) : this;
        return !!n && n.focused;
    }
    /** Records this node's own drawing (not its children). */
    paintSelf(w, ctx) {
        const p = this.props, f = this.frame, t = ctx.theme, lit = this.isLit();
        const bg = lit && p.focusBackground ? p.focusBackground : this.pressed && p.pressBackground ? p.pressBackground : p.background;
        const r = p.radius || 0, halo = lit && p.focusHalo ? p.focusHalo : p.halo;
        if (halo) halo.forEach(h => w.rrect(f.x - h[0], f.y - h[0], f.w + 2 * h[0], f.h + 2 * h[0], r + h[0], h[1]));
        if (p.gradient) w.card(f.x, f.y, f.w, f.h, r, p.gradient);
        else if (bg) { if (r) w.rrect(f.x, f.y, f.w, f.h, r, bg); else w.rect(f.x, f.y, f.w, f.h, bg); }
        if (p.border && p.border.width && !(lit && p.focusHalo)) w.rstroke(f.x + p.border.width / 2, f.y + p.border.width / 2, f.w - p.border.width, f.h - p.border.width, Math.max(0, r - p.border.width / 2), p.border.width, p.border.color || (t && t.colors.outline));
    }
}

class TextNode extends Node {
    constructor(props) { super('Text', 'text', props); this._lines = []; this._linesKey = null; }
    paintSelf(w, ctx) {
        super.paintSelf(w, ctx);
        const p = this.props, f = this.frame, st = p.style || ctx.theme.type.body;
        const m = ctx.text.metrics(st), lh = m.lineHeight;
        const lit = !!p.focusColor && this.isLit(), color = lit ? p.focusColor : p.color || ctx.theme.colors.text;
        // baseline: the line box centred on ascent + descent
        const base = f.y + (lh - (m.ascent + m.descent)) / 2 + m.ascent;
        (this._lines || []).forEach((line, i) => {
            const lw = ctx.text.measure(line, st);
            const x = p.textAlign === 'center' ? f.x + (f.w - lw) / 2 : p.textAlign === 'right' ? f.x + f.w - lw : f.x;
            const shaped = ctx.text.shape(line, st, Math.round(x), Math.round(base + i * lh));
            if (p.edge && !lit) p.edge.forEach(e => shaped.runs.forEach((quads, id) => w.glyphs(id, e[1], around(quads, e[0]))));
            shaped.runs.forEach((quads, id) => w.glyphs(id, color, quads));
        });
    }
}

/** The glyph quads eight times, on a circle d px around their place. */
function around(quads, d) {
    const out = [], e = d * Math.SQRT1_2;
    [[-d, 0], [d, 0], [0, -d], [0, d], [-e, -e], [e, -e], [-e, e], [e, e]].forEach(o => quads.forEach((v, i) => out.push(i % 8 === 0 ? v + o[0] : i % 8 === 1 ? v + o[1] : v)));
    return out;
}

/** Pictures can be drawn: a cache exists and the renderer takes native pictures (ctx.pictures !== false). */
function picturesOn(ctx) { return !!ctx.images && ctx.pictures !== false; }

class ImageNode extends Node {
    constructor(props) { super('Image', 'image', props); this._pictureId = 0; }
    /** The picture id this node would draw now (0: none yet). */
    currentPicture(ctx) { return picturesOn(ctx) && this.props.picture ? ctx.images.idFor(this.props.picture) : 0; }
    /**
     * Drawn as a placeholder although its picture may be had now: the cache refused it for lack of room
     * (not a failed load). Such a node is recorded again on every frame drawn, so it gets the picture
     * once room frees up (the cache keeps the refused data and retries only when room may have changed, U-16).
     */
    wantsRetry(ctx) {
        const k = this.props.picture;
        return !this._pictureId && !!k && picturesOn(ctx) && !(ctx.images.failed && ctx.images.failed.has(k));
    }
    paintSelf(w, ctx) {
        const p = this.props, f = this.frame, id = picturesOn(ctx) && p.picture ? ctx.images.acquire(p.picture) : 0;
        this._pictureId = id || 0;
        if (id) w.picture(f.x, f.y, f.w, f.h, p.radius || 0, id);
        else w.rrect(f.x, f.y, f.w, f.h, p.radius || 0, p.placeholder || ctx.theme.colors.surfaceHigh);
    }
}

/**
 * Video (op 19): props.videoId names the video (VIDEO message, RenderLink.setVideo); drawn only while
 * props.active is true. Otherwise only its background (if any) is drawn: the picture is gone from the
 * very next frame when the park gate closes (ADR-0020). Sized like an image (width/height or fill).
 */
class VideoNode extends Node {
    constructor(props) { super('Video', 'video', props); }
    paintSelf(w, ctx) {
        super.paintSelf(w, ctx);
        const p = this.props, f = this.frame;
        if (p.active === true && p.videoId > 0) w.video(f.x, f.y, f.w, f.h, p.radius || 0, p.videoId);
    }
}

class RingNode extends Node {
    constructor(props) { super('FocusRing', 'ring', props); this.target = null; this.rect = null; }
    paintSelf(w, ctx) {
        if (!this.rect) return;
        const fo = ctx.theme.focus, r = this.rect;
        w.rstroke(r.x, r.y, r.w, r.h, r.r, fo.width, this.props.color || fo.color);
    }
}

/* ---------------- factories ---------------- */
function Screen(props) { return new Node('Screen', 'stack', props); }
function Container(props) { return new Node('Container', (props && props.direction) === 'row' ? 'row' : 'column', props); }
function Row(props) { return new Node('Row', 'row', props); }
function Column(props) { return new Node('Column', 'column', props); }
function Stack(props) { return new Node('Stack', 'stack', props); }
function Grid(props) { return new Node('Grid', 'grid', props); }
function ScrollView(props) { const n = new Node('ScrollView', 'scroll', props); n.clips = true; return n; }
function Text(props) { return new TextNode(props); }
function Image(props) { return new ImageNode(props); }
function FocusRing(props) { return new RingNode(props); }
function Video(props) { return new VideoNode(props); }
/**
 * Button: a focusable row with a centred label. props.label, props.variant ('primary' | 'secondary' |
 * 'ghost' | 'rail' | 'card'), props.onPress; the theme gives the colours (applyButtonTheme).
 * Extra children (a poster, a caption) can be added instead of a label.
 */
function Button(props, theme) {
    const p = Object.assign({ focusable: true, align: 'center', justify: 'center' }, props || {});
    if (theme) applyButtonTheme(p, theme);
    const b = new Node('Button', p.direction === 'column' ? 'column' : 'row', p);
    if (p.label != null) b.add(Text({ key: b.key + ':label', text: p.label, style: p.labelStyle || (theme ? theme.type.bodyStrong : undefined), color: p.labelColor, textAlign: 'center' }));
    return b;
}
function applyButtonTheme(p, t) {
    const c = t.colors, v = p.variant || 'secondary';
    if (p.minHeight == null) p.minHeight = t.touch.minTarget;
    if (v === 'card') { if (p.radius == null) p.radius = t.radius.md; return; }
    if (p.padding == null) p.padding = [0, t.space(4)];
    if (p.radius == null) p.radius = v === 'rail' ? t.radius.md : t.radius.pill;
    if (v === 'primary') { p.background = p.background || c.accent; p.focusBackground = p.focusBackground || c.accentHi; p.labelColor = p.labelColor || c.bg; }
    else if (v === 'secondary') { p.background = p.background || c.surfaceHigh; p.focusBackground = p.focusBackground || c.outline; p.labelColor = p.labelColor || c.text; }
    else if (v === 'rail') { p.focusBackground = p.focusBackground || c.surfaceHigh; p.labelColor = p.labelColor || c.text; p.justify = p.justify === 'center' ? 'start' : p.justify; }
    else { p.focusBackground = p.focusBackground || c.surfaceHigh; p.labelColor = p.labelColor || c.text; }
}

/* ---------------- the scene ---------------- */
function intersect(a, b) {
    if (!a) return b;
    if (!b) return a;
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
    return { x: x, y: y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
}
function overlaps(f, c) { return !c || (f.x < c.x + c.w && f.x + f.w > c.x && f.y < c.y + c.h && f.y + f.h > c.y); }
function inside(f, x, y) { return x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h; }

class Scene {
    /**
     * @param {{text: object, theme: object, images?: object}} ctx shared by layout and paint
     */
    constructor(ctx) {
        this.ctx = ctx;
        this.root = null;
        this.ring = FocusRing({ key: '__focus_ring' });
        this.ring.scene = this;
        this.viewport = { w: 0, h: 0 };
        this.dirty = true;
        this.needsLayout = true;
        this.byKey = new Map();
        this.out = new OpWriter(16384);
        this.tmp = new OpWriter(1024);
        this.stats = { frames: 0, recorded: 0, layouts: 0, scrolls: 0 };
        this.focusTarget = null;     // set by the focus engine
        this.quiet = false;          // setQuiet
    }
    _attach(n) { n.walk(c => { c.scene = this; this.byKey.set(c.key, c); c._dirty = true; }); }
    _detach(n) { n.walk(c => { if (this.byKey.get(c.key) === c) this.byKey.delete(c.key); c.scene = null; }); }
    setRoot(root) {
        if (this.root) this._detach(this.root);
        this.root = root;
        if (root) this._attach(root);
        this.needsLayout = true; this.dirty = true;
        this.focusTarget = null;
        return this;
    }
    setViewport(w, h) {
        if (this.viewport.w === w && this.viewport.h === h) return;
        this.viewport = { w: w, h: h };
        this.needsLayout = true; this.dirty = true;
    }
    find(key) { return this.byKey.get(String(key)) || null; }
    layout() {
        if (!this.root || !this.needsLayout) return;
        this.needsLayout = false;
        this.stats.layouts++;
        layout.arrange(this.root, 0, 0, this.viewport.w, this.viewport.h, this.ctx);
        this._placeRing();
    }
    /** Clip rect in effect for a node (intersection of its clipping ancestors), null: none. */
    clipOf(node) {
        let c = null, n = node.parent;
        while (n) { if (n.clips) c = intersect(c, n.frame); n = n.parent; }
        return c;
    }
    _placeRing() {
        const t = this.focusTarget, ring = this.ring, fo = this.ctx.theme.focus;
        let rect = null;
        if (t && t.scene === this && !this.quiet && t.isShown()) {
            const sub = t.props.ringKey ? this.find(t.props.ringKey) : null;
            const box = sub && sub.isShown() ? sub : t;
            const f = box.frame, o = t.props.ringGrow || fo.offset + fo.width / 2;
            rect = { x: f.x - o, y: f.y - o, w: f.w + 2 * o, h: f.h + 2 * o, r: (box.props.radius || 0) + o };
        }
        const same = (a, b) => (!a && !b) || (a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.r === b.r);
        if (!same(rect, ring.rect)) { ring.rect = rect; ring.markPaintDirty(); }
    }
    /** The focus engine moved focus: restyle the two nodes and move the ring. */
    setFocusTarget(node) {
        if (this.focusTarget === node) return;
        if (this.focusTarget) { this.focusTarget.focused = false; this._restyle(this.focusTarget); }
        this.focusTarget = node;
        if (node) { node.focused = true; this._restyle(node); }
        this._placeRing();
    }
    /** The button and what inside it follows its focus. */
    _restyle(node) { node.walk(n => { if (n === node || n.props.litWith) n.markPaintDirty(); }); }
    /** Focus is kept but not drawn (the player while it is used by touch). */
    setQuiet(on) {
        if (this.quiet === !!on) return;
        this.quiet = !!on;
        if (this.focusTarget) this._restyle(this.focusTarget);
        this._placeRing();
    }
    _record(node) {
        const w = this.tmp.reset();
        node.paintSelf(w, this.ctx);
        node._rec = { words: new Uint32Array(w.words()), atlases: Array.from(w.atlases), pictures: Array.from(w.pictures) };
        node._dirty = false;
        this.stats.recorded++;
    }
    /**
     * Lays out if needed and assembles the frame.
     * @returns {{words: Uint32Array, atlases: Set<number>, pictures: Set<number>, recorded: number}}
     */
    render() {
        const before = this.stats.recorded;
        this.layout();
        if (this.ctx.images && this.ctx.images.beginFrame) this.ctx.images.beginFrame();
        const out = this.out.reset();
        out.clear(0);                       // see-through outside what the app draws (HMI strip, back column)
        if (this.root) this._paint(this.root, null, out);
        const ring = this.ring;
        if (ring.rect) {
            if (ring._dirty || !ring._rec) this._record(ring);
            const c = this.focusTarget ? this.clipOf(this.focusTarget) : null, fo = this.ctx.theme.focus, o = fo.offset + fo.width;
            if (c) out.clip(c.x - o, c.y - o, c.w + 2 * o, c.h + 2 * o);
            out.append(ring._rec.words, ring._rec.atlases, ring._rec.pictures);
            if (c) out.noclip();
        }
        if (this.ctx.images && this.ctx.images.endFrame) this.ctx.images.endFrame();
        this.dirty = false;
        this.stats.frames++;
        return { words: out.words(), atlases: out.atlases, pictures: out.pictures, recorded: this.stats.recorded - before };
    }
    _paint(node, clip, out) {
        if (node.props.visible === false) return;
        if (!overlaps(node.frame, clip)) return;          // culled: not drawn, its pictures not used
        if (node.kind === 'image' && !node._dirty && (node._pictureId !== node.currentPicture(this.ctx) || node.wantsRetry(this.ctx))) node._dirty = true;
        if (node._dirty || !node._rec) this._record(node);
        else if (this.ctx.images && node._rec.pictures.length) node._rec.pictures.forEach(id => this.ctx.images.touchId(id));
        out.append(node._rec.words, node._rec.atlases, node._rec.pictures);
        if (!node.children.length) return;
        if (node.clips) {
            const c = intersect(clip, node.frame);
            out.clip(c.x, c.y, c.w, c.h);
            node.children.forEach(ch => this._paint(ch, c, out));
            if (clip) out.clip(clip.x, clip.y, clip.w, clip.h); else out.noclip();
        } else node.children.forEach(ch => this._paint(ch, clip, out));
    }
    /**
     * The shown focusTrap node (a dialog) that owns the input, null: none. The last one in tree order, the
     * same one focus.js keeps the knob in; touch (hitTest, scrollAt) reaches nothing outside it.
     */
    activeTrap() {
        const visit = n => {
            if (n.props.visible === false) return null;
            for (let i = n.children.length - 1; i >= 0; i--) { const t = visit(n.children[i]); if (t) return t; }
            return n.props.focusTrap ? n : null;
        };
        return this.root ? visit(this.root) : null;
    }
    /** The topmost focusable / pressable node under a point (logical px), honouring clips and an open dialog. */
    hitTest(x, y) {
        let hit = null;
        const visit = (n, clip) => {
            if (n.props.visible === false) return;
            const c = n.clips ? intersect(clip, n.frame) : clip;
            if (clip && !inside(clip, x, y)) return;
            if ((n.props.focusable || n.props.onPress) && inside(n.frame, x, y) && n.props.disabled !== true) hit = n;
            n.children.forEach(ch => visit(ch, c));
        };
        const trap = this.activeTrap();
        if (trap) visit(trap, this.clipOf(trap));
        else if (this.root) visit(this.root, null);
        return hit;
    }
    /** The innermost scroll view under a point (drag scrolling), inside an open dialog only its own. */
    scrollAt(x, y) {
        let hit = null;
        const visit = n => {
            if (n.props.visible === false || !inside(n.frame, x, y)) return;
            if (n.kind === 'scroll') hit = n;
            n.children.forEach(visit);
        };
        const top = this.activeTrap() || this.root;
        if (top) visit(top);
        return hit;
    }
}

/**
 * Moves a scroll view by delta px (clamped to the content); returns true if the offset changed.
 * Scrolling is not a layout: when the scene is laid out, the content is moved by the change of the whole-px
 * offset (state.applied, see layout.js) and the moved nodes are re-recorded when drawn; sizes, text lines
 * and everything outside the scroll view stay as they are. Frames stay absolute, so hit testing, culling,
 * the clip and the focus ring need nothing else. Without a valid layout it falls back to one.
 */
function scrollBy(node, delta) {
    const st = node.state, max = st.max != null ? st.max : Infinity;
    const next = Math.max(0, Math.min(max, (st.scroll || 0) + delta));
    if (next === st.scroll) return false;
    st.scroll = next;
    const sc = node.scene;
    if (!sc || sc.needsLayout || st.applied == null || !node.isShown()) { node.markLayoutDirty(); return true; }
    const off = Math.round(next), d = st.applied - off;
    if (!d) return true;
    st.applied = off;
    const dx = node.props.direction !== 'y' ? d : 0, dy = dx ? 0 : d;
    node.children.forEach(c => c.walk(n => {
        const f = n.frame;
        n.frame = { x: f.x + dx, y: f.y + dy, w: f.w, h: f.h };
        n._dirty = true;
    }));
    sc.stats.scrolls++;
    sc.dirty = true;
    sc._placeRing();
    return true;
}

module.exports = {
    Node: Node, Scene: Scene, scrollBy: scrollBy, intersect: intersect,
    Screen: Screen, Container: Container, Row: Row, Column: Column, Stack: Stack, Grid: Grid, ScrollView: ScrollView,
    Text: Text, Image: Image, Video: Video, Button: Button, FocusRing: FocusRing, applyButtonTheme: applyButtonTheme
};
