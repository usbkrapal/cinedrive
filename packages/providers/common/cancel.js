// SPDX-License-Identifier: MIT
'use strict';
// Minimal AbortSignal-like cancellation for Node 8 (no AbortController before Node 15).
// A signal has `aborted`, `reason`, addEventListener('abort', fn) and removeEventListener('abort', fn),
// so a real AbortSignal (newer Node, tests) can be passed wherever this one is accepted.

/**
 * @typedef {{aborted: boolean, reason?: *, addEventListener: function(string, function): void,
 *            removeEventListener: function(string, function): void}} CancelSignal
 */

/** @returns {{signal: CancelSignal, cancel: function(*=): void}} */
function createCancelSource() {
    let listeners = [];
    const signal = {
        aborted: false,
        reason: null,
        addEventListener: function (type, fn) { if (type === 'abort' && typeof fn === 'function') listeners.push(fn); },
        removeEventListener: function (type, fn) { if (type === 'abort') listeners = listeners.filter(f => f !== fn); }
    };
    function cancel(reason) {
        if (signal.aborted) return;
        signal.aborted = true;
        signal.reason = reason || 'canceled';
        const list = listeners;
        listeners = [];
        list.forEach(fn => { try { fn({ type: 'abort' }); } catch (e) { /* listener errors are ignored */ } });
    }
    return { signal: signal, cancel: cancel };
}

/**
 * Child source that is cancelled when `parent` aborts. Call dispose() when done to unhook.
 * @param {CancelSignal} [parent]
 */
function childSource(parent) {
    const src = createCancelSource();
    let onAbort = null;
    if (parent) {
        if (parent.aborted) src.cancel(parent.reason || 'canceled');
        else {
            onAbort = () => src.cancel(parent.reason || 'canceled');
            parent.addEventListener('abort', onAbort);
        }
    }
    return {
        signal: src.signal,
        cancel: src.cancel,
        dispose: function () { if (parent && onAbort) parent.removeEventListener('abort', onAbort); onAbort = null; }
    };
}

/**
 * Sleep that rejects with {code:'CANCELED'} when the signal aborts.
 * @param {number} ms @param {CancelSignal} [signal] @param {{setTimeout: Function, clearTimeout: Function}} [timers]
 */
function sleep(ms, signal, timers) {
    const t = timers || { setTimeout: setTimeout, clearTimeout: clearTimeout };
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) { reject(canceledError()); return; }
        let onAbort = null;
        const id = t.setTimeout(() => { if (signal && onAbort) signal.removeEventListener('abort', onAbort); resolve(); }, Math.max(0, ms));
        if (signal) {
            onAbort = () => { t.clearTimeout(id); reject(canceledError()); };
            signal.addEventListener('abort', onAbort);
        }
    });
}

function canceledError() {
    const e = new Error('canceled');
    e.code = 'ECANCELED';
    return e;
}

module.exports = { createCancelSource: createCancelSource, childSource: childSource, sleep: sleep, canceledError: canceledError };
