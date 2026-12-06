// SPDX-License-Identifier: MIT
'use strict';
// Concurrency + rate limiter (TMDB: about 20 req/s, at most 6 at once; ARCHITECTURE §5.1).
//
//   const lim = createLimiter({ concurrency: 6, ratePerSec: 20, maxQueue: 500 });
//   lim.run(() => request(opts), { signal }) -> Promise of fn's result
//   lim.active, lim.queued   counters
//
// - At most `concurrency` tasks run at once (default 6).
// - With ratePerSec > 0, at most that many tasks START in any sliding 1000 ms window.
// - A task still waiting in the queue is removed when its signal aborts (rejects ECANCELED);
//   a running task is not touched (pass the same signal into the task to cancel it).
// - With a full queue run() rejects at once with code EQUEUEFULL.
// - FIFO order. Timers are unref'd so a limiter never keeps a process alive.

const { onAbort, canceledError } = require('./cancel_token');

function createLimiter(opts) {
    opts = opts || {};
    const concurrency = opts.concurrency > 0 ? Math.floor(opts.concurrency) : 6;
    const rate = opts.ratePerSec > 0 ? Math.floor(opts.ratePerSec) : 0;
    const maxQueue = opts.maxQueue > 0 ? Math.floor(opts.maxQueue) : Infinity;
    const now = typeof opts.now === 'function' ? opts.now : Date.now;
    const queue = [], starts = [];
    let active = 0, timer = null;

    function windowFull() {
        if (!rate) return 0;
        const t = now();
        while (starts.length && starts[0] <= t - 1000) starts.shift();
        return starts.length >= rate ? starts[0] + 1000 - t : 0;
    }

    function pump() {
        while (active < concurrency && queue.length) {
            const wait = windowFull();
            if (wait > 0) {
                if (!timer) {
                    timer = setTimeout(() => { timer = null; pump(); }, wait);
                    if (timer.unref) timer.unref();
                }
                return;
            }
            const item = queue.shift();
            item.unsub();
            if (rate) starts.push(now());
            active++;
            let p;
            try { p = Promise.resolve(item.fn()); } catch (e) { p = Promise.reject(e); }
            p.then(v => { active--; item.resolve(v); pump(); }, e => { active--; item.reject(e); pump(); });
        }
    }

    function run(fn, runOpts) {
        const signal = runOpts && runOpts.signal;
        return new Promise((resolve, reject) => {
            if (signal && signal.aborted) { reject(canceledError(signal.reason)); return; }
            if (queue.length >= maxQueue) {
                const e = new Error('limiter queue full'); e.code = 'EQUEUEFULL'; reject(e); return;
            }
            const item = { fn: fn, resolve: resolve, reject: reject, unsub: () => {} };
            queue.push(item);
            item.unsub = onAbort(signal, () => {
                const i = queue.indexOf(item);
                if (i >= 0) { queue.splice(i, 1); reject(canceledError(signal.reason)); }
            });
            pump();
        });
    }

    return {
        run: run,
        get active() { return active; },
        get queued() { return queue.length; }
    };
}

module.exports = { createLimiter: createLimiter };
