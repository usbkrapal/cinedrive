// SPDX-License-Identifier: MIT
'use strict';
// picture_source (the UI's image.get loader) on a FAKE Core: a picture Core cannot use keeps its
// placeholder without asking again; transient failures are asked again with a growing pause (0.1.6).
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
    it('transient failures (timeout, busy, HTTP 5xx) are asked again after 15 s, 30 s, 60 s ... at most 5 min; success resets', async () => {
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
