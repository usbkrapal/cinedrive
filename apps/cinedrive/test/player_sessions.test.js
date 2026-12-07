// SPDX-License-Identifier: MIT
'use strict';
// Several player sessions on one connection (0.1.3 integration review): the old session's late events after
// «Повторить» / another audio track, `expired` after a Core restart, the session.open watchdog against Core's
// own limits. FAKE Core, FAKE player client, FAKE clock; desk only.
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const { OPEN_WATCHDOG_MS } = require('../screen_sources');

const MOVIE = { tmdbType: 'movie', tmdbId: 900002 }, EPISODE = { tmdbType: 'tv', tmdbId: 950001, season: 1, episode: 1 };
const READY = { status: 'ready', session: 'c'.repeat(32), startMs: 5000 };
const wait = ms => new Promise(r => setTimeout(r, ms));

/** A FAKE player client; c.hold = true keeps the next open() without a reply until c.reply() / c.refuse(e). */
function fakeClient() {
    const c = new EventEmitter();
    c.cmds = []; c.opens = [];
    ['video', 'stop', 'pause', 'play', 'seek'].forEach(n => { c[n] = () => { c.cmds.push(n); return Promise.resolve({}); }; });
    c.open = a => {
        c.cmds.push('open'); c.opens.push(a);
        return c.hold ? new Promise((res, rej) => { c.reply = () => res({}); c.refuse = rej; }) : Promise.resolve({});
    };
    return c;
}
/** A playing film; playback.prepare is answered by `prepare(args, n)`. */
async function playing(h, item, prepare) {
    const c = fakeClient(), call = h.app.call, prepares = [];
    h.app.player.ensure = () => Promise.resolve(c);
    h.app.call = (name, a, o) => {
        if (name !== 'playback.prepare') return call(name, a, o);
        prepares.push(a);
        return prepare(a, prepares.length);
    };
    h.app.open('player', { session: 'b'.repeat(32), startMs: 0, title: 'FIXTURE', sourceId: 'FIXTURE', item: item || MOVIE });
    await h.settle();
    ['Resolving', 'Playing'].forEach(s => c.emit('state', { state: s }));
    c.emit('time', { posMs: 1234567, durationMs: 6000000 });
    await h.settle();
    return { c: c, p: h.top(), prepares: prepares };
}
const status = h => h.find('pl:status').props.text;
const oldFails = c => { c.emit('playerError', { code: 'source_gone' }); c.emit('state', { state: 'Error', reason: 'source_gone' }); };
const flags = r => ({ flags: { videoGated: false, reconnecting: r, degraded: false } });

/** Like settle(), but does not wait for tracked calls (an open() without its reply never ends). */
async function flush(h) { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); h.clk.advance(1); } }

describe('player: late events of the old session', () => {
    // the real player writes the reply first and its queued events after it; dev/fake_player.js the other way round
    [false, true].forEach(replyFirst => [2, null].forEach(track => {
        it((track ? 'another audio track' : '«Повторить»') + ', old error ' + (replyFirst ? 'after' : 'before') + ' the open reply: gone with the new session, whose own error shows', async () => {
            const h = await startHarness({});
            try {
                const t = await playing(h, null, () => Promise.resolve(READY)), m = t.p.model;
                t.c.emit('state', { state: 'Reconnecting' });
                t.c.hold = true;
                t.p.reopen(track); await flush(h);
                assert.strictEqual(t.c.opens.length, 2, 'the new session is being opened');
                if (replyFirst) { t.c.reply(); await flush(h); }
                t.c.emit('progress', { stage: 'reconnecting', attempt: 7, waitedMs: 60000, bytes: 0 });
                t.c.emit('flags', flags(true)); t.c.emit('flags', flags(false));
                oldFails(t.c);
                if (!replyFirst) assert.strictEqual(m.error, null, 'not shown while the open runs');
                t.c.emit('state', { state: 'Idle', from: 'Error', reason: 'open' });
                t.c.emit('state', { state: 'Resolving', from: 'Idle', reason: 'open' });
                if (!replyFirst) t.c.reply();
                await h.settle();
                assert.strictEqual(m.error, null);
                assert.strictEqual(m.phase, 'open');
                assert.strictEqual(m.gotMedia, false, 'the old media does not count');
                assert.ok(/^Подключение к TorrServer… \d с$/.test(status(h)), status(h));
                t.c.emit('progress', { stage: 'connecting', attempt: 1, waitedMs: 4000, bytes: 0 });
                assert.ok(/^Подключение к TorrServer… 4 с$/.test(status(h)), 'progress works: ' + status(h));
                t.c.emit('state', { state: 'Playing' }); await h.settle();
                assert.strictEqual(status(h), ' ');
                assert.ok(!h.find('pl:retry'));
                oldFails(t.c); await h.settle();                     // now it is the new session's own
                assert.strictEqual(m.error.code, 'source_gone');
                assert.ok(/^Ошибка воспроизведения/.test(status(h)) && h.find('pl:retry'));
            } finally { await h.stop(); }
        });
    }));
    it('an error of the new session before the open reply is processed stays', async () => {
        const h = await startHarness({});
        try {
            const t = await playing(h, null, () => Promise.resolve(READY));
            t.c.hold = true;
            t.p.reopen(2); await flush(h);
            t.c.emit('state', { state: 'Idle' }); t.c.emit('state', { state: 'Resolving' });
            oldFails(t.c);
            t.c.reply(); await h.settle();
            assert.strictEqual(t.p.model.error.code, 'source_gone');
            assert.ok(/^Ошибка воспроизведения/.test(status(h)), status(h));
        } finally { await h.stop(); }
    });
    it('a refused open shows its error; later errors are shown too', async () => {
        const h = await startHarness({});
        try {
            const t = await playing(h, null, () => Promise.resolve(READY));
            t.c.hold = true;
            t.p.reopen(2); await flush(h);
            t.c.refuse(Object.assign(new Error('x'), { code: 'bad_session' })); await h.settle();
            assert.strictEqual(t.p.model.error.code, 'bad_session');
            t.c.emit('playerError', { code: 'network' });
            assert.strictEqual(t.p.model.error.code, 'network');
        } finally { await h.stop(); }
    });
    it('the old session ending after the open reply does not start the next episode', async () => {
        const h = await startHarness({});
        try {
            const t = await playing(h, EPISODE, () => Promise.resolve(READY));
            t.p.reopen(2); await h.settle();
            ['Ended', 'Idle', 'Resolving', 'Playing'].forEach(s => t.c.emit('state', { state: s }));
            h.clk.advance(3000); await h.settle();
            assert.strictEqual(h.top(), t.p);
            assert.strictEqual(t.p.model.phase, 'open');
        } finally { await h.stop(); }
    });
});

describe('player: `expired` on «Повторить» (Core restarted)', () => {
    const expiredOnce = (a, n) => (n === 1 ? Promise.reject(Object.assign(new Error('expired'), { code: 'expired' })) : Promise.resolve(Object.assign({}, READY, { startMs: a.startMs === undefined ? 777 : a.startMs })));
    async function until(h, fn, what) {
        for (let i = 0; i < 100 && !fn(); i++) { await wait(20); await h.settle(); }
        assert.ok(fn(), what + ': top ' + h.top().id + ', ' + (h.find('src:status') ? h.find('src:status').props.text : ''));
    }
    [true, false].forEach(parked => {
        it('the release is gone: its sources open, nothing starts; the one picked goes on from here, ' + (parked ? 'parked: plays' : 'moving in «Пауза»: no sound, no picture'), async function () {
            this.timeout && this.timeout(20000);
            const h = await startHarness({});
            try {
                h.app.open('sources', { item: MOVIE, title: 'FIXTURE', autoplay: false, resume: false }); await h.settle();
                const oldPicker = h.top(), depth = h.host.nav.depth;
                const t = await playing(h, null, expiredOnce);
                oldFails(t.c); await h.settle();
                h.press('pl:retry');
                await until(h, () => h.top().id === 'sources' && h.top().model.status === 'done' && h.top().model.byId.size, 'the sources');
                assert.strictEqual(h.host.nav.entryOf(oldPicker), null, 'the expired list left the stack');
                assert.strictEqual(h.host.nav.depth, depth);
                h.clk.advance(5000); await h.settle();
                assert.deepStrictEqual([t.prepares.length, t.c.opens.length, h.top().id], [1, 1, 'sources'], 'nothing starts by itself');
                assert.ok(!h.find('src:manual'));
                if (!parked) { h.gate.set(false); await h.settle(); }
                h.top().play(Array.from(h.top().model.byId.values())[0]);
                await until(h, () => t.c.opens.length === 2, 'a new session was opened');
                assert.strictEqual(h.top().id, 'player');
                assert.notStrictEqual(t.prepares[1].sourceId, 'FIXTURE');
                assert.deepStrictEqual(t.prepares[1].item, MOVIE);
                assert.strictEqual(t.prepares[1].startMs, 1234567);
                assert.strictEqual(t.c.opens[1].startMs, 1234567);
                assert.strictEqual(t.c.opens[1].autoplay, parked);
                assert.strictEqual(h.find('pl:video').props.active, false, 'no picture before the new video event');
                t.c.emit('state', { state: 'Resolving' });
                t.c.emit('video', { w: 1280, h: 720, path: '/dev/shm/mgu-video-cinedrive' }); await h.settle();
                assert.strictEqual(h.find('pl:video').props.active, parked, 'the picture follows the park gate');
                // back in the list: another press resumes by Core's saved progress, not from the old position
                h.host.back('test'); await h.settle();
                assert.strictEqual(h.top().id, 'sources');
                h.top().play(Array.from(h.top().model.byId.values())[0]);
                assert.strictEqual(t.prepares[2].startMs, undefined);
                await h.settle();
            } finally { await h.stop(); }
        });
    });
    it('in motion looking for sources is locked: the error stays, after the stop «Повторить» leads to them', async () => {
        const h = await startHarness({});
        try {
            const t = await playing(h, null, () => Promise.reject(Object.assign(new Error('expired'), { code: 'expired' })));
            oldFails(t.c); h.gate.set(false); await h.settle();
            h.press('pl:retry'); await h.settle();
            assert.deepStrictEqual([h.top(), t.p.model.error.code], [t.p, 'expired']);
            h.gate.set(true); await h.settle();
            h.press('pl:retry'); await h.settle();
            assert.strictEqual(h.top().id, 'sources');
        } finally { await h.stop(); }
    });
    it('the user left meanwhile: a late `expired` opens nothing', async () => {
        const h = await startHarness({});
        try {
            let rej = null;
            const t = await playing(h, null, () => new Promise((a, b) => { rej = b; }));
            t.p.reopen(null); await h.settle();
            h.host.back('test'); await h.settle();
            const top = h.top();
            rej(Object.assign(new Error('expired'), { code: 'expired' })); await h.settle();
            assert.strictEqual(h.top(), top);
            assert.notStrictEqual(top.id, 'sources');
        } finally { await h.stop(); }
    });
});

describe('session.open watchdog', () => {
    it('is longer than everything Core may do after `opening`', () => {
        const src = fs.readFileSync(path.join(__dirname, '../../../packages/core/core_playback.js'), 'utf8');
        const ms = name => { const x = new RegExp('^const ' + name + ' = (\\d+);', 'm').exec(src); assert.ok(x, name + ' in core_playback.js'); return Number(x[1]); };
        assert.ok(OPEN_WATCHDOG_MS >= ms('HANDOFF_MS') + 1000, 'HANDOFF_MS and a second for the reply');
        assert.ok(OPEN_WATCHDOG_MS >= 2 * ms('CTL_CALL_MS') + ms('CTL_CONNECT_MS') + 1000, 'open + reconnect + retry');
    });
});
