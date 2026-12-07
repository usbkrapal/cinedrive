// SPDX-License-Identifier: MIT
'use strict';
// Focus engine (ARCHITECTURE §6.6). One focused node per scene; the focus ring follows it.
//   - move(dir): spatial navigation for controller tilt / arrow keys. The nearest focusable in that
//     direction within the current focus scope wins; with none there, the nearest scope that way is
//     entered, at the node it remembers (focus memory) when that is still there and that way.
//   - rotate(n): the knob, n steps along the current scope's order (tree order, or props.focusOrder),
//     clamped at its ends (the knob stays within a row or list; tilt changes rows).
//   - Scopes: a node with props.focusScope groups the focusables below it (props.focusDefault: the key
//     entered first when the scope remembers nothing); props.focusTrap keeps focus
//     inside the last shown trap (a dialog).
//   - props.focusSide on a scope (the rail): a column beside the content. Only a tilt left or right enters it, and focus
//     never starts there while anything else can take it; contentKey remembers the last node outside it.
//   - Scroll-into-view: focusing a node inside scroll views scrolls them so it shows (with a margin).
//     restore() (a rebuilt or returning screen) leaves the views the finger scrolled last (state.touched)
//     where they are; the next real focus move inside them scrolls as usual.
//   - Focus never triggers actions: only activate() (press / tap) calls a node's onPress.
const { scrollBy } = require('./scene');

const ROOT_SCOPE = '__root';
const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

class FocusEngine {
    /**
     * @param {import('./scene').Scene} scene
     * @param {{onChange?: function(object, object), log?: object, scrollMargin?: number}} [opts]
     */
    constructor(scene, opts) {
        this.scene = scene;
        this.opts = opts || {};
        this.currentKey = null;
        /** @type {Map<string, string>} scope key -> last focused node key */
        this.memory = new Map();
        this.contentKey = null;     // the last focused node outside a focusSide scope
        this.listeners = [];
        this._all = null;           // focusables, cached for one operation (_op)
        this._restoring = false;    // inside restore(): no snap back to the focused node after a touch scroll
        if (this.opts.onChange) this.listeners.push(this.opts.onChange);
    }
    onChange(fn) { this.listeners.push(fn); }

    /**
     * Focusable, shown, enabled nodes in tree order (inside the active trap, if any). One walk of the tree;
     * within one focus operation (move, rotate, focus, ensure) the list is computed once (_all).
     */
    focusables() {
        if (this._all) return this._all;
        const root = this.scene.root;
        let out = [], trap = null;
        if (!root) return out;
        const visit = (n, list, top) => {
            if (n.props.visible === false) return;
            if (n !== top && n.props.focusTrap) trap = n;   // shown: every ancestor was visited
            if (n.props.focusable && n.props.disabled !== true) list.push(n);
            for (let i = 0; i < n.children.length; i++) visit(n.children[i], list, top);
        };
        visit(root, out, null);
        if (root.props.focusTrap && !trap) trap = root;
        if (trap && trap !== root) { const t = trap; out = []; visit(t, out, t); }
        return out;
    }
    /** Runs fn with the focusables list computed at most once (the tree does not change inside). */
    _op(fn) {
        if (this._all) return fn();
        this._all = this.focusables();
        try { return fn(); } finally { this._all = null; }
    }
    scopeOf(node) {
        const s = node.parent ? node.parent.closest(n => !!n.props.focusScope) : null;
        return s ? s.key : ROOT_SCOPE;
    }
    /** The node is in a column beside the content (props.focusSide). */
    isSide(node) { return !!node.closest(n => !!n.props.focusSide); }
    /** Focusables of one scope in knob order. */
    scopeList(scopeKey, all) {
        const list = (all || this.focusables()).filter(n => this.scopeOf(n) === scopeKey);
        if (list.some(n => n.props.focusOrder != null)) list.sort((a, b) => (a.props.focusOrder || 0) - (b.props.focusOrder || 0));
        return list;
    }
    current() {
        const n = this.currentKey ? this.scene.find(this.currentKey) : null;
        return n && n.isShown() && n.props.focusable && this.focusables().indexOf(n) >= 0 ? n : null;
    }

    /**
     * Moves focus to node (or key). Never calls onPress.
     * @returns {boolean} true if focus is now on it
     */
    focus(target, reason) {
        const node = typeof target === 'string' ? this.scene.find(target) : target;
        if (!node || !node.props.focusable || !node.isShown() || node.props.disabled === true) return false;
        this.scene.layout();
        const prev = this._op(() => this.current());
        this.currentKey = node.key;
        this.lastReason = reason || 'api';
        this.memory.set(this.scopeOf(node), node.key);
        if (!this.isSide(node)) this.contentKey = node.key;
        this.scrollIntoView(node);
        this.scene.setFocusTarget(node);
        this._all = null;           // listeners may change the tree
        if (prev !== node) this.listeners.forEach(fn => { try { fn(node, prev, reason || 'api'); } catch (e) { if (this.opts.log) this.opts.log.warn('focus listener: ' + e.message); } });
        return true;
    }

    /** Focus stays valid: back to the remembered or preferred node, else the first focusable. */
    ensure(preferredKey) { return this._op(() => this._ensure(preferredKey)); }
    _ensure(preferredKey) {
        if (this.current()) { this.scene.setFocusTarget(this.current()); return true; }
        const all = this.focusables();
        if (!all.length) { this.currentKey = null; this.scene.setFocusTarget(null); return false; }
        const pref = preferredKey && this.scene.find(preferredKey);
        if (pref && all.indexOf(pref) >= 0) return this.focus(pref, 'restore');
        const auto = all.filter(n => n.props.autofocus)[0];
        return this.focus(auto || all.filter(n => !this.isSide(n))[0] || all[0], 'ensure');
    }
    /** From the side column into the content: where the focus was there, else the preferred node or the first one. */
    toContent(preferredKey) {
        const cur = this.current();
        if (cur && !this.isSide(cur)) return true;
        const all = this.focusables().filter(n => !this.isSide(n)), keys = [this.contentKey, preferredKey];
        for (const k of keys) { const n = k && all.filter(x => x.key === k)[0]; if (n) return this.focus(n, 'restore'); }
        return !!all.length && this.focus(all.filter(n => n.props.autofocus)[0] || all[0], 'ensure');
    }

    /** Spatial move; false when nothing lies that way (the caller may treat left as "back"). */
    move(dir) {
        const d = DIRS[dir];
        if (!d) return false;
        this.scene.layout();
        return this._op(() => this._move(d));
    }
    _move(d) {
        const cur = this.current();
        if (!cur) return this.ensure();
        const scope = this.scopeOf(cur), all = d[0] || this.isSide(cur) ? this.focusables() : this.focusables().filter(n => !this.isSide(n));
        const scored = all.filter(n => n !== cur).map(n => ({ n: n, s: score(cur.frame, n.frame, d) })).filter(x => x.s < Infinity);
        if (!scored.length) return false;
        // the root is no group: from a control above a grid the way down leads through the grid, not to the next root control
        const same = scope === ROOT_SCOPE && d[1] ? [] : scored.filter(x => this.scopeOf(x.n) === scope);
        const pick = list => list.reduce((a, b) => (b.s < a.s ? b : a));
        if (same.length) return this.focus(pick(same).n, 'move');
        const best = pick(scored).n, target = this.scopeOf(best);
        // entering another scope: the node it remembers, else its props.focusDefault, if that way
        const scopeNode = best.parent && best.parent.closest(n => !!n.props.focusScope);
        const keys = [this.memory.get(target), scopeNode && scopeNode.props.focusDefault];
        for (const k of keys) {
            const n = k && this.scene.find(k);
            if (n && scored.some(x => x.n === n)) return this.focus(n, 'move');
        }
        return this.focus(best, 'move');
    }

    /** Knob: steps along the current scope; false at its end. */
    rotate(steps) {
        if (!steps) return false;
        return this._op(() => this._rotate(steps));
    }
    _rotate(steps) {
        const cur = this.current();
        if (!cur) return this.ensure();
        const list = this.scopeList(this.scopeOf(cur));
        const i = list.indexOf(cur), j = Math.max(0, Math.min(list.length - 1, i + steps));
        if (j === i) return false;
        return this.focus(list[j], 'rotate');
    }

    /**
     * Press / tap: runs the focused node's onPress. The only way focus leads to an action.
     * onPress: the handler to run instead of the node's own (a tap that outlived a rebuild, ui_host.js).
     */
    activate(node, onPress) {
        const n = node || this.current(), fn = n && (onPress || n.props.onPress);
        if (!n || n.props.disabled === true || typeof fn !== 'function') return false;
        try { fn(n); } catch (e) { if (this.opts.log) this.opts.log.error('onPress ' + n.key + ': ' + (e && e.stack || e)); }
        return true;
    }

    /** Scrolls every scroll view around node so that node is inside its viewport (plus a margin). */
    scrollIntoView(node) {
        const margin = this.opts.scrollMargin != null ? this.opts.scrollMargin : 24;
        let moved = false;
        for (let sv = node.parent; sv; sv = sv.parent) {
            if (sv.kind !== 'scroll') continue;
            if (this._restoring && sv.state.touched) continue;
            sv.state.touched = false;
            const f = node.frame, v = sv.frame, horizontal = sv.props.direction !== 'y';
            const start = horizontal ? f.x - v.x : f.y - v.y, size = horizontal ? f.w : f.h, view = horizontal ? v.w : v.h;
            let delta = 0;
            if (start - margin < 0) delta = start - margin;
            else if (start + size + margin > view) delta = start + size + margin - view;
            if (delta && scrollBy(sv, delta)) moved = true;
        }
        if (moved) this.scene.layout();
        return moved;
    }

    /** For the navigation stack: where focus is and what each scope remembers. */
    snapshot() {
        const mem = {};
        this.memory.forEach((v, k) => { mem[k] = v; });
        return { key: this.currentKey, memory: mem, content: this.contentKey, auto: this.lastReason === 'ensure' };
    }
    restore(snap) {
        this.memory = new Map();
        this.currentKey = null;
        this.contentKey = (snap && snap.content) || null;
        if (snap) Object.keys(snap.memory || {}).forEach(k => this.memory.set(k, snap.memory[k]));
        this._restoring = true;
        try { return this.ensure(snap && snap.key); } finally { this._restoring = false; }
    }
}

/**
 * Cost of moving from rect a to rect b in direction d; Infinity when b is not that way.
 * Distance along the direction (edge to edge, centre as tie-break) plus the sideways offset counted
 * three times, nothing for rects that overlap sideways. Up / down into a wide rect right below (or above) the current
 * one: where its centre lies does not matter. Left / right only reach rects that overlap the current
 * one vertically (its beam); up / down may go diagonally (the next row's nearest item).
 */
function score(a, b, d) {
    const acx = a.x + a.w / 2, acy = a.y + a.h / 2, bcx = b.x + b.w / 2, bcy = b.y + b.h / 2;
    const horizontal = d[0] !== 0;
    const ahead = horizontal ? (bcx - acx) * d[0] : (bcy - acy) * d[1];
    if (ahead <= 1) return Infinity;
    let edge;
    if (horizontal) edge = d[0] > 0 ? b.x - (a.x + a.w) : a.x - (b.x + b.w);
    else edge = d[1] > 0 ? b.y - (a.y + a.h) : a.y - (b.y + b.h);
    const sideGap = horizontal ? Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h)) : Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w));
    // left / right stay in the beam (rows side by side): no diagonal jumps into another row
    if (horizontal && sideGap > 0) return Infinity;
    const sideCentre = horizontal ? Math.abs(bcy - acy) : b.x <= acx && b.x + b.w >= acx ? 0 : Math.abs(bcx - acx);
    return Math.max(0, edge) + ahead * 0.01 + sideGap * 3 + sideCentre * 0.5;
}

module.exports = { FocusEngine: FocusEngine, score: score, ROOT_SCOPE: ROOT_SCOPE };
