// SPDX-License-Identifier: MIT
'use strict';
// picture_source (the UI's image.get loader) on a FAKE Core: a picture Core cannot use keeps its
// placeholder without asking again; transient failures are asked again with a growing pause (0.1.6);
// at most MAX_INFLIGHT calls at once, `busy` asked again soon, a pause's end redraws (0.1.7).
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { PENDING } = require('../../../packages/ui/image_cache');
const P = require('../picture_source');

function fakeCore(answer) {
    const calls = [];
    return { calls: calls, call: (cmd, args) => { calls.push(args.path + '@' + args.size); return answer(args); } };
}
function ipcErr(code, detail) { const e = new Error('ipc image.get failed: ' + code); e.code = code; if (detail) e.detail = detail; return e; }

describe('picture_source: failures', () => {
    it('a picture Core cannot use (unsupported / too large / refused) or a missing one stays a placeholder, asked once', async () => {
        let t = 0;
        const core = fakeCore(a => Promise.reject(a.path === '/fixtureGone.jpg' ? ipcErr('not_found', 'image')
            : ipcErr('upstream', { '/fixtureA.jpg': 'unsupported image format', '/fixtureB.jpg': 'image too large', '/fixtureC.jpg': 'image refused' }[a.path])));
        const src = P.createPictureSource({ core: core, now: () => t, log: { warn() {} } });
        const keys = ['/fixtureA.jpg', '/fixtureB.jpg', '/fixtureC.jpg', '/fixtureGone.jpg'].map(p => src.key(p, 'w342', 200, 300, 'cover'));
        keys.forEach(k => assert.strictEqual(src.loader(k), PENDING));
        await src.idle();
        for (let i = 0; i < 10; i++) {
            t += 3600000;
            keys.forEach(k => assert.strictEqual(src.loader(k), null, 'placeholder'));
            keys.forEach(k => src.prefetch(k));
        }
        src.resetBackoff();
        keys.forEach(k => assert.strictEqual(src.loader(k), null));
        assert.strictEqual(core.calls.length, 4, core.calls.join());
    });
    it('transient failures (timeout, HTTP 5xx) are asked again after 15 s, 30 s, 60 s ... at most 5 min; success resets', async () => {
        let t = 0, fail = true;
        const core = fakeCore(() => fail ? Promise.reject(ipcErr('upstream', 'images HTTP 503')) : Promise.resolve({ format: 'rgba8888', premultiplied: true, w: 1, h: 1, bytes: 4, file: '/fixture/none' }));
        const src = P.createPictureSource({ core: core, now: () => t, log: { warn() {} }, readFile: (f, cb) => cb(null, Buffer.alloc(4)) });
        const k = src.key('/fixtureFlaky.jpg', 'w500', 100, 150, 'cover');
        const gaps = [];
        let last = 0;
        for (let i = 0; i < 9; i++) {
            const before = core.calls.length;
            // advance one second at a time until the loader asks Core again
            while (core.calls.length === before) { assert.strictEqual(src.loader(k), PENDING); if (core.calls.length === before) t += 1000; }
            gaps.push((t - last) / 1000);
            last = t;
            await src.idle();
        }
        assert.deepStrictEqual(gaps, [0, 15, 30, 60, 120, 240, 300, 300, 300]);
        // Core came back: asked at once; a success clears the count
        src.resetBackoff();
        fail = false;
        const n = core.calls.length;
        assert.strictEqual(src.loader(k), PENDING);
        assert.strictEqual(core.calls.length, n + 1);
        await src.idle();
        assert.strictEqual(src.loader(k).w, 1);
        fail = true;
        t += 1;
        src.loader(k);
        await src.idle();
        t += P.RETRY_MS;
        src.loader(k);
        assert.strictEqual(core.calls.length, n + 3, 'back to 15 s after a success');
    });
});

/** FAKE timers: run(ms) moves time on and fires what is due. */
function fakeTimers() {
    let t = 0, seq = 0;
    const due = new Map();
    return {
        now: () => t,
        timers: { setTimeout: (fn, ms) => { const id = ++seq; due.set(id, { at: t + ms, fn: fn }); return id; }, clearTimeout: id => { due.delete(id); } },
        run(ms) {
            const end = t + ms;
            for (;;) {
                let next = null;
                due.forEach((d, id) => { if (d.at <= end && (!next || d.at < next.at)) next = { id: id, at: d.at, fn: d.fn }; });
                if (!next) break;
                due.delete(next.id); t = next.at; next.fn();
            }
            t = end;
        },
        get pending() { return due.size; }
    };
}
function okPicture() { return { format: 'rgba8888', premultiplied: true, w: 1, h: 1, bytes: 4, file: '/fixture/none' }; }

describe('picture_source: load on Core (0.1.7)', () => {
    it('at most MAX_INFLIGHT calls at once; the rest wait, the latest asked first; prefetch only fills a free call', async () => {
        const held = [];
        const core = fakeCore(() => new Promise(r => held.push(() => r(okPicture()))));
        const src = P.createPictureSource({ core: core, log: { warn() {} }, readFile: (f, cb) => cb(null, Buffer.alloc(4)) });
        const keys = Array.from({ length: 20 }, (x, i) => src.key('/fixtureQ' + i + '.jpg', 'w342', 200, 300, 'cover'));
        keys.forEach(k => assert.strictEqual(src.loader(k), PENDING));
        assert.strictEqual(core.calls.length, P.MAX_INFLIGHT);
        assert.strictEqual(src.inflight, 20, 'running + waiting');
        src.prefetch(src.key('/fixturePre.jpg', 'w342', 200, 300, 'cover'));
        assert.strictEqual(core.calls.length, P.MAX_INFLIGHT, 'no prefetch while asks wait');
        src.loader(keys[7]);                         // asked again (still on screen): goes first
        held.shift()();
        await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
        assert.strictEqual(core.calls[P.MAX_INFLIGHT], '/fixtureQ7.jpg@w342');
        while (held.length) { held.shift()(); await new Promise(r => setImmediate(r)); }
        await src.idle();
        assert.strictEqual(core.calls.length, 20, 'every ask answered once');
        keys.forEach(k => assert.strictEqual(src.loader(k).w, 1));
    });
    it('busy: asked again after BUSY_MS, the pause does not grow; the end of a pause redraws by itself', async () => {
        const ft = fakeTimers();
        let busy = true, redraws = 0;
        const core = fakeCore(() => busy ? Promise.reject(ipcErr('busy', 'images')) : Promise.resolve(okPicture()));
        const src = P.createPictureSource({ core: core, now: ft.now, timers: ft.timers, log: { warn() {} }, onReady: () => { redraws++; }, readFile: (f, cb) => cb(null, Buffer.alloc(4)) });
        const k = src.key('/fixtureBusy.jpg', 'w342', 200, 300, 'cover');
        for (let i = 0; i < 5; i++) {
            const n = core.calls.length, r = redraws;
            assert.strictEqual(src.loader(k), PENDING);
            assert.strictEqual(core.calls.length, n + 1);
            await src.idle();
            ft.run(P.BUSY_MS - 1);
            assert.strictEqual(src.loader(k), PENDING);
            assert.strictEqual(core.calls.length, n + 1, 'not before BUSY_MS');
            ft.run(100);
            assert.ok(redraws >= r + 2, 'a redraw at the answer and one when the pause ends');
        }
        busy = false;
        src.loader(k);
        await src.idle();
        assert.strictEqual(src.loader(k).w, 1);
    });
    it('a timed-out picture: the host is asked to draw again when its pause ends (no input needed)', async () => {
        const ft = fakeTimers();
        let redraws = 0;
        const core = fakeCore(() => Promise.reject(ipcErr('timeout', 'images')));
        const src = P.createPictureSource({ core: core, now: ft.now, timers: ft.timers, log: { warn() {} }, onReady: () => { redraws++; } });
        src.loader(src.key('/fixtureSlow.jpg', 'w342', 200, 300, 'cover'));
        await src.idle();
        const r = redraws;
        ft.run(P.RETRY_MS - 100);
        assert.strictEqual(redraws, r);
        ft.run(200);
        assert.strictEqual(redraws, r + 1);
        assert.strictEqual(ft.pending, 0, 'no timer left when nothing waits');
    });
});
