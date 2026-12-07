// SPDX-License-Identifier: MIT
'use strict';
// image.get (docs/CORE_API.md §5, ARCHITECTURE §6.4, ADR-0025): fetch a TMDB image, decode
// (JPEG baseline / PNG, pure JS, size-capped), scale, premultiply, write <imgDir>/<key>.rgba.
//
//   const svc = createImageService({ store, http, log });
//   await svc.get({path, size, w?, h?, fit}, signal) -> {key, file, w, h, stride, bytes, format, premultiplied}
// - URL: https://image.tmdb.org/t/p/<size><path>, only that host, no redirects (tmdb_hosts.js,
//   ADR-0031). Image requests carry no key.
// - Input ≤ 2 MiB (maxInputBytes), 15 s timeout; same (path,size,w,h,fit) in flight -> one fetch.
// - Shared work is bounded (a slow or hostile image host must not pile work up in Core): at most
//   `maxFetches` (4) fetches at a time, at most `maxJobs` (16) distinct images in flight (more: ipc
//   `busy`, the UI asks again later), so at most maxJobs fetched bodies wait for a decode. Each job counts
//   its waiters; when the last one cancels or times out (its ipc signal aborts) the fetch or decode is
//   aborted too.
// - At most `maxDecodes` (1) decodes at a time. Every CPU-heavy step yields to the event loop about
//   every 8 ms: JPEG decode, PNG unfilter + RGBA conversion, premultiply and resize (slice_runner.js).
//   Size caps: ≤ 8192 px per side; JPEG ≤ 9 Mpx, PNG ≤ 4 Mpx (maxPngPixels).
// - Errors (ipc codes): not_found (404 / bad path), tls, dns, unreachable, timeout, canceled, upstream (other
//   statuses, not an image, progressive JPEG or other unsupported format, too big).
// - A picture in a format we cannot decode (progressive JPEG, too many pixels) is remembered for
//   BAD_MS, so the UI's retry every 15 s does not download it again. Measured 2026-12-06 from a desk:
//   image.tmdb.org serves some sizes of some pictures (often cast photos) as progressive JPEG.
// - The reason behind `upstream` is logged (WARN, the same reason at most once a minute).
// Logs: host only, never the path's query (there is none) or headers.

const crypto = require('crypto');
const { ipcError } = require('../ipc/ipc_server');
const { decodeJpegAsync } = require('./jpeg_decoder');
const { decodePng, MAX_PIXELS: PNG_MAX_PIXELS } = require('./png_decoder');
const R = require('./image_resize');
const { runSliced } = require('./slice_runner');
const { createCancelSource } = require('../networking/cancel_token');
const { onlyHost, IMAGE_HOST, OFFICIAL_IMAGE_BASE } = require('../providers/tmdb/tmdb_hosts');
const logSilent = require('../log/log').silent;

const BAD_MS = 3600000, BAD_MAX = 500, NOTE_MS = 60000;
const PATH_RE = /^\/[A-Za-z0-9._-]{1,200}$/;

/** File key of a request. The image base is part of it: pictures an older version fetched from a
 *  user-set address (ADR-0031) have other keys and are never served. */
function keyOf(a) {
    return 'img_' + crypto.createHash('sha1').update([a.path, a.size, a.w || 0, a.h || 0, a.fit || 'cover', OFFICIAL_IMAGE_BASE].join('|')).digest('hex').slice(0, 40);
}

function createImageService(opts) {
    const store = opts.store, http = onlyHost(opts.http, IMAGE_HOST);
    const log = opts.log || logSilent;
    const maxInput = opts.maxInputBytes || 2 * 1024 * 1024;
    const timeoutMs = opts.timeoutMs || 15000;
    const maxDecodes = opts.maxDecodes || 1;
    const maxFetches = opts.maxFetches || 4;
    const maxJobs = opts.maxJobs || 16;
    const decodeCaps = { maxSide: opts.maxSide || 8192, maxPixels: opts.maxPixels || 9000000 };
    const pngCaps = { maxSide: decodeCaps.maxSide, maxPixels: Math.min(decodeCaps.maxPixels, opts.maxPngPixels || PNG_MAX_PIXELS) };
    const inflight = new Map();         // key -> {p, waiters, cancel}
    const bad = new Map();              // key -> {what, at}: undecodable pictures, oldest first
    const noted = new Map();            // reason -> time of its last log line
    const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
    /** @param {string} why a fixed text, a status or a decoder message (no path, no URL) */
    function note(why) {
        const now = clock(), last = noted.get(why);
        if (last !== undefined && now >= last && now - last < NOTE_MS) return;
        if (noted.size >= 50) noted.clear();
        noted.set(why, now);
        log.warn('picture not usable', { why: why });
    }
    const stats = { fetched: 0, decoded: 0, failed: 0, aborted: 0, busy: 0 };

    /** Counting semaphore whose waiters leave the queue when their token aborts. */
    function semaphore(max) {
        let running = 0;
        const queue = [];
        return {
            acquire(token) {
                if (token && token.aborted) return Promise.reject(ipcError('canceled'));
                if (running < max) { running++; return Promise.resolve(); }
                return new Promise((resolve, reject) => {
                    const w = { resolve: resolve };
                    const onAbort = () => { const i = queue.indexOf(w); if (i >= 0) queue.splice(i, 1); reject(ipcError('canceled')); };
                    w.resolve = () => { if (token) token.removeEventListener('abort', onAbort); resolve(); };
                    if (token) token.addEventListener('abort', onAbort);
                    queue.push(w);
                });
            },
            release() { const next = queue.shift(); if (next) next.resolve(); else running--; }
        };
    }
    const decodes = semaphore(maxDecodes), fetches = semaphore(maxFetches);

    async function fetchImage(a, signal) {
        const url = OFFICIAL_IMAGE_BASE + '/' + a.size + a.path;
        let res;
        try {
            res = await http.request({ method: 'GET', url: url, headers: { Accept: 'image/jpeg, image/png', 'User-Agent': 'CINEDRIVE' }, timeoutMs: timeoutMs, maxBytes: maxInput, signal: signal });
        } catch (e) {
            const code = e && e.code;
            if (code === 'ECANCELED') throw ipcError('canceled');
            if (code === 'ETIMEDOUT') throw ipcError('timeout', 'images');
            if (code === 'ETOOBIG') note('larger than 2 MiB');
            if (code === 'ETOOBIG') throw ipcError('upstream', 'image larger than 2 MiB');
            if (e && e.tls) throw ipcError('tls', 'images');
            // same split as core_errors.networkKind (contract 1.1): the name did not resolve -> dns
            if (code === 'ENET') throw ipcError(e.dns ? 'dns' : 'unreachable', 'images');
            throw ipcError('upstream', 'images');
        }
        stats.fetched++;
        if (res.status === 404) throw ipcError('not_found', 'image');
        if (res.status !== 200) { note('HTTP ' + (res.status | 0)); throw ipcError('upstream', 'images HTTP ' + res.status); }
        return Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || '');
    }

    async function decode(body, signal) {
        if (body.length > 3 && body[0] === 0xff && body[1] === 0xd8) return decodeJpegAsync(body, Object.assign({ signal: signal }, decodeCaps));
        if (body.length > 8 && body[0] === 0x89 && body.toString('latin1', 1, 4) === 'PNG') {
            const img = await decodePng(body, Object.assign({ signal: signal }, pngCaps));
            img.alpha = true;
            return img;
        }
        throw Object.assign(new Error('not a JPEG or PNG'), { code: 'EFORMAT' });
    }

    async function produce(a, key, signal) {
        await fetches.acquire(signal);
        let body;
        try { body = await fetchImage(a, signal); } finally { fetches.release(); }
        await decodes.acquire(signal);
        let img;
        try {
            img = await decode(body, signal);
            if (img.alpha) await runSliced(R.premultiplySteps(img.rgba), { signal: signal });
            const g = R.geometry(img.w, img.h, { fit: a.fit, w: a.w, h: a.h, maxSide: 1024 });
            const out = await runSliced(R.resizeSteps(img.rgba, img.w, img.h, g.crop, g.dw, g.dh), { signal: signal });
            img = null;
            stats.decoded++;
            return store.put(key, { w: g.dw, h: g.dh }, out);
        } catch (e) {
            if (e && e.ipcCode) throw e;
            if (e && e.code === 'ECANCELED') throw ipcError('canceled');
            stats.failed++;
            const what = e && /UNSUPPORTED/.test(e.code) ? 'unsupported image format' : e && /TOO_LARGE/.test(e.code) ? 'image too large' : 'bad image data';
            note(String(e && e.message || 'error').slice(0, 60));
            // the same bytes would come again; bad data may be a broken transfer and is asked again
            if (what !== 'bad image data') {
                bad.delete(key);
                if (bad.size >= BAD_MAX) bad.delete(bad.keys().next().value);
                bad.set(key, { what: what, at: clock() });
            }
            throw ipcError('upstream', what);
        } finally { decodes.release(); }
    }

    function reply(m) {
        return { key: m.key, file: m.file, w: m.w, h: m.h, stride: m.stride, bytes: m.bytes, format: 'rgba8888', premultiplied: true };
    }

    async function get(a, signal) {
        if (!PATH_RE.test(a.path || '')) throw ipcError('not_found', 'image path');
        const key = keyOf(a);
        const hit = store.get(key);
        if (hit) return reply(hit);
        if (signal && signal.aborted) throw ipcError('canceled');
        const known = bad.get(key), age = known ? clock() - known.at : 0;
        if (known && age >= 0 && age < BAD_MS) throw ipcError('upstream', known.what);
        let job = inflight.get(key);
        if (!job) {
            if (inflight.size >= maxJobs) { stats.busy++; throw ipcError('busy', 'images'); }
            // shared by every caller of the same key; aborted when the last waiter has gone
            const cancel = createCancelSource();
            job = { p: null, waiters: 0, cancel: cancel };
            const j = job;
            j.p = produce(a, key, cancel.token);
            inflight.set(key, j);
            const clear = () => { if (inflight.get(key) === j) inflight.delete(key); };
            j.p.then(clear, clear);
        }
        const j = job;
        j.waiters++;
        let left = false;
        const leave = () => {
            if (left) return;
            left = true;
            if (--j.waiters <= 0 && !j.cancel.token.aborted) {
                // nobody waits any more: stop the fetch / decode and free the slot at once
                if (inflight.get(key) === j) inflight.delete(key);
                stats.aborted++;
                j.cancel.cancel('no waiters');
            }
        };
        if (!signal) {
            try { return reply(await j.p); } finally { left = true; j.waiters--; }
        }
        return reply(await new Promise((resolve, reject) => {
            const onAbort = () => { leave(); reject(ipcError('canceled')); };
            signal.addEventListener('abort', onAbort);
            j.p.then(v => { signal.removeEventListener('abort', onAbort); left = true; j.waiters--; resolve(v); },
                e => { signal.removeEventListener('abort', onAbort); left = true; j.waiters--; reject(e); });
        }));
    }

    return { get: get, keyOf: keyOf, stats: () => Object.assign({ jobs: inflight.size }, stats) };
}

module.exports = { createImageService: createImageService, keyOf: keyOf, OFFICIAL_IMAGE_BASE: OFFICIAL_IMAGE_BASE };
