// SPDX-License-Identifier: MIT
'use strict';
// Exponential backoff with jitter, cancellable sleep, and a generic retry loop.
//
//   backoffDelay(attempt, opts) -> ms      attempt 0 = first retry
//       opts: baseMs (500), maxMs (30000), factor (2), jitter 'full' | 'equal' | 'none' ('full'),
//             random () -> [0,1) (Math.random)
//       full:  random * min(maxMs, base * factor^attempt)          (AWS "full jitter")
//       equal: cap/2 + random * cap/2
//   sleep(ms, signal) -> Promise           rejects with code ECANCELED when the signal aborts
//   retry(fn, opts) -> Promise             fn(attempt) -> Promise
//       opts: retries (3), shouldRetry(errOrNull, resultOrUndefined, attempt) -> false | true | ms,
//             signal, sleep, onRetry(info), plus backoffDelay options.
//       A result is returned as soon as shouldRetry(null, result) is not truthy; an error is
//       rethrown when shouldRetry(err) is not truthy or retries are used up. When shouldRetry
//       returns a number >= 0 (0 included), it retries after that delay (e.g. Retry-After),
//       capped at maxMs; a negative number or NaN means "do not retry".
//   parseRetryAfter(headerValue, nowMs) -> ms | null

const { onAbort, canceledError } = require('./cancel_token');

function backoffDelay(attempt, opts) {
    opts = opts || {};
    const base = opts.baseMs > 0 ? opts.baseMs : 500;
    const max = opts.maxMs > 0 ? opts.maxMs : 30000;
    const factor = opts.factor > 1 ? opts.factor : 2;
    const random = typeof opts.random === 'function' ? opts.random : Math.random;
    const cap = Math.min(max, base * Math.pow(factor, Math.max(0, attempt | 0)));
    const jitter = opts.jitter || 'full';
    if (jitter === 'none') return Math.round(cap);
    if (jitter === 'equal') return Math.round(cap / 2 + random() * cap / 2);
    return Math.round(random() * cap);
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) { reject(canceledError(signal.reason)); return; }
        let unsub = null;
        const timer = setTimeout(() => { if (unsub) unsub(); resolve(); }, Math.max(0, ms));
        unsub = onAbort(signal, () => { clearTimeout(timer); reject(canceledError(signal.reason)); });
    });
}

async function retry(fn, opts) {
    opts = opts || {};
    const retries = opts.retries >= 0 ? opts.retries : 3;
    const should = typeof opts.shouldRetry === 'function' ? opts.shouldRetry : (err => !!err);
    const wait = typeof opts.sleep === 'function' ? opts.sleep : sleep;
    const maxMs = opts.maxMs > 0 ? opts.maxMs : 30000;
    for (let attempt = 0; ; attempt++) {
        if (opts.signal && opts.signal.aborted) throw canceledError(opts.signal.reason);
        let err = null, result;
        try { result = await fn(attempt); } catch (e) { err = e; }
        if (err && err.code === 'ECANCELED') throw err;
        const verdict = attempt < retries ? should(err, err ? undefined : result, attempt) : false;
        const go = typeof verdict === 'number' ? verdict >= 0 && isFinite(verdict) : !!verdict;
        if (!go) { if (err) throw err; return result; }
        const delay = typeof verdict === 'number' && verdict >= 0 ? Math.min(verdict, maxMs) : backoffDelay(attempt, opts);
        if (typeof opts.onRetry === 'function') {
            try { opts.onRetry({ attempt: attempt, delayMs: delay, code: err ? err.code : undefined, status: result && result.status }); } catch (e) { /* ignore */ }
        }
        await wait(delay, opts.signal);
    }
}

function parseRetryAfter(value, nowMs) {
    if (value === undefined || value === null) return null;
    const s = String(value).trim();
    if (/^\d{1,7}$/.test(s)) return Number(s) * 1000;
    const t = Date.parse(s);
    if (isNaN(t)) return null;
    return Math.max(0, t - (nowMs === undefined ? Date.now() : nowMs));
}

module.exports = { backoffDelay: backoffDelay, sleep: sleep, retry: retry, parseRetryAfter: parseRetryAfter };
