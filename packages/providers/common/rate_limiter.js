// SPDX-License-Identifier: MIT
'use strict';
// Client-side limiter: at most `ratePerSec` request starts in any sliding 1 s window, at most
// `maxConcurrent` in flight, and a global pause (used for HTTP 429 backoff). TMDB: about 20 req/s,
// ≤ 6 concurrent (ADR-0008, FEATURE_PARITY §2).
const { canceledError } = require('./cancel');

/**
 * @param {{ratePerSec?: number, maxConcurrent?: number, now?: function(): number,
 *          setTimeout?: Function, clearTimeout?: Function}} [opts]
 */
function createRateLimiter(opts) {
    const o = opts || {};
    const rate = Math.max(1, o.ratePerSec || 20);
    const maxConcurrent = Math.max(1, o.maxConcurrent || 6);
    const now = o.now || Date.now;
    const setT = o.setTimeout || setTimeout, clearT = o.clearTimeout || clearTimeout;
    const queue = [];
    let starts = []; // timestamps of recent starts
    let active = 0, pausedUntil = 0, timer = null, maxActiveSeen = 0;

    function pump() {
        if (timer) { clearT(timer); timer = null; }
        while (queue.length) {
            const t = now();
            starts = starts.filter(s => t - s < 1000);
            if (active >= maxConcurrent) return;
            let wait = 0;
            if (pausedUntil > t) wait = pausedUntil - t;
            else if (starts.length >= rate) wait = 1000 - (t - starts[0]) + 1;
            if (wait > 0) { timer = setT(pump, wait); return; }
            const job = queue.shift();
            if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
            if (job.signal && job.signal.aborted) { job.reject(canceledError()); continue; }
            starts.push(t);
            active++;
            if (active > maxActiveSeen) maxActiveSeen = active;
            let p;
            try { p = Promise.resolve(job.fn()); } catch (e) { p = Promise.reject(e); }
            p.then(v => { active--; job.resolve(v); pump(); }, e => { active--; job.reject(e); pump(); });
        }
    }

    /**
     * Runs fn when a slot is free. Rejects with code ECANCELED if the signal aborts while queued.
     * @template T @param {function(): Promise<T>} fn @param {*} [signal] @returns {Promise<T>}
     */
    function schedule(fn, signal) {
        return new Promise((resolve, reject) => {
            if (signal && signal.aborted) { reject(canceledError()); return; }
            const job = { fn: fn, resolve: resolve, reject: reject, signal: signal, onAbort: null };
            if (signal) {
                job.onAbort = () => {
                    const i = queue.indexOf(job);
                    if (i >= 0) { queue.splice(i, 1); reject(canceledError()); }
                };
                signal.addEventListener('abort', job.onAbort);
            }
            queue.push(job);
            pump();
        });
    }

    /** Holds every new start for ms (429 backoff). Extends, never shortens, an existing pause. */
    function pause(ms) {
        pausedUntil = Math.max(pausedUntil, now() + Math.max(0, ms));
        pump();
    }

    return {
        schedule: schedule,
        pause: pause,
        stats: function () { return { active: active, queued: queue.length, maxActiveSeen: maxActiveSeen, pausedUntil: pausedUntil }; }
    };
}

module.exports = { createRateLimiter: createRateLimiter };
