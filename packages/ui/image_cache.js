// SPDX-License-Identifier: MIT
'use strict';
// Picture cache with a byte budget and a slot budget (ARCHITECTURE §6.4: 24 MiB and at most 56 of the
// renderer's 64 picture/pixmap slots per app; the renderer's own limit is 32 MiB, MGU_COMPATIBILITY §4.4).
//
// An entry is a decoded, premultiplied RGBA picture with a renderer picture id. acquire(key) loads
// it on first use (loader(key) -> {w, h, rgba} or null) and makes room by evicting the least recently
// used entries that the frame being drawn does not use (beginFrame() starts a frame). Evicting calls
// onDrop(id) so the transport can send DROP_IMAGE. A picture that cannot fit (too big for the budget,
// or every other entry in use this frame) is refused: the caller draws a placeholder.
//
// Asynchronous sources (pictures decoded by Core, read from a file): the loader returns PENDING while the
// picture is on its way; that is not a failure, acquire() returns 0 and the caller asks again on a later
// frame (the source calls the host's invalidate when it arrives).
// A refused picture keeps its decoded data (up to MAX_REFUSED of them): the next try costs a budget scan,
// not another load/decode (TASKS U-16).

const MiB = 1024 * 1024;
const DEFAULTS = { budgetBytes: 24 * MiB, maxSlots: 56, maxSide: 1024 };
const PENDING = Object.freeze({ pending: true });
const MAX_REFUSED = 8;

class ImageCache {
    /**
     * @param {{loader: function(string): ({w:number,h:number,rgba:Buffer}|null), onDrop?: function(number),
     *   budgetBytes?: number, maxSlots?: number, maxSide?: number, firstId?: number, log?: object}} opts
     */
    constructor(opts) {
        const o = Object.assign({}, DEFAULTS, opts || {});
        if (typeof o.loader !== 'function') throw new Error('ImageCache: loader required');
        this.loader = o.loader;
        this.onDrop = o.onDrop || function () {};
        this.budgetBytes = o.budgetBytes;
        this.maxSlots = o.maxSlots;
        this.maxSide = o.maxSide;
        this.log = o.log || null;
        this.nextId = o.firstId || 1;
        this.byKey = new Map();
        this.byId = new Map();
        this.used = 0;
        this.frame = 0;
        this.clock = 0;
        this.failed = new Set();     // keys whose loader failed (counted, not retried every frame)
        this.stats = { loads: 0, evictions: 0, refused: 0, failures: 0, peakBytes: 0, peakSlots: 0, loaderCalls: 0, pending: 0 };
        /** @type {Map<string, {src: object}>} refused pictures, data kept (bounded) */
        this.refused = new Map();
    }
    beginFrame() { this.frame++; }
    endFrame() {}
    /** Picture id for key if resident (no load), else 0. */
    idFor(key) { const e = this.byKey.get(key); return e ? e.id : 0; }
    /** Entry by picture id (for the upload). */
    get(id) { return this.byId.get(id) || null; }
    /** Marks a resident picture as used by the current frame. */
    touchId(id) { const e = this.byId.get(id); if (e) { e.frameUse = this.frame; e.lastUse = ++this.clock; } }
    /** Picture id for key, loading it if needed; 0 when it cannot be had now. */
    acquire(key) {
        let e = this.byKey.get(key);
        if (e) { e.frameUse = this.frame; e.lastUse = ++this.clock; return e.id; }
        if (this.failed.has(key)) return 0;
        const ref = this.refused.get(key);
        let src = null;
        if (ref) { src = ref.src; this.refused.delete(key); }
        else {
            this.stats.loaderCalls++;
            try { src = this.loader(key); } catch (err) { src = null; if (this.log) this.log.warn('image ' + key + ': ' + err.message); }
            if (src === PENDING || (src && src.pending === true)) { this.stats.pending++; return 0; }
        }
        if (!src || !(src.w > 0 && src.h > 0) || !src.rgba || src.rgba.length < src.w * src.h * 4) {
            this.failed.add(key); this.stats.failures++;
            return 0;
        }
        if (src.w > this.maxSide || src.h > this.maxSide) { this.failed.add(key); this.stats.failures++; return 0; }
        const bytes = src.w * src.h * 4;
        if (!this._room(bytes)) {
            this.stats.refused++;
            if (this.refused.size >= MAX_REFUSED) this.refused.delete(this.refused.keys().next().value);
            this.refused.set(key, { src: src });
            return 0;
        }
        e = { key: key, id: this._newId(), w: src.w, h: src.h, rgba: src.rgba, bytes: bytes, frameUse: this.frame, lastUse: ++this.clock };
        this.byKey.set(key, e); this.byId.set(e.id, e);
        this.used += bytes;
        this.stats.loads++;
        this.stats.peakBytes = Math.max(this.stats.peakBytes, this.used);
        this.stats.peakSlots = Math.max(this.stats.peakSlots, this.byKey.size);
        return e.id;
    }
    /** Forgets a picture (e.g. its data changed); the next acquire loads it again. */
    invalidate(key) {
        this.failed.delete(key);
        this.refused.delete(key);
        const e = this.byKey.get(key);
        if (e) this._evict(e);
    }
    _newId() {
        let id = this.nextId;
        while (this.byId.has(id)) id = id >= 0x7fffffff ? 1 : id + 1;
        this.nextId = id >= 0x7fffffff ? 1 : id + 1;
        return id;
    }
    _room(bytes) {
        if (bytes > this.budgetBytes) return false;
        while (this.used + bytes > this.budgetBytes || this.byKey.size + 1 > this.maxSlots) {
            let victim = null;
            this.byKey.forEach(e => { if (e.frameUse !== this.frame && (!victim || e.lastUse < victim.lastUse)) victim = e; });
            if (!victim) return false;
            this._evict(victim);
        }
        return true;
    }
    _evict(e) {
        this.byKey.delete(e.key); this.byId.delete(e.id);
        this.used -= e.bytes;
        this.stats.evictions++;
        try { this.onDrop(e.id); } catch (err) { if (this.log) this.log.warn('image drop: ' + err.message); }
    }
    get count() { return this.byKey.size; }
}

module.exports = { ImageCache: ImageCache, MiB: MiB, PENDING: PENDING, MAX_REFUSED: MAX_REFUSED };
