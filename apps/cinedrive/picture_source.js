// SPDX-License-Identifier: MIT
'use strict';
// Pictures from Core (docs/CORE_API.md §5 image.get): the UI has no network and decodes no JPEG; Core
// fetches, decodes, scales and premultiplies, and writes an RGBA file the UI reads at once. This is the
// ImageCache loader: a key names (TMDB path, size bucket, box, fit); the first ask starts image.get and
// returns PENDING, the file's bytes are kept (bounded) until the cache takes them, and onReady() asks the
// host to draw again. Sizes are capped at 1024 px (renderer limit, MGU_COMPATIBILITY §4.4).
// Failures: a permanent one (not found, a picture Core cannot use at any size it tried: details
// UNUSABLE) keeps the placeholder for the rest of the session; a transient one (Core down, timeout,
// HTTP 5xx) is asked again after 15 s, then 30, 60 ... at most 5 min per picture, so a broken picture
// or host cannot keep Core busy. `busy` (Core has too much image work) is no failure of the picture: it
// is asked again after BUSY_MS, without the growing pause.
// At most MAX_INFLIGHT image.get calls run at once (0.1.7): Core answers `busy` above its 16 jobs
// (image_service.js maxJobs) and the home screen alone shows 20+ pictures. Asks over the limit wait here
// (PENDING), the latest asked first (what is on screen now), at most MAX_QUEUED of them.
// When a pause ends the host is asked to draw again (onReady): a tile on screen asks again by itself,
// without the user touching anything (before 0.1.7 a tile whose ask failed stayed empty until the
// next input).
const fs = require('fs');
const { PENDING } = require('../../packages/ui/image_cache');

const MAX_SIDE = 1024;
const RETRY_MS = 15000;                 // a transient failure (Core down, timeout) is asked again after this
const RETRY_MAX_MS = 300000;            // ... doubled per failure of the same picture, up to this
const BUSY_MS = 2000;                   // Core said `busy`: asked again after this (no doubling)
const MAX_INFLIGHT = 6;                 // image.get calls at once (Core: 16 jobs, 4 fetches)
const MAX_QUEUED = 64;                  // asks waiting for a free call; the oldest is forgotten
const PERMANENT = ['not_found', 'bad_args', 'too_large', 'bad_reply', 'unknown_cmd', 'bad_file'];
// image.get `upstream` details that mean "this picture cannot be used" (image_service.js): Core has
// already tried a smaller size and remembers the picture for an hour
const UNUSABLE = ['unsupported image format', 'image too large', 'image refused'];
function permanent(e) {
    const code = e && e.code;
    return PERMANENT.indexOf(code) >= 0 || (code === 'upstream' && UNUSABLE.indexOf(e.detail) >= 0);
}

/** Picture key for an image request; '' when there is no path. */
function pictureKey(path, size, w, h, fit) {
    if (!path || !/^\/[A-Za-z0-9._-]{1,200}$/.test(path)) return '';
    return 'tmdb|' + (size || 'w342') + '|' + Math.min(MAX_SIDE, Math.round(w)) + 'x' + Math.min(MAX_SIDE, Math.round(h)) + '|' + (fit || 'cover') + '|' + path;
}
function parseKey(key) {
    const m = /^tmdb\|(w\d+|original)\|(\d+)x(\d+)\|(cover|contain|none)\|(\/[A-Za-z0-9._-]{1,200})$/.exec(String(key));
    if (!m) return null;
    const w = Number(m[2]), h = Number(m[3]);
    if (!(w >= 1 && h >= 1 && w <= MAX_SIDE && h <= MAX_SIDE)) return null;
    return { size: m[1], w: w, h: h, fit: m[4], path: m[5] };
}

/**
 * @param {{core: {call: Function}, onReady?: function(string), log?: Object, now?: function(): number,
 *   readFile?: Function, maxBytes?: number, maxInflight?: number,
 *   timers?: {setTimeout: Function, clearTimeout: Function}}} opts
 */
function createPictureSource(opts) {
    const core = opts.core, log = opts.log || { warn() {} }, now = opts.now || Date.now;
    const readFile = opts.readFile || fs.readFile;
    const maxBytes = opts.maxBytes || 8 * 1024 * 1024;
    const maxInflight = opts.maxInflight > 0 ? opts.maxInflight : MAX_INFLIGHT;
    const timers = opts.timers || { setTimeout: setTimeout, clearTimeout: clearTimeout };
    const ready = new Map();            // key -> {w, h, rgba}
    const inflight = new Map();         // key -> promise
    const queue = new Map();            // key -> request, waiting for a free call (Map order: last asked last)
    let wake = null, wakeAt = Infinity;  // one timer: the earliest end of a pause
    const backoff = new Map();          // key -> retry-after time
    const failed = new Map();           // key -> transient failures in a row (bounded with backoff)
    let readyBytes = 0;
    const stats = { requests: 0, failures: 0, dropped: 0 };
    const waiters = [];

    function settleWaiters() { if (!inflight.size && !queue.size) waiters.splice(0).forEach(fn => fn()); }
    /** Asks the host to draw again when the earliest pause ends, so tiles on screen ask again. */
    function wakeAfter(at) {
        if (at >= wakeAt || at === Infinity) return;
        if (wake) timers.clearTimeout(wake);
        wakeAt = at;
        wake = timers.setTimeout(() => {
            wake = null; wakeAt = Infinity;
            let next = Infinity;
            const t = now();
            backoff.forEach(v => { if (v > t && v < next) next = v; });
            if (next !== Infinity) wakeAfter(next);
            if (opts.onReady) opts.onReady(null);
        }, Math.max(0, at - now()) + 50);
        if (wake && wake.unref) wake.unref();
    }
    /** Starts the latest waiting ask while there is a free call. */
    function pump() {
        while (inflight.size < maxInflight && queue.size) {
            const key = Array.from(queue.keys()).pop(), req = queue.get(key);
            queue.delete(key);
            const after = backoff.get(key);
            if (ready.has(key) || inflight.has(key) || (after && now() < after)) continue;
            backoff.delete(key);
            fetch(key, req);
        }
    }
    function keep(key, pic) {
        const bytes = pic.rgba.length;
        while (readyBytes + bytes > maxBytes && ready.size) {
            const first = ready.keys().next().value;
            readyBytes -= ready.get(first).rgba.length; ready.delete(first); stats.dropped++;
        }
        ready.set(key, pic); readyBytes += bytes;
    }
    function read(file, expect, again) {
        return new Promise((resolve, reject) => readFile(file, (e, buf) => {
            if (e) { reject(Object.assign(new Error('read ' + e.code), { code: e.code === 'ENOENT' && again ? 'retry' : 'bad_file' })); return; }
            if (buf.length !== expect) { reject(Object.assign(new Error('size ' + buf.length + ' != ' + expect), { code: 'bad_file' })); return; }
            resolve(buf);
        }));
    }
    function fetch(key, req) {
        stats.requests++;
        const args = { path: req.path, size: req.size, w: req.w, h: req.h, fit: req.fit };
        const once = again => core.call('image.get', args).then(r => {
            if (r.format !== 'rgba8888' || r.premultiplied !== true || r.bytes !== r.w * r.h * 4 || r.w > MAX_SIDE || r.h > MAX_SIDE) throw Object.assign(new Error('unexpected picture'), { code: 'bad_file' });
            return read(r.file, r.bytes, again).then(buf => ({ w: r.w, h: r.h, rgba: buf }));
        });
        const p = once(true).catch(e => (e && e.code === 'retry' ? once(false) : Promise.reject(e))).then(pic => {
            inflight.delete(key);
            failed.delete(key);
            keep(key, pic);
            if (opts.onReady) opts.onReady(key);
        }, e => {
            inflight.delete(key);
            stats.failures++;
            const code = e && e.code;
            if (permanent(e)) { failed.delete(key); backoff.set(key, Infinity); } else if (code === 'busy') {
                backoff.set(key, now() + BUSY_MS);
                wakeAfter(now() + BUSY_MS);
            } else {
                const n = Math.min(10, (failed.get(key) || 0) + 1);
                failed.set(key, n);
                if (failed.size > 500) failed.delete(failed.keys().next().value);
                backoff.set(key, now() + Math.min(RETRY_MAX_MS, RETRY_MS * Math.pow(2, n - 1)));
                wakeAfter(backoff.get(key));
            }
            if (PERMANENT.indexOf(code) < 0 && code !== 'busy' && log.warn) log.warn('picture: ' + (code || e.message) + (e && e.detail ? ' (' + String(e.detail).slice(0, 40) + ')' : ''));
            if (opts.onReady) opts.onReady(key);   // redraw: a permanent failure turns into a placeholder
        }).then(pump, pump).then(settleWaiters, settleWaiters);
        inflight.set(key, p);
    }

    /** ImageCache loader. */
    function loader(key) {
        const pic = ready.get(key);
        if (pic) { ready.delete(key); readyBytes -= pic.rgba.length; return pic; }
        const req = parseKey(key);
        if (!req) return null;
        if (inflight.has(key)) return PENDING;
        const after = backoff.get(key);
        if (after === Infinity) return null;
        if (after && now() < after) { wakeAfter(after); return PENDING; }
        backoff.delete(key);
        if (inflight.size < maxInflight && !queue.size) { fetch(key, req); return PENDING; }
        // over the limit: wait, the latest asked first (it is on screen now)
        queue.delete(key);
        queue.set(key, req);
        if (queue.size > MAX_QUEUED) queue.delete(queue.keys().next().value);
        pump();
        return PENDING;
    }
    /** Fetches a picture ahead and keeps its bytes here (bounded by maxBytes) until it is drawn; only when a call is free. */
    function prefetch(key) {
        const req = parseKey(key), after = backoff.get(key);
        if (req && inflight.size < maxInflight && !queue.size && !ready.has(key) && !inflight.has(key) && !(after && now() < after)) fetch(key, req);
    }
    return {
        loader: loader,
        prefetch: prefetch,
        key: pictureKey,
        stats: stats,
        /** image.get calls running or waiting for a free call. */
        get inflight() { return inflight.size + queue.size; },
        /** Resolves when no request is in flight or waiting (tests). */
        idle() { return inflight.size || queue.size ? new Promise(r => waiters.push(r)) : Promise.resolve(); },
        /** Core came back: transient failures may be asked again at once. */
        resetBackoff() { backoff.forEach((v, k) => { if (v !== Infinity) backoff.delete(k); }); failed.clear(); }
    };
}

module.exports = { createPictureSource: createPictureSource, pictureKey: pictureKey, parseKey: parseKey, MAX_SIDE: MAX_SIDE, RETRY_MS: RETRY_MS, RETRY_MAX_MS: RETRY_MAX_MS,
    BUSY_MS: BUSY_MS, MAX_INFLIGHT: MAX_INFLIGHT };
