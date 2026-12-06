// SPDX-License-Identifier: MIT
'use strict';
// Minimal cancellation signal for Node 8 (no AbortController there).
//
//   const { createCancelSource } = require('../networking/cancel_token');
//   const src = createCancelSource();
//   request({ url, signal: src.token });   src.cancel('user left the screen');
//
// The token has the same shape as a WHATWG AbortSignal as far as our code uses it:
//   token.aborted                     boolean
//   token.reason                      whatever cancel(reason) got (undefined until then)
//   token.addEventListener('abort', fn)    fn({type:'abort', target: token}); called once
//   token.removeEventListener('abort', fn)
// so a real AbortSignal (newer Node) works wherever a token is accepted. As with AbortSignal,
// listeners added after the abort are not called; use onAbort(signal, fn) for "now or later".
//
//   onAbort(signal, fn)        -> unsubscribe(); calls fn synchronously if already aborted
//   timeoutSource(ms)          -> source that cancels itself after ms (timer unref'd)
//   anySignal([s1, s2, ...])   -> token aborted when any input aborts (null/undefined skipped)

function CancelToken() {
    this.aborted = false;
    this.reason = undefined;
    this._listeners = [];
}
CancelToken.prototype.addEventListener = function (type, fn) {
    if (type !== 'abort' || typeof fn !== 'function') return;
    if (this._listeners.indexOf(fn) < 0) this._listeners.push(fn);
};
CancelToken.prototype.removeEventListener = function (type, fn) {
    if (type !== 'abort') return;
    const i = this._listeners.indexOf(fn);
    if (i >= 0) this._listeners.splice(i, 1);
};
CancelToken.prototype.throwIfAborted = function () {
    if (this.aborted) throw canceledError(this.reason);
};
CancelToken.prototype._fire = function (reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    const list = this._listeners.slice();
    this._listeners = [];
    const ev = { type: 'abort', target: this };
    for (let i = 0; i < list.length; i++) {
        try { list[i].call(this, ev); } catch (e) { /* a listener must not break the others */ }
    }
};

/** @returns {{token: CancelToken, cancel: function(*=):void}} */
function createCancelSource() {
    const token = new CancelToken();
    return { token: token, cancel: reason => token._fire(reason === undefined ? 'canceled' : reason) };
}

/** @param {{aborted:boolean, addEventListener:Function, removeEventListener?:Function}} signal */
function onAbort(signal, fn) {
    if (!signal) return () => {};
    if (signal.aborted) { fn(); return () => {}; }
    let done = false;
    const listener = () => { if (!done) { done = true; fn(); } };
    signal.addEventListener('abort', listener);
    return () => {
        done = true;
        if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', listener);
    };
}

function timeoutSource(ms) {
    const src = createCancelSource();
    const timer = setTimeout(() => src.cancel('timeout'), ms);
    if (timer.unref) timer.unref();
    const cancel = src.cancel;
    src.cancel = reason => { clearTimeout(timer); cancel(reason); };
    src.clear = () => clearTimeout(timer);
    return src;
}

function anySignal(signals) {
    const src = createCancelSource();
    const unsubs = [];
    (signals || []).forEach(s => {
        if (!s) return;
        unsubs.push(onAbort(s, () => {
            unsubs.forEach(u => u());
            src.cancel(s.reason);
        }));
    });
    return src.token;
}

function canceledError(reason) {
    const e = new Error('canceled' + (typeof reason === 'string' && reason !== 'canceled' ? ': ' + reason : ''));
    e.code = 'ECANCELED';
    return e;
}

function isSignal(s) {
    return !!s && typeof s === 'object' && typeof s.aborted === 'boolean' && typeof s.addEventListener === 'function';
}

module.exports = {
    CancelToken: CancelToken, createCancelSource: createCancelSource, onAbort: onAbort,
    timeoutSource: timeoutSource, anySignal: anySignal, canceledError: canceledError, isSignal: isSignal
};
