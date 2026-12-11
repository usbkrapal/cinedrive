// SPDX-License-Identifier: MIT
'use strict';
// UiHost: runs screens on a renderer link (ARCHITECTURE §6).
//   - Placement: the whole screen the renderer reports in READY (1920x720 on ID7), scale 1. Content goes
//     inside the safe area: X_READY's app area (mgu-render/1), else the screen minus the HMI's back
//     column (x 0..84, ARCHITECTURE §6.6). Outside it the frame stays see-through (CLEAR 0), so the HMI's
//     status strip and back arrow show; touch is claimed for the safe area only.
//   - Full screen (ADR-0030): a screen whose root has props.claim (touch rects) paints outside the safe area.
//     The claim goes out before the first such frame and the safe area's claim after the first frame without
//     it, so what we cover is always ours and no other screen keeps it. areaHooks: {cover(on), back(why), error()}.
//   - X_STATE ('state'): offScreen = the renderer took us off the screen (camera, a popup it saw itself). Frames go
//     on (it holds the newest one for our return); back('state') is called when we leave and when we return.
//   - Coming back, the current frame goes out before SHOW 1: the renderer shows its last frame at once.
//   - A frame that cannot be drawn (scene.render throws) is replaced by an empty one: the old frame, perhaps with a
//     picture the park gate took away, is not repeated. Silence would not do: the grab messages keep us shown.
//   - Frames: sent only when the scene is dirty (paced by the renderer's TICK), plus the last frame again
//     after 1 s of quiet (the renderer hides an app silent for 3 s, PROTOCOL.md "Video").
//   - Resources: glyph atlases and pictures a frame uses are uploaded before it, once per connection.
//   - Resources the scene stops using are dropped (DROP_IMAGE) after the FRAME that no longer uses them.
//   - An older renderer (upstream dialect, link.native false) gets no pictures: image nodes draw their
//     placeholder (its op 18 has another layout and it takes no native IMAGE).
//   - Input: X_CCU -> rotary decoder -> focus engine / navigation; TOUCH -> tap (focus + press) or drag
//     (scroll views; the drag's first direction picks the view: a vertical drag on a poster row scrolls
//     the page). With a dialog open (focusTrap) only what is inside it reacts. Errors in handlers are logged; nothing here throws into the kit.
//   - refresh(screen): a screen's data changed: its tree is built again (focus and scroll positions kept);
//     a covered screen is rebuilt when it comes back on top. A touch in progress goes on in the new tree
//     (_keepFinger); a list the finger scrolled does not jump back to the focused row.
//   - screen.onInput(ev) sees every input first: {rotate} | {tilt} | {press} and, for touch, {touch: 'down', node, y}
//     and {touch: 'up', tap, empty, y} (empty: nothing pressable was under the finger). true = taken: a controller
//     event does nothing else, a 'down' drops the whole gesture. screen.onVisible(): the surface is up again; screen.onRefreshed(): after its refresh().
//   - screen.quietTouch: while the last input was a touch the focus of this screen is not drawn (scene.setQuiet). It
//     stays where it is; the next controller input draws it again. A dialog always shows its focus.
//   - A node with props.onDrag({phase: 'down' | 'move' | 'up' | 'cancel', x, y}) (the player's progress line) owns the
//     finger that goes down on it: no tap, no scrolling, also across a rebuild that keeps its key. Returning false lets
//     go of it. 'cancel': a dialog or another screen came up, the surface went away, the node is gone.
//   - Back: screen.onBack(source) may take it first (a dialog closes); else the stack pops.
//   - A screen whose build throws draws its buildError(ctx, e) frame, else the host's error frame
//     («Ошибка экрана: …» + Назад; texts in host.errorStrings, an app control beside «Назад» from
//     host.errorExtra(screen, e, key)); a push that still fails is undone by the
//     NavStack (the previous screen comes back) and push() rethrows to the caller.
//   - Shown = the app wants it (setVisible: MAIN up, not covered by an HMI popup) and the renderer has not
//     hidden us. CLOSED (the HMI was touched outside our claims; the renderer hid us) releases the grab;
//     after CLOSED_RESYNC_MS the surface comes back if the app still wants it (as the kit Display does).
const { Scene, scrollBy, Screen, Column, Row, Text, Button } = require('./scene');
const { FocusEngine } = require('./focus');
const { NavStack } = require('./nav_stack');
const Rotary = require('./rotary');

const HMI_BACK_COLUMN = 84;      // ARCHITECTURE §6.6 / MGU_COMPATIBILITY §5.1
const KEEPALIVE_MS = 1000;
const TICK_WAIT_MS = 250;
const CLOSED_RESYNC_MS = 700;    // kit display.js: gpu.on('closed') re-syncs after 700 ms
const DRAG_PX = 12;
/** The host's error frame texts (Russian first, as the app); the app may set host.errorStrings. */
const ERROR_STRINGS = { title: 'Ошибка экрана: {msg}', back: 'Назад' };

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

/**
 * Full screen on this renderer: what it paints and which touch it claims, or null (today's area only).
 * iDrive 7 only (1920x720), a native renderer with touch, video and the front gate, and a known app area.
 * The claim leaves out the HMI's back column (x 0..84) on every renderer: BMW's buttons there stay usable.
 * @returns {null|{film:{x:number,y:number,w:number,h:number}, claim:{x:number,y:number,w:number,h:number}}}
 */
function fullAreaFor(view, xready, native) {
    const c = xready && xready.caps;
    if (!view || view.w !== 1920 || view.h !== 720 || view.source !== 'x-ready' || native === false) return null;
    if (!c || !c.touch || !c.video || !c.frontGate || view.safe.x < HMI_BACK_COLUMN) return null;
    return { film: { x: 0, y: 0, w: view.w, h: view.h }, claim: { x: HMI_BACK_COLUMN, y: 0, w: view.w - HMI_BACK_COLUMN, h: view.h } };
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
        this.claimed = null;             // the claim of this connection (JSON)
        this.covering = false;           // the last frame sent paints outside the safe area (full screen)
        this.onScreen = null;            // X_STATE on this connection (null: not told)
        this.offScreen = false;          // we were on the screen and the renderer took us off
        this.areaHooks = { cover() {}, back() {}, error() {} };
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
        this.errorStrings = Object.assign({}, ERROR_STRINGS, opts.errorStrings || {});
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
        on('state', guard('state', s => this._state(s.onScreen)));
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
        this.claimed = this.onScreen = null;
        this.offScreen = false;
        this._cover(null);
        this._claim([view.safe]);
        this.scene.ctx.pictures = this.link.native !== false;    // upstream dialect: placeholders only
        if (!this.scene.ctx.pictures) this.log.warn('ui: renderer without mgu-render/1: pictures drawn as placeholders');
        this.scene.setViewport(view.w, view.h);
        if ((changed || !this.scene.root) && this.nav.depth) this.nav.rebuild();
        this.hmiHidden = false;                                   // a new connection: the renderer shows what we ask
        if (this.closedTimer) { this.timers.clearTimeout(this.closedTimer); this.closedTimer = null; }
        if (this.visible) { this._hook('back', 'connect'); this.link.show(true); this.link.grab(true); }
        this.lastWords = null;
        this.invalidate();
    }
    _claim(rects) {
        const key = JSON.stringify(rects);
        if (key === this.claimed) return;
        this.link.claim(rects);
        this.claimed = key;
    }
    _cover(claim) {
        if (this.covering === !!claim) return;
        this.covering = !!claim;
        this._hook('cover', this.covering);
    }
    /** X_STATE. Also the answer to our own SHOW 0/1: then the hook finds nothing left to do. */
    _state(on) {
        const left = this.onScreen === true && !on, returned = this.offScreen && on;
        this.onScreen = on;
        if (!left && !returned) return;
        if (left) this._drag('cancel');
        this.offScreen = left;
        if (this.visible) this._hook('back', 'state');
    }
    _hook(name, arg) { try { this.areaHooks[name](arg); } catch (e) { this.log.error('area ' + name + ': ' + (e && e.stack || e)); } }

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
            if (screen.buildError) {
                try { return screen.buildError(this.screenCtx(), e); } catch (e2) { this.log.error('buildError ' + screen.id + ': ' + (e2 && e2.stack || e2)); }
            }
            try { return this._errorFrame(screen, e); } catch (e2) { this.log.error('error frame ' + screen.id + ': ' + (e2 && e2.stack || e2)); }
            throw e;
        }
    }
    /** The default frame of a screen whose build threw: the message and «Назад» inside the safe area. */
    _errorFrame(screen, e) {
        const t = this.theme, v = this.view, s = v.safe, S = this.errorStrings;
        const msg = String(e && (e.message || e.code) || e || '?').replace(/\s+/g, ' ').slice(0, 200);
        const key = 'ui:err:' + (screen.id || 'screen');
        // the app's extra control beside «Назад» (CINEDRIVE: «Сообщить разработчику», the error rule); its
        // failure never costs the frame
        let extra = null;
        if (typeof this.errorExtra === 'function') {
            try { extra = this.errorExtra(screen, e, key) || null; } catch (e2) { this.log.error('error frame extra ' + screen.id + ': ' + (e2 && e2.stack || e2)); }
        }
        const back = Button({ key: key + ':back', label: S.back, variant: 'secondary', autofocus: true, onPress: () => this.back('button') }, t);
        return Screen({ padding: [s.y, v.w - s.x - s.w, v.h - s.y - s.h, s.x] }).add(
            Column({ key: key, fill: true, background: t.colors.bg, padding: [t.space(4), t.space(4)], gap: t.space(3) }).add(
                Text({ key: key + ':text', text: String(S.title).replace('{msg}', msg), style: t.type.body, color: t.colors.danger, width: s.w - 2 * t.space(4), maxLines: 4 }),
                extra ? Row({ key: key + ':actions', gap: t.space(2), align: 'center' }).add(back, extra) : back));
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
        this._keepFinger(old);
        // focus picked automatically (the wanted node was not built yet): the screen's initial focus once it exists
        const want = (auto || !snap || !snap.key) && screen.initialFocus && this.scene.find(screen.initialFocus) ? screen.initialFocus : snap && snap.key;
        this.focus.restore({ key: want || screen.initialFocus || null, memory: snap ? snap.memory : {}, content: snap && snap.content });
        if (auto && snap && want === snap.key) this.focus.lastReason = 'ensure';   // still the automatic pick
        this._tell('onRefreshed');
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
        this._surface(on, 'visible');
    }
    _surface(on, why) {
        this.rotary.reset();
        this._drag('cancel');
        this.finger = null;
        if (this.longTimer) { this.timers.clearInterval(this.longTimer); this.longTimer = null; }
        if (on) {
            this._tell('onVisible');
            this._hook('back', why);           // after a popup, a call, CLOSED: the screen may choose its area anew
            this.lastWords = null;
            try { this.flush(true); } catch (e) { this.log.error('frame: ' + (e && e.stack || e)); }   // before SHOW 1
        }
        if (this.link.ready) { this.link.show(on); this.link.grab(on); }
        if (on) this.invalidate();
    }
    /** Calls an optional hook of the screen on top; its error is only logged. */
    _tell(hook) {
        const s = this.topScreen();
        if (s && s[hook]) try { s[hook](); } catch (e) { this.log.error(hook + ' ' + s.id + ': ' + (e && e.stack || e)); }
    }
    /** CLOSED: the renderer hid us (the HMI was touched outside our claims). */
    _closed() {
        this.log.info('ui: the HMI was touched outside our claims; the renderer hid us');
        if (!this.visible) return;
        this.hmiHidden = true;
        this.rotary.reset();
        this._drag('cancel');
        this.finger = null;
        this.link.grab(false);                                    // the knob goes back to the HMI
        if (this.closedTimer) this.timers.clearTimeout(this.closedTimer);
        this.closedTimer = this.timers.setTimeout(() => {
            this.closedTimer = null;
            if (!this.visible || !this.hmiHidden) return;         // MAIN closed or covered meanwhile: setVisible decides
            this.hmiHidden = false;
            this.log.info('ui: showing again after CLOSED');
            try { this._surface(true, 'closed'); } catch (e) { this.log.error('closed: ' + (e && e.stack || e)); }
        }, CLOSED_RESYNC_MS);
    }

    /** Opens a screen over the current one (or the first screen). */
    push(screen) {
        try { return this.nav.push(screen); } finally { this.invalidate(); }   // a failed push rethrows (NavStack undid it)
    }
    back(source) {
        const top = this.nav.top();
        let r;
        try { r = top && top.screen.onBack && top.screen.onBack(source) === true ? 'handled' : this.nav.back(source); } catch (e) { this.log.error('back: ' + (e && e.stack || e)); r = 'error'; }
        this.invalidate();
        return r;
    }

    /** Closes this screen, on top or covered (onBack is not asked). @returns {boolean} it was on the stack */
    close(screen) {
        let r = false;
        try { r = this.nav.remove(screen); } catch (e) { this.log.error('close ' + screen.id + ': ' + (e && e.stack || e)); }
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

    /** Sends a frame if the scene is dirty and the renderer can take it (now: without waiting for its TICK). @returns {boolean} sent */
    flush(now) {
        const L = this.link;
        if (!L.ready || !L.placement || !this.shown || !this.scene.root) return false;
        if (!this.scene.dirty && this.lastWords && !this.drops.length) return false;   // (drops pending: redraw without them first)
        if (!now && L.waiting && this.now() - this.lastSent < TICK_WAIT_MS) {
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
        this._byTouch();
        let r;
        try { r = this.scene.render(); } catch (e) { this._sendEmpty(e); return false; }
        this.stats.recorded += r.recorded;
        this._tell('onDrawn');              // laid out and drawn: lists look where the user is (card_pager.js)
        const words = new Uint32Array(r.words);
        if (this.lastWords && sameWords(words, this.lastWords) && this.now() - this.lastSent < KEEPALIVE_MS) { this.stats.skipped++; this._sendDrops(); return false; }
        this._upload(r);
        const claim = this.scene.root.props.claim || null;
        if (claim) this._claim(claim);
        L.sendFrame(words);
        if (!claim) this._claim([this.view.safe]);
        this._cover(claim);
        this.lastWords = words;
        this.lastSent = this.now();
        this.stats.frames++;
        this._sendDrops();                  // after the FRAME that no longer uses them
        return true;
    }
    /** The scene cannot be drawn: an empty frame (no picture, nothing covered) and the safe area's claim. */
    _sendEmpty(e) {
        this.log.error('frame: ' + (e && e.stack || e));
        this.lastWords = new Uint32Array(this.scene.out.reset().clear(0).words());
        this.link.sendFrame(this.lastWords);
        this.lastSent = this.now();
        this._claim([this.view.safe]);
        this._cover(null);
        this._hook('error');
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
    /** What the last input was; a screen with quietTouch draws its focus only for the controller. */
    _byTouch(on) { if (on !== undefined) this.byTouch = on; const t = this.topScreen(); this.scene.setQuiet(!!(this.byTouch && t && t.quietTouch && !this.scene.activeTrap())); }
    /** The screen on top takes this input itself (screen.onInput); an error there never blocks the input. */
    _taken(ev) {
        const s = this.topScreen();
        if (!s || !s.onInput) return false;
        try { return s.onInput(ev) === true; } catch (e) { this.log.error('onInput ' + s.id + ': ' + (e && e.stack || e)); return false; }
    }
    /** A decoded controller event: {rotate} | {tilt} | {press: 'short'|'long'}. */
    input(ev) {
        try {
            this._byTouch(false);
            if (this._taken(ev)) { /* nothing else */ }
            else if (ev.rotate) this.focus.rotate(ev.rotate);
            else if (ev.tilt) { if (!this.focus.move(ev.tilt) && ev.tilt === 'left') this.back('tilt'); }
            else if (ev.press === 'short') this.focus.activate();
            else if (ev.press === 'long') this.back('long-press');
        } catch (e) { this.log.error('input: ' + (e && e.stack || e)); }
        this.invalidate();
    }

    /**
     * The screen under a finger was rebuilt (refresh). A drag goes on in the scroll view of the same key. A
     * tap stays alive only while its button is still there with the same content (pressSignature), and it
     * runs the handler of the button the finger went down on: list keys are positions ('src:0'), so after a
     * re-sort the same key may be another source. Anything else cancels the tap.
     */
    _keepFinger(oldRoot) {
        const f = this.finger, s = this.scene;
        if (!f || f.root !== oldRoot) return;       // (a finger from another screen: touch() drops it)
        f.root = s.root;
        if (f.grab) { const g = s.find(f.grab.key); if (g && g.props.onDrag && g.isShown()) f.grab = g; else this._drag('cancel'); }
        if (f.scroll) { const sv = s.find(f.scroll.key); f.scroll = sv && sv.kind === 'scroll' ? sv : null; }
        const was = f.node;
        if (!was) return;
        const now = f.drag ? null : s.find(was.key);
        f.node = now && pressSignature(now) === pressSignature(was) ? now : null;
        if (!f.node) return;
        f.onPress = f.onPress || was.props.onPress;
        now.pressed = was.pressed;
    }

    /** Tells the node that owns the finger (props.onDrag). */
    _drag(phase, x, y) {
        const f = this.finger, g = f && f.grab;
        if (!g) return;
        const last = phase === 'up' || phase === 'cancel';
        if (last) f.grab = null;
        let keep = false;
        try { keep = g.props.onDrag({ phase: phase, x: x, y: y }) !== false; } catch (e) { this.log.error('onDrag ' + g.key + ': ' + (e && e.stack || e)); }
        if (!keep) f.grab = null;
    }

    /** The finger goes up at (x, y): does it press its button? */
    _pressed(f, x, y) {
        const s = this.scene, n = f.node;
        if (f.drag || !n) return false;
        // after a rebuild the button must also be reachable: not under a dialog that came up meanwhile
        return s.hitTest(x, y) === n && (!f.onPress || !n.props.focusable || this.focus.focusables().indexOf(n) >= 0);
    }

    /** TOUCH: phase 1 down, 2 move, 3 up; logical px. */
    touch(phase, x, y) {
        if (!this.shown) return;
        const s = this.scene;
        s.layout();
        if (this.finger && this.finger.root !== s.root) {     // another screen came up under the finger
            const n = this.finger.node;
            if (n) { n.pressed = false; n.markPaintDirty(); }
            this._drag('cancel');
            this.finger = null;
        }
        if (phase === 1) {
            this._byTouch(true);
            this._drag('cancel');                   // (the last finger's 'up' was lost)
            let node = s.hitTest(x, y);
            const root = s.root;
            if (this._taken({ touch: 'down', node: node, y: y })) { this.finger = null; this.invalidate(); return; }
            if (s.root !== root) { s.layout(); node = s.hitTest(x, y); }        // onInput rebuilt the screen
            const grab = node && node.props.onDrag ? node : null;
            if (grab) node = null;
            // scroll: chosen when a drag starts; onPress: set by _keepFinger
            this.finger = { x: x, y: y, lx: x, ly: y, root: s.root, node: node, grab: grab, empty: !node && !grab, scroll: null, drag: !!grab, onPress: null };
            if (node) { node.pressed = true; node.markPaintDirty(); }
            this._drag('down', x, y);
        } else if (this.finger) {
            const f = this.finger;
            if (!f.drag && (Math.abs(x - f.x) > DRAG_PX || Math.abs(y - f.y) > DRAG_PX)) {
                f.drag = true;
                f.scroll = dragTarget(s.scrollAt(f.x, f.y), Math.abs(x - f.x), Math.abs(y - f.y));
                if (f.node) { f.node.pressed = false; f.node.markPaintDirty(); }
            }
            if (f.scroll) {                         // a dialog came up during the drag: the list behind it stops
                const trap = s.activeTrap();
                if (trap && !f.scroll.closest(n => n === trap)) f.scroll = null;
            }
            if (f.drag && f.scroll) {
                f.scroll.state.touched = true;      // the user's position: a rebuild keeps it (focus.restore)
                scrollBy(f.scroll, f.scroll.props.direction === 'y' ? f.ly - y : f.lx - x);
            }
            if (f.grab) {
                const trap = s.activeTrap();
                this._drag(trap && !f.grab.closest(n => n === trap) ? 'cancel' : phase === 3 ? 'up' : 'move', x, y);
            }
            f.lx = x; f.ly = y;
            if (phase === 3) {
                const press = this._pressed(f, x, y);
                this.finger = null;
                this._taken({ touch: 'up', tap: !f.drag, empty: f.empty && !s.hitTest(x, y), y: y });
                if (f.node) { f.node.pressed = false; f.node.markPaintDirty(); }
                if (press) {
                    if (f.node.props.focusable) this.focus.focus(f.node, 'touch');
                    this.focus.activate(f.node, f.onPress);
                }
            }
        }
        this.invalidate();
    }
}

/**
 * The scroll view a drag moves: from the innermost one under the finger (sv) outwards, the first that
 * scrolls along the drag's main direction and has something to scroll; with none, sv itself.
 */
function dragTarget(sv, dx, dy) {
    for (let n = sv; n; n = n.parent) {
        if (n.kind === 'scroll' && n.state.max > 0 && (n.props.direction === 'y' ? dy >= dx : dx >= dy)) return n;
    }
    return sv;
}

/** What a button shows (its named nodes, texts and pictures): equal before and after a rebuild = the same button. */
function pressSignature(node) {
    const out = [];
    node.walk(n => {
        const p = n.props;
        if (p.visible !== false) out.push([n.type, p.key, p.text, p.picture]);
    });
    return JSON.stringify(out);
}

/**
 * Copies scroll offsets (and whether the finger set them) of scroll views from an old tree to a new one, matched by key. Text nodes also
 * take over the old node's text layout memo (layout.js; it checks itself against the new text and style),
 * so rebuilding a list with the same rows does not measure and wrap every text again.
 */
function keepScroll(oldRoot, newRoot) {
    const views = new Map(), memos = new Map();
    oldRoot.walk(n => {
        if (n.kind === 'scroll' && (n.state.scroll || n.state.touched)) views.set(n.key, n.state);
        else if (n.kind === 'text' && n._tm) memos.set(n.key, n._tm);
    });
    if (!views.size && !memos.size) return;
    newRoot.walk(n => {
        const v = n.kind === 'scroll' && views.get(n.key);
        if (v) { n.state.scroll = v.scroll; n.state.touched = v.touched; }
        else if (n.kind === 'text' && !n._tm && memos.has(n.key)) n._tm = memos.get(n.key);
    });
}

function sameWords(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

module.exports = { UiHost: UiHost, viewportFor: viewportFor, fullAreaFor: fullAreaFor, HMI_BACK_COLUMN: HMI_BACK_COLUMN, KEEPALIVE_MS: KEEPALIVE_MS, CLOSED_RESYNC_MS: CLOSED_RESYNC_MS };
