// SPDX-License-Identifier: MIT
'use strict';
// Posters on a screen full of tiles reach the screen without any input (0.1.7). On the car (0.1.6) some
// catalogue tiles stayed empty: the UI asked Core for every tile at once (20+ image.get on Home or a
// grid), Core answers `busy` above its 16 image jobs (image_service.js maxJobs), and a failed ask was
// only asked again on a frame drawn after its pause, which nothing drew while the user did not touch
// anything. The real app on the FAKE Core and FAKE clock; image.get goes through a FAKE gate that
// answers `busy` like Core above `jobs` pictures in flight.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const P = require('../picture_source');

/** Picture keys of tmdb image nodes on screen (inside the view and every scrolling parent): [{key, id}]. */
function onScreen(h) {
    const out = [];
    const inside = (f, c) => f.x < c.x + c.w && f.x + f.w > c.x && f.y < c.y + c.h && f.y + f.h > c.y;
    const visible = n => {
        if (!n.frame || !(n.frame.w > 0) || !inside(n.frame, { x: 0, y: 0, w: 1920, h: 720 })) return false;
        for (let p = n.parent; p; p = p.parent) {
            if (p.props && p.props.visible === false) return false;
            if (p.kind === 'scroll' && p.frame && !inside(n.frame, p.frame)) return false;
        }
        return true;
    };
    const walk = n => {
        if (n.kind === 'image' && /^tmdb\|/.test(n.props.picture || '') && visible(n)) out.push({ key: n.props.picture, id: h.app.images.idFor(n.props.picture) });
        (n.children || []).forEach(walk);
    };
    walk(h.host.scene.root);
    return out;
}

/** image.get through a gate like Core's: more than `jobs` in flight -> busy; fail(args) -> an error code or null. */
function gate(h, jobs, fail) {
    const real = h.app.core.call, g = { running: 0, most: 0, busy: 0, asked: 0, failed: 0 };
    h.app.core.call = function (name, a) {
        if (name !== 'image.get') return real.apply(this, arguments);
        g.asked++;
        const code = fail && fail(a);
        if (code) { g.failed++; return Promise.reject(Object.assign(new Error('FIXTURE ' + code), { code: code, detail: 'images' })); }
        if (g.running >= jobs) { g.busy++; return Promise.reject(Object.assign(new Error('FIXTURE busy'), { code: 'busy', detail: 'images' })); }
        g.most = Math.max(g.most, ++g.running);
        const done = () => { g.running--; };
        return real.apply(this, arguments).then(v => { done(); return v; }, e => { done(); throw e; });
    };
    return g;
}

/** Fake time passes with nobody touching anything. */
async function idle(h, ms) { for (let t = 0; t < ms; t += 500) { h.clk.advance(500); await h.settle(1); } }

describe('pictures: a screen full of posters', () => {
    it('a grid asks Core at most MAX_INFLIGHT pictures at once, never gets busy, and shows every poster', async () => {
        const h = await startHarness({});
        try {
            const g = gate(h, 16);
            h.app.openSection('movies');
            await h.settle(20);
            const pics = onScreen(h);
            assert.ok(pics.length > P.MAX_INFLIGHT * 2, 'a grid shows many posters: ' + pics.length);
            assert.ok(g.most <= P.MAX_INFLIGHT, 'at most ' + P.MAX_INFLIGHT + ' at once: ' + g.most);
            assert.strictEqual(g.busy, 0);
            assert.deepStrictEqual(pics.filter(p => !p.id).map(p => p.key), [], 'every poster on screen is drawn');
        } finally { await h.stop(); }
    });

    it('Core busy (fewer jobs than the UI asks): the tiles get their posters without any input', async () => {
        const h = await startHarness({});
        try {
            const g = gate(h, 2);
            h.app.openSection('movies');
            await h.settle(20);
            await idle(h, 30 * P.BUSY_MS);
            const pics = onScreen(h);
            assert.ok(pics.length > 10, String(pics.length));
            assert.ok(g.busy > 0, 'the gate said busy');
            assert.deepStrictEqual(pics.filter(p => !p.id).map(p => p.key), [], 'every poster on screen is drawn');
        } finally { await h.stop(); }
    });

    it('a timed-out picture is asked again when its pause ends, without any input', async () => {
        const h = await startHarness({});
        try {
            let broken = true;
            const g = gate(h, 16, a => (broken && /[05]\.png$/.test(a.path) ? 'timeout' : null));
            h.app.openSection('movies');
            await h.settle(20);
            assert.ok(g.failed > 0, 'some asks timed out');
            assert.ok(onScreen(h).some(p => !p.id), 'those tiles wait');
            broken = false;
            await idle(h, P.RETRY_MS + 1000);
            assert.deepStrictEqual(onScreen(h).filter(p => !p.id).map(p => p.key), [], 'every poster on screen is drawn');
        } finally { await h.stop(); }
    });
});
