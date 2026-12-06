// SPDX-License-Identifier: MIT
'use strict';
// UiHost: runs screens on a renderer link (ARCHITECTURE §6).
//   - Placement: the whole screen the renderer reports in READY (1920x720 on ID7), scale 1. Content goes
//     inside the safe area: X_READY's app area (mgu-render/1), else the screen minus the HMI's back
//     column (x 0..84, ARCHITECTURE §6.6). Outside it the frame stays see-through (CLEAR 0), so the HMI's
//     status strip and back arrow show; touch is claimed for the safe area only.
//   - Frames: sent only when the scene is dirty (paced by the renderer's TICK), plus the last frame again
//     after 1 s of quiet (the renderer hides an app silent for 3 s, PROTOCOL.md "Video").
//   - Resources: glyph atlases and pictures a frame uses are uploaded before it, once per connection.
//   - Resources the scene stops using are dropped (DROP_IMAGE) after the FRAME that no longer uses them.
//   - An older renderer (upstream dialect, link.native false) gets no pictures: image nodes draw their
//     placeholder (its op 18 has another layout and it takes no native IMAGE).
//   - Input: X_CCU -> rotary decoder -> focus engine / navigation; TOUCH -> tap (focus + press) or drag
//     (scroll views). Errors in handlers are logged; nothing here throws into the kit.
//   - refresh(screen): a screen's data changed: its tree is built again (focus and scroll positions kept);
//     a covered screen is rebuilt when it comes back on top.
//   - Back: screen.onBack(source) may take it first (a dialog closes); else the stack pops.
//   - Shown = the app wants it (setVisible: MAIN up, not covered by an HMI popup) and the renderer has not
//     hidden us. CLOSED (the HMI was touched outside our claims; the renderer hid us) releases the grab;
//     after CLOSED_RESYNC_MS the surface comes back if the app still wants it (as the kit Display does).
const { Scene, scrollBy } = require('./scene');
const { FocusEngine } = require('./focus');
const { NavStack } = require('./nav_stack');
const Rotary = require('./rotary');

const HMI_BACK_COLUMN = 84;      // ARCHITECTURE §6.6 / MGU_COMPATIBILITY §5.1
const KEEPALIVE_MS = 1000;
const TICK_WAIT_MS = 250;
const CLOSED_RESYNC_MS = 700;    // kit display.js: gpu.on('closed') re-syncs after 700 ms
const DRAG_PX = 12;

/**
 * Viewport and safe area for a screen size and an optional X_READY.
 * @returns {{w:number, h:number, safe:{x:number,y:number,w:number,h:number}, source:string}}
 */
function viewportFor(screen, xready) {
    const w = screen.w, h = screen.h;
    const a = xready && xready.appArea;
    if (a && a.x >= 0 && a.y >= 0 && a.x + a.w <= w && a.y + a.h <= h) return { w: w, h: h, safe: { x: a.x, y: a.y, w: a.w, h: a.h }, source: 'x-ready' };
    const left = Math.min(HMI_BACK_COLUMN, Math.floor(w / 4));
    return { w: w, h: h, safe: { x: left, y: 0, w: w - left, h: h }, source: 'fallback' };
}

class UiHost {
    /**
     * @param {{link: object, theme: object, text: object, images?: object, log?: object,
     *   timers?: {setTimeout: Function, clearTimeout: Function, setInterval: Function, clearInterval: Function},
     *   now?: function(): number, onExit?: function(string)}} opts
     */
    constructor(opts) {
        this.link = opts.link;
        this.theme = opts.theme;
        this.text = opts.text;
        this.images = opts.images || null;
        this.log = opts.log || { info() {}, warn() {}, error() {} };
        this.timers = opts.timers || { setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval };
        this.now = opts.now || Date.now;
        this.onExit = opts.onExit || function () {};
        this.extra = opts.extra || {};   // merged into every screen ctx (the app's services)
        this.scene = new Scene({ text: this.text, theme: this.theme, images: this.images });
        this.focus = new FocusEngine(this.scene, { log: this.log });
        this.nav = new NavStack({ mount: (e, why) => this._mount(e, why), focus: this.focus, onExit: src => this._exit(src) });
        this.rotary = new Rotary(null, { now: this.now });
        this.visible = false;            // the app wants the surface (MAIN up and in front)
        this.hmiHidden = false;          // the renderer hid us (CLOSED) and we have not shown again yet
        this.view = null;
        this.lastWords = null;
        this.lastSent = 0;
        this.pending = null;
        this.wantFrame = false;
        this.finger = null;
        this.stats = { frames: 0, keepalives: 0, skipped: 0, recorded: 0 };
        this.longTimer = null;
        this.keepTimer = null;
        this.tickTimer = null;           // the TICK safety net (one at a time)
        this.closedTimer = null;
        this.drops = [];                 // evicted picture ids, sent after the next FRAME
        this.listeners = [];
        if (this.images) this.images.onDrop = id => { if (this.drops.indexOf(id) < 0) this.drops.push(id); };
    }
    /** The surface is up on the renderer (wanted and not hidden by the renderer). */
    get shown() { return this.visible && !this.hmiHidden; }

    /** Wires the link's events and starts the keep-alive. Call link.connect() after. */
    attach() {
        const L = this.link, guard = (what, fn) => function () {
            try { return fn.apply(null, arguments); } catch (e) { this.log.error(what + ': ' + (e && e.stack || e)); }
        }.bind(this);
        const on = (ev, fn) => { L.on(ev, fn); this.listeners.push([ev, fn]); };
        on('ready', guard('ready', s => this._ready(s)));
        on('tick', guard('tick', () => { if (this.wantFrame) this.flush(); }));
        on('touch', guard('touch', (ph, x, y) => this.touch(ph, x, y)));
        on('ccu', guard('ccu', v => this.controller(v)));
        on('close', guard('close', () => { this.lastWords = null; this.wantFrame = false; this.drops = []; }));
        on('closed', guard('closed', () => this._closed()));
        this.keepTimer = this.timers.setInterval(guard('keepalive', () => this._keepAlive()), 500);
        if (this.keepTimer && this.keepTimer.unref) this.keepTimer.unref();
        return this;
    }
    /** Stops the timers and removes the link listeners attach() added. */
    detach() {
        if (this.keepTimer) this.timers.clearInterval(this.keepTimer);
        if (this.longTimer) this.timers.clearInterval(this.longTimer);
        if (this.pending) this.timers.clearTimeout(this.pending);
        if (this.tickTimer) this.timers.clearTimeout(this.tickTimer);
        if (this.closedTimer) this.timers.clearTimeout(this.closedTimer);
        this.keepTimer = this.longTimer = this.pending = this.tickTimer = this.closedTimer = null;
        const L = this.link;
        this.listeners.forEach(l => { if (L.removeListener) L.removeListener(l[0], l[1]); });
        this.listeners = [];
    }

    /** Context handed to screen builders. */
    screenCtx() { return Object.assign({}, this.extra, { theme: this.theme, text: this.text, view: this.view, host: this, nav: this.nav, focus: this.focus }); }

    _ready(screen) {
        const view = viewportFor(screen, this.link.xready);
        const changed = !this.view || this.view.w !== view.w || this.view.h !== view.h || JSON.stringify(this.view.safe) !== JSON.stringify(view.safe);
        this.view = view;
        this.log.info('ui: renderer ready ' + view.w + 'x' + view.h + ', safe area ' + JSON.stringify(view.safe) + ' (' + view.source + ')');
        this.link.place({ x: 0, y: 0, w: view.w, h: view.h, scale: 1, ox: 0, oy: 0 });
        this.link.claim([view.safe]);
        this.scene.ctx.pictures = this.link.native !== false;    // upstream dialect: placeholders only
        if (!this.scene.ctx.pictures) this.log.warn('ui: renderer without mgu-render/1: pictures drawn as placeholders');
        this.scene.setViewport(view.w, view.h);
        if ((changed || !this.scene.root) && this.nav.depth) this.nav.rebuild();
        this.hmiHidden = false;                                   // a new connection: the renderer shows what we ask
        if (this.closedTimer) { this.timers.clearTimeout(this.closedTimer); this.closedTimer = null; }
        if (this.visible) { this.link.show(true); this.link.grab(true); }
        this.lastWords = null;
        this.invalidate();
    }

    _mount(entry) {
        if (!this.view) return;               // built when the renderer has told the viewport (_ready)
        if (!entry.root) {
            entry.root = this._build(entry.screen);
            if (entry.stale) { keepScroll(entry.stale, entry.root); entry.stale = null; }
        }
        this.scene.setRoot(entry.root);
        this.invalidate();
    }
    _build(screen) {
        try { return screen.build(this.screenCtx()); } catch (e) {
            this.log.error('build ' + screen.id + ': ' + (e && e.stack || e));
            if (screen.buildError) return screen.buildError(this.screenCtx(), e);
            throw e;
        }
    }
    /**
     * A screen's data changed: build its tree again. On top: now, keeping focus and scroll positions;
     * covered: when it is shown again (its focus snapshot is restored then).
     * @returns {boolean} the screen is on the stack
     */
    refresh(screen) {
        const entry = this.nav.entryOf(screen);
        if (!entry) return false;
        if (entry !== this.nav.top()) { if (entry.root) { entry.stale = entry.root; entry.root = null; } return true; }
        if (!this.view) return true;
        const snap = this.focus.snapshot(), old = entry.root, auto = this.focus.lastReason === 'ensure';
        entry.root = this._build(screen);
        if (old) keepScroll(old, entry.root);
        this.scene.setRoot(entry.root);
        // focus picked automatically (the wanted node was not built yet): the screen's initial focus once it exists
        const want = (auto || !snap || !snap.key) && screen.initialFocus && this.scene.find(screen.initialFocus) ? screen.initialFocus : snap && snap.key;
        this.focus.restore({ key: want || screen.initialFocus || null, memory: snap ? snap.memory : {} });
        if (auto && snap && want === snap.key) this.focus.lastReason = 'ensure';   // still the automatic pick
        this.invalidate();
        return true;
    }
    /** The screen on top, or null. */
    topScreen() { const t = this.nav.top(); return t ? t.screen : null; }
    _exit(source) {
        this.log.info('ui: back at the root (' + source + '): leaving the app screen');
        try { this.onExit(source); } catch (e) { this.log.error('exit: ' + (e && e.stack || e)); }
    }

    /**
     * The app wants its surface (its RHMI screen is up and not covered by an HMI popup) or not: the
     * renderer surface and the controller grab follow.
     */
    setVisible(on) {
        on = !!on;
        if (this.visible === on) return;
        this.visible = on;
        this.hmiHidden = false;
        if (this.closedTimer) { this.timers.clearTimeout(this.closedTimer); this.closedTimer = null; }
        this._surface(on);
    }
    _surface(on) {
        this.rotary.reset();
        this.finger = null;
        if (this.longTimer) { this.timers.clearInterval(this.longTimer); this.longTimer = null; }
        if (this.link.ready) { this.link.show(on); this.link.grab(on); }
        if (on) { this.lastWords = null; this.invalidate(); }
    }
    /** CLOSED: the renderer hid us (the HMI was touched outside our claims). */
    _closed() {
        this.log.info('ui: the HMI was touched outside our claims; the renderer hid us');
        if (!this.visible) return;
        this.hmiHidden = true;
        this.rotary.reset();
        this.finger = null;
        this.link.grab(false);                                    // the knob goes back to the HMI
        if (this.closedTimer) this.timers.clearTimeout(this.closedTimer);
        this.closedTimer = this.timers.setTimeout(() => {
            this.closedTimer = null;
            if (!this.visible || !this.hmiHidden) return;         // MAIN closed or covered meanwhile: setVisible decides
            this.hmiHidden = false;
            this.log.info('ui: showing again after CLOSED');
            try { this._surface(true); } catch (e) { this.log.error('closed: ' + (e && e.stack || e)); }
        }, CLOSED_RESYNC_MS);
    }

    /** Opens a screen over the current one (or the first screen). */
    push(screen) { const e = this.nav.push(screen); this.invalidate(); return e; }
    back(source) {
        const top = this.nav.top();
        let r;
        try { r = top && top.screen.onBack && top.screen.onBack(source) === true ? 'handled' : this.nav.back(source); } catch (e) { this.log.error('back: ' + (e && e.stack || e)); r = 'error'; }
        this.invalidate();
        return r;
    }

    /** Something changed: draw a frame soon (coalesced). */
    invalidate() {
        if (this.pending) return;
        this.pending = this.timers.setTimeout(() => { this.pending = null; try { this.flush(); } catch (e) { this.log.error('frame: ' + (e && e.stack || e)); } }, 0);
    }
    /** Runs fn after ms and redraws; errors are logged. */
    later(ms, fn) {
        return this.timers.setTimeout(() => { try { fn(); } catch (e) { this.log.error('timer: ' + (e && e.stack || e)); } this.invalidate(); }, ms);
    }

    /** Sends a frame if the scene is dirty and the renderer can take it. @returns {boolean} sent */
    flush() {
        const L = this.link;
        if (!L.ready || !L.placement || !this.shown || !this.scene.root) return false;
        if (!this.scene.dirty && this.lastWords && !this.drops.length) return false;   // (drops pending: redraw without them first)
        if (L.waiting && this.now() - this.lastSent < TICK_WAIT_MS) {
            this.wantFrame = true;
            if (!this.tickTimer) {
                this.tickTimer = this.timers.setTimeout(() => {
                    this.tickTimer = null;
                    try { if (this.wantFrame) this.flush(); } catch (e) { this.log.error('frame: ' + (e && e.stack || e)); }
                }, TICK_WAIT_MS);
            }
            return false;
        }
        this.wantFrame = false;
        const r = this.scene.render();
        this.stats.recorded += r.recorded;
        const words = new Uint32Array(r.words);
        if (this.lastWords && sameWords(words, this.lastWords) && this.now() - this.lastSent < KEEPALIVE_MS) { this.stats.skipped++; this._sendDrops(); return false; }
        this._upload(r);
        L.sendFrame(words);
        this.lastWords = words;
        this.lastSent = this.now();
        this.stats.frames++;
        this._sendDrops();                  // after the FRAME that no longer uses them
        return true;
    }
    _sendDrops() {
        if (!this.drops.length) return;
        const ids = this.drops;
        this.drops = [];
        if (this.link.dropImage) ids.forEach(id => this.link.dropImage(id));
    }
    _upload(r) {
        const L = this.link;
        r.atlases.forEach(id => {
            if (L.hasAtlas(id)) return;
            const a = this.text.atlas(id);
            if (a) L.sendAtlas(id, a.w, a.h, a.alpha);
        });
        if (this.images) r.pictures.forEach(id => {
            const q = this.drops.indexOf(id);
            if (q >= 0) { this.drops.splice(q, 1); if (L.dropImage) L.dropImage(id); }   // an id reused at once: drop the old one first
            if (L.hasImage(id)) return;
            const e = this.images.get(id);
            if (e) L.sendImage(id, e.w, e.h, e.rgba);
        });
    }
    _keepAlive() {
        const L = this.link;
        if (!L.ready || !this.shown || !this.lastWords || this.now() - this.lastSent < KEEPALIVE_MS) return;
        L.sendFrame(this.lastWords);
        this.lastSent = this.now();
        this.stats.keepalives++;
    }

    /* ---------------- input ---------------- */
    /** One FrontCCU state from X_CCU (or the FrontCCU signal). */
    controller(v) {
        if (!this.shown) return;
        const evs = this.rotary.feed(v);
        evs.forEach(ev => this.input(ev));
        if (this.rotary.level > 0 && !this.longTimer) {
            this.longTimer = this.timers.setInterval(() => {
                this.rotary.poll().forEach(ev => this.input(ev));
                if (this.rotary.level === 0 || this.rotary.longSent) { this.timers.clearInterval(this.longTimer); this.longTimer = null; }
            }, 100);
        }
    }
    /** A decoded controller event: {rotate} | {tilt} | {press: 'short'|'long'}. */
    input(ev) {
        try {
            if (ev.rotate) this.focus.rotate(ev.rotate);
            else if (ev.tilt) { if (!this.focus.move(ev.tilt) && ev.tilt === 'left') this.back('tilt'); }
            else if (ev.press === 'short') this.focus.activate();
            else if (ev.press === 'long') this.back('long-press');
        } catch (e) { this.log.error('input: ' + (e && e.stack || e)); }
        this.invalidate();
    }

    /** TOUCH: phase 1 down, 2 move, 3 up; logical px. */
    touch(phase, x, y) {
        if (!this.shown) return;
        const s = this.scene;
        if (phase === 1) {
            s.layout();
            const node = s.hitTest(x, y);
            this.finger = { x: x, y: y, lx: x, ly: y, node: node, scroll: s.scrollAt(x, y), drag: false };
            if (node) { node.pressed = true; node.markPaintDirty(); }
        } else if (this.finger) {
            const f = this.finger;
            if (!f.drag && (Math.abs(x - f.x) > DRAG_PX || Math.abs(y - f.y) > DRAG_PX)) {
                f.drag = true;
                if (f.node) { f.node.pressed = false; f.node.markPaintDirty(); }
            }
            if (f.drag && f.scroll) scrollBy(f.scroll, f.scroll.props.direction === 'y' ? f.ly - y : f.lx - x);
            f.lx = x; f.ly = y;
            if (phase === 3) {
                this.finger = null;
                if (f.node) { f.node.pressed = false; f.node.markPaintDirty(); }
                if (!f.drag && f.node && s.hitTest(x, y) === f.node) {
                    if (f.node.props.focusable) this.focus.focus(f.node, 'touch');
                    this.focus.activate(f.node);
                }
            }
        }
        this.invalidate();
    }
}

/** Copies scroll offsets of scroll views from an old tree to a new one, matched by key. */
function keepScroll(oldRoot, newRoot) {
    const offsets = new Map();
    oldRoot.walk(n => { if (n.kind === 'scroll' && n.state.scroll) offsets.set(n.key, n.state.scroll); });
    if (!offsets.size) return;
    newRoot.walk(n => { if (n.kind === 'scroll' && offsets.has(n.key)) n.state.scroll = offsets.get(n.key); });
}

function sameWords(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

module.exports = { UiHost: UiHost, viewportFor: viewportFor, HMI_BACK_COLUMN: HMI_BACK_COLUMN, KEEPALIVE_MS: KEEPALIVE_MS, CLOSED_RESYNC_MS: CLOSED_RESYNC_MS };
