// SPDX-License-Identifier: MIT
'use strict';
// Screen stack with Back (ARCHITECTURE §6.6). Each entry keeps its built scene tree (scroll positions
// survive) and, while covered, the focus snapshot taken when the next screen was pushed; going back
// restores that focus (focus memory). Back sources: controller long press, controller tilt left with
// nothing to the left, the app's HMI BACK bar button, an on-screen Back button. At the root, back()
// reports 'exit' and calls onExit(source): the app leaves its screen (the HMI's own BACK / HOME close
// the app's RHMI screen directly; see docs/adr/0011-ui-runtime-and-renderer-link.md).
//
// A screen is { id, build(ctx) -> root node, initialFocus?: key, onShow?(), onHide?(), onPop?() }:
// onHide when covered or closed, onPop only when it leaves the stack (pop / reset / dropped past maxDepth).
// A push whose mount throws is undone (the entry gets onPop, the screen below is mounted and shown again)
// and the error goes to the caller: the stack never keeps a screen that has no tree.

class NavStack {
    /**
     * @param {{mount: function(object), focus: {snapshot: function(): object, restore: function(object)},
     *   onExit?: function(string), maxDepth?: number}} opts
     */
    constructor(opts) {
        this.mount = opts.mount;
        this.focus = opts.focus;
        this.onExit = opts.onExit || function () {};
        this.maxDepth = opts.maxDepth || 8;
        /** @type {Array<{screen: object, root: object|null, focus: object|null}>} */
        this.entries = [];
    }
    get depth() { return this.entries.length; }
    top() { return this.entries[this.entries.length - 1] || null; }

    /** Opens a screen over the current one. Past maxDepth the oldest entry above the root is dropped. */
    push(screen) {
        const top = this.top();
        if (top) { top.focus = this.focus.snapshot(); if (top.screen.onHide) top.screen.onHide(); }
        if (this.entries.length >= this.maxDepth) {
            const dropped = this.entries.splice(1, 1)[0];
            if (dropped && dropped.screen.onPop) dropped.screen.onPop();
        }
        const entry = { screen: screen, root: null, focus: null };
        this.entries.push(entry);
        try { this.mount(entry, 'push'); } catch (e) {
            // a screen that cannot be built or mounted never stays half-pushed: the previous screen comes
            // back (mounted, focus restored, onShow) and the caller gets the error
            this._unpush(entry);
            throw e;
        }
        this.focus.restore({ key: screen.initialFocus || null, memory: {} });
        if (screen.onShow) screen.onShow();
        return entry;
    }

    /** push() failed in mount: drops the entry (onPop for its cleanup) and remounts the one below. */
    _unpush(entry) {
        const i = this.entries.lastIndexOf(entry);
        if (i >= 0) this.entries.splice(i, 1);
        try { if (entry.screen.onPop) entry.screen.onPop(); } catch (e) { /* the mount error is the one reported */ }
        const top = this.top();
        if (!top) return;
        try {
            this.mount(top, 'pop');
            this._refocus(top);
            if (top.screen.onShow) top.screen.onShow();
        } catch (e) { /* the previous screen failing too: the caller still gets the first error */ }
    }

    /** The focus the screen had; one it only got automatically (its wanted node was not built yet): its initial focus. */
    _refocus(entry) {
        const f = entry.focus, first = entry.screen.initialFocus;
        entry.focus = null;
        this.focus.restore(f && f.auto && first ? Object.assign({}, f, { key: first }) : f);
    }

    /** Replaces the whole stack with one screen. */
    reset(screen) {
        const old = this.entries;
        this.entries = [];
        old.forEach((e, i) => { if (i === old.length - 1 && e.screen.onHide) e.screen.onHide(); if (e.screen.onPop) e.screen.onPop(); });
        return this.push(screen);
    }

    /** Closes the top screen; false at the root. */
    pop() {
        if (this.entries.length <= 1) return false;
        const gone = this.entries.pop();
        if (gone.screen.onHide) gone.screen.onHide();
        if (gone.screen.onPop) gone.screen.onPop();
        const top = this.top();
        this.mount(top, 'pop');
        this._refocus(top);
        if (top.screen.onShow) top.screen.onShow();
        return true;
    }

    /** Closes one screen wherever it is: on top like pop(), covered without touching what is shown. Never the root. */
    remove(screen) {
        const entry = this.entryOf(screen), i = this.entries.lastIndexOf(entry);
        if (i < 1) return false;
        if (entry === this.top()) return this.pop();
        this.entries.splice(i, 1);
        if (screen.onPop) screen.onPop();
        return true;
    }

    /**
     * Back from any source.
     * @param {string} source 'long-press' | 'tilt' | 'hmi-button' | 'button' | ...
     * @returns {'popped'|'exit'}
     */
    back(source) {
        if (this.pop()) return 'popped';
        try { this.onExit(source || 'back'); } catch (e) { /* the host logs its own errors */ }
        return 'exit';
    }

    /** The entry of a screen object, or null. */
    entryOf(screen) { for (let i = this.entries.length - 1; i >= 0; i--) if (this.entries[i].screen === screen) return this.entries[i]; return null; }

    /** Builds every entry's tree again on next mount (viewport change); remounts the top now. */
    rebuild() {
        const top = this.top();
        if (!top) return;
        const snap = this.focus.snapshot();
        this.entries.forEach(e => { e.root = null; });
        this.mount(top, 'rebuild');
        this.focus.restore(snap && snap.key ? snap : { key: top.screen.initialFocus || null, memory: snap ? snap.memory : {} });
    }
}

module.exports = { NavStack: NavStack };
