// SPDX-License-Identifier: MIT
'use strict';
// FAKE renderer link for tests: records what UiHost sends; no socket. Same surface as RenderLink.
const EventEmitter = require('events');

class FakeLink extends EventEmitter {
    constructor(opts) {
        super();
        const o = opts || {};
        this.ready = false; this.native = true; this.touch = true; this.waiting = false;
        this.placement = null; this.visible = false; this.grabbing = false; this.claims = null;
        this.xready = o.xready === undefined ? { caps: { touch: true, controller: true }, appArea: { x: 108, y: 82, w: 1790, h: 638 } } : o.xready;
        this.screen = o.screen || { w: 1920, h: 720 };
        this.sent = [];              // [{type, ...}]
        this.uploaded = { atlas: new Set(), image: new Set() };
    }
    /** Simulates READY (after X_READY). */
    becomeReady() { this.ready = true; this.uploaded.atlas.clear(); this.uploaded.image.clear(); this.emit('ready', this.screen); }
    place(p) { this.placement = Object.assign({}, p); this.sent.push({ type: 'place', p: this.placement }); }
    show(on) { this.visible = !!on; this.sent.push({ type: 'show', on: !!on }); }
    grab(on) { this.grabbing = !!on; }
    claim(r) { this.claims = r; this.sent.push({ type: 'claim', rects: r }); }
    hasAtlas(id) { return this.uploaded.atlas.has(id); }
    sendAtlas(id, w, h) { this.uploaded.atlas.add(id); this.sent.push({ type: 'atlas', id: id, w: w, h: h }); return true; }
    hasImage(id) { return this.uploaded.image.has(id); }
    sendImage(id, w, h) { this.uploaded.image.add(id); this.sent.push({ type: 'image', id: id, w: w, h: h }); return true; }
    dropImage(id) { if (!this.uploaded.image.delete(id)) return false; this.sent.push({ type: 'drop', id: id }); return true; }
    sendFrame(words) { this.sent.push({ type: 'frame', words: new Uint32Array(words) }); return true; }
    setVideo(id, p) { this.videos = this.videos || new Map(); this.videos.set(id, p); this.sent.push({ type: 'video', id: id, path: p }); return true; }
    hasVideo(id) { return !!(this.videos && this.videos.has(id)); }
    dropVideo(id) { if (!this.videos || !this.videos.delete(id)) return false; this.sent.push({ type: 'dropVideo', id: id }); return true; }
    frames() { return this.sent.filter(m => m.type === 'frame'); }
    connect() { return this; }
}

/** FAKE timers driven by the test: advance(ms) runs what is due, in order. */
function fakeClock() {
    let now = 1000000, seq = 0;
    const jobs = [];
    const add = (fn, ms, every) => { const j = { id: ++seq, at: now + (ms || 0), fn: fn, every: every }; jobs.push(j); return j; };
    const remove = j => { const i = jobs.indexOf(j); if (i >= 0) jobs.splice(i, 1); };
    return {
        now: () => now,
        timers: { setTimeout: (fn, ms) => add(fn, ms, 0), clearTimeout: remove, setInterval: (fn, ms) => add(fn, ms, ms || 1), clearInterval: remove },
        advance(ms) {
            const end = now + ms;
            for (;;) {
                const due = jobs.filter(j => j.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
                if (!due) break;
                now = Math.max(now, due.at);
                if (due.every) due.at += due.every; else remove(due);
                due.fn();
            }
            now = end;
        },
        pending: () => jobs.length
    };
}

module.exports = { FakeLink: FakeLink, fakeClock: fakeClock };
