// SPDX-License-Identifier: MIT
'use strict';
// cancel_token, backoff, limiter.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const C = require('../cancel_token');
const B = require('../backoff');
const { createLimiter } = require('../limiter');

const delay = ms => new Promise(r => setTimeout(r, ms));

describe('networking/cancel_token', () => {
    it('has the AbortSignal shape and fires listeners once', () => {
        const src = C.createCancelSource();
        let n = 0, ev = null;
        const fn = e => { n++; ev = e; };
        src.token.addEventListener('abort', fn);
        src.token.addEventListener('abort', fn);   // duplicate ignored
        assert.strictEqual(src.token.aborted, false);
        src.cancel('why');
        src.cancel('again');
        assert.strictEqual(n, 1);
        assert.strictEqual(ev.type, 'abort');
        assert.strictEqual(src.token.aborted, true);
        assert.strictEqual(src.token.reason, 'why');
        assert.throws(() => src.token.throwIfAborted(), e => e.code === 'ECANCELED');
    });
    it('onAbort fires now for an aborted signal; removeEventListener and anySignal work', () => {
        const a = C.createCancelSource(), b = C.createCancelSource();
        let fired = 0;
        const un = C.onAbort(a.token, () => fired++);
        un();
        a.cancel();
        assert.strictEqual(fired, 0);
        C.onAbort(a.token, () => fired++);
        assert.strictEqual(fired, 1);
        const any = C.anySignal([null, b.token]);
        assert.strictEqual(any.aborted, false);
        b.cancel('b');
        assert.strictEqual(any.aborted, true);
        assert.strictEqual(any.reason, 'b');
    });
    it('a throwing listener does not stop the others', () => {
        const s = C.createCancelSource();
        let ok = false;
        s.token.addEventListener('abort', () => { throw new Error('x'); });
        s.token.addEventListener('abort', () => { ok = true; });
        s.cancel();
        assert.ok(ok);
    });
});

describe('networking/backoff', () => {
    it('exponential delays with caps and jitter modes', () => {
        const one = () => 0.999999;
        assert.deepStrictEqual([0, 1, 2, 3, 10].map(n => B.backoffDelay(n, { baseMs: 100, maxMs: 1000, jitter: 'none' })), [100, 200, 400, 800, 1000]);
        assert.strictEqual(B.backoffDelay(2, { baseMs: 100, random: () => 0 }), 0);
        assert.ok(B.backoffDelay(2, { baseMs: 100, random: one }) <= 400);
        assert.strictEqual(B.backoffDelay(1, { baseMs: 100, jitter: 'equal', random: () => 0 }), 100);
    });
    it('parses Retry-After seconds and dates', () => {
        assert.strictEqual(B.parseRetryAfter('3'), 3000);
        assert.strictEqual(B.parseRetryAfter(new Date(10000).toUTCString(), 4000), 6000);
        assert.strictEqual(B.parseRetryAfter('soon'), null);
    });
    it('retry treats a numeric verdict of 0 as "retry now" and a negative one as "stop"', async () => {
        const delays = [];
        let calls = 0;
        const v = await B.retry(async () => ++calls, { retries: 3, shouldRetry: (e, r) => (r < 2 ? 0 : false), sleep: ms => { delays.push(ms); return Promise.resolve(); } });
        assert.strictEqual(v, 2);
        assert.deepStrictEqual(delays, [0]);
        calls = 0;
        assert.strictEqual(await B.retry(async () => ++calls, { retries: 3, shouldRetry: () => -1, sleep: () => Promise.resolve() }), 1);
    });
    it('retry stops on success, rethrows after the last attempt, and sleep is cancellable', async () => {
        let calls = 0;
        const v = await B.retry(async () => { calls++; if (calls < 3) throw Object.assign(new Error('x'), { code: 'ENET' }); return 'ok'; }, { retries: 5, sleep: () => Promise.resolve() });
        assert.strictEqual(v, 'ok');
        calls = 0;
        let err = null;
        try { await B.retry(async () => { calls++; throw Object.assign(new Error('x'), { code: 'ENET' }); }, { retries: 2, sleep: () => Promise.resolve() }); } catch (e) { err = e; }
        assert.strictEqual(err.code, 'ENET');
        assert.strictEqual(calls, 3);
        const src = C.createCancelSource();
        setTimeout(() => src.cancel(), 20);
        let e2 = null;
        try { await B.sleep(5000, src.token); } catch (e) { e2 = e; }
        assert.strictEqual(e2.code, 'ECANCELED');
    });
});

describe('networking/limiter', () => {
    it('never runs more than `concurrency` tasks and keeps FIFO order', async () => {
        const lim = createLimiter({ concurrency: 2 });
        let running = 0, peak = 0;
        const order = [];
        const task = i => lim.run(async () => { running++; peak = Math.max(peak, running); order.push(i); await delay(20); running--; return i; });
        const out = await Promise.all([0, 1, 2, 3, 4].map(task));
        assert.deepStrictEqual(out, [0, 1, 2, 3, 4]);
        assert.deepStrictEqual(order, [0, 1, 2, 3, 4]);
        assert.strictEqual(peak, 2);
    });
    it('rate limit: at most N starts per second', async () => {
        let t = 0;
        const lim = createLimiter({ concurrency: 10, ratePerSec: 3, now: () => t });
        const started = [];
        const ps = [0, 1, 2, 3, 4].map(i => lim.run(async () => { started.push(i); }));
        await delay(10);
        assert.deepStrictEqual(started, [0, 1, 2]);
        t = 1001;
        await delay(1100);   // the limiter's real timer fires and re-checks with the fake clock
        await Promise.all(ps);
        assert.deepStrictEqual(started, [0, 1, 2, 3, 4]);
    });
    it('a queued task is dropped when its signal aborts; full queue rejects', async () => {
        const lim = createLimiter({ concurrency: 1, maxQueue: 1 });
        const src = C.createCancelSource();
        const first = lim.run(() => delay(50));
        const second = lim.run(() => 'never', { signal: src.token });
        let full = null;
        try { await lim.run(() => 1); } catch (e) { full = e; }
        assert.strictEqual(full.code, 'EQUEUEFULL');
        src.cancel();
        let e2 = null;
        try { await second; } catch (e) { e2 = e; }
        assert.strictEqual(e2.code, 'ECANCELED');
        await first;
        assert.strictEqual(lim.active, 0);
        assert.strictEqual(lim.queued, 0);
    });
});
