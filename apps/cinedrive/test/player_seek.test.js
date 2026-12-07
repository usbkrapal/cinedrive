// SPDX-License-Identifier: MIT
'use strict';
// Seeking (player_seek.js): absolute targets that add up, the progress line by touch and by knob, with the full-screen
// film too. FAKE player client that keeps its old clock while it seeks, as the native one; FAKE Core, clock and link.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness, assertInsideSafe } = require('./harness');
const { HIDE_MS } = require('../player_osd');
const { stepFor, END_MS, CANCEL_PX, IDLE_MS } = require('../player_seek');
const { STALL_MS } = require('../screen_player');
const kit = require('../screen_kit');
const SM = require('../settings_model');

const MOVIE = { tmdbType: 'movie', tmdbId: 900002 }, EPISODE = { tmdbType: 'tv', tmdbId: 950001, season: 1, episode: 1 };
const DUR = 7200000, S = 1000, MIN = 60000;
const XREADY = { caps: { touch: true, controller: true, frontGate: true, video: true }, appArea: { x: 108, y: 82, w: 1790, h: 638 } };

/** A playing film at 10:00. o: {mode3, item, dur, full, refuse} */
async function film(o, fn) {
    o = o || {};
    const dur = o.dur === undefined ? DUR : o.dur, h = await startHarness(o.full ? { linkOpts: { xready: XREADY } } : {});
    try {
        if (o.mode3) await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' });
        const c = new EventEmitter();
        c.cmds = []; c.seeks = []; c.clock = 600 * S; c.opened = [];
        ['video', 'stop', 'pause', 'play'].forEach(n => { c[n] = () => { c.cmds.push(n); return Promise.resolve({}); }; });
        c.open = a => { c.opened.push(a); return Promise.resolve({}); };
        // the state changes inside the command, the clock only when the seek is done (native cd_player_seek)
        c.seek = a => {
            if (c.refuse) return Promise.reject(Object.assign(new Error('FIXTURE'), { code: 'bad_state' }));
            c.seeks.push(a); c.target = a.ms !== undefined ? a.ms : c.clock + a.deltaMs; c.emit('state', { state: 'Seeking' });
            return Promise.resolve({});
        };
        h.app.player.ensure = () => Promise.resolve(c);
        h.app.open('player', { session: 'b'.repeat(32), startMs: 600 * S, title: 'FIXTURE', sourceId: 'FIXTURE', item: o.item || MOVIE });
        await h.settle();
        c.emit('video', { path: '/dev/shm/mgu-video-cinedrive' });
        c.emit('state', { state: 'Playing' });
        const t = {
            h: h, c: c, p: h.top(), m: h.top().model,
            time(ms) { if (ms !== undefined) c.clock = ms; c.emit('time', { posMs: c.clock, durationMs: dur, bufferedMs: 6000 }); h.clk.advance(1); },
            done() { c.clock = c.target; ['Buffering', 'Playing'].forEach(s => c.emit('state', { state: s })); t.time(); },
            flush: async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); },
            sent: () => c.seeks.map(a => { assert.deepStrictEqual(Object.keys(a), ['ms'], 'absolute'); return a.ms; }),
            shown: () => h.find('pl:osd').isShown(),
            text: k => h.find(k).props.text,
            focus: () => { const n = h.host.focus.current(); return n && n.key; },
            frame(k) { h.host.scene.layout(); return h.find(k).frame; },
            /** The point of the line for a place in the film (dy px below it). */
            at(ms, dy) { const f = t.frame('pl:prog'); return [f.x + 9 + (f.w - 18) * ms / DUR, f.y + 9 + (dy || 0)]; },
            touch(phase, p) { h.host.touch(phase, p[0], p[1]); h.clk.advance(1); },
            input(ev) { h.host.input(ev); h.clk.advance(1); },
            line() { h.host.focus.focus('pl:seek', 'rotate'); },
            enter() { t.line(); t.input({ press: 'short' }); assert.ok(t.mode(), 'seek mode'); },
            mode: () => !!h.find('pl:seekHint') && h.find('pl:seekHint').isShown() && h.find('pl:bubble').isShown(),
            bubble: () => h.find('pl:bubble').isShown(),
            hide() { h.clk.advance(HIDE_MS + 10); assert.ok(!t.shown(), 'hidden'); }
        };
        t.time();
        c.cmds.length = 0;
        await fn(t);
    } finally { await h.stop(); }
}
const near = (a, b, d) => assert.ok(Math.abs(a - b) <= d, a + ' / ' + b);

describe('seek buttons: absolute targets that add up', () => {
    it('eight quick +10 while the player still reports its old clock: +80 s, on the screen and sent', () => film({}, async t => {
        for (let i = 1; i <= 8; i++) {
            t.h.press('pl:fwd');
            t.time(600 * S + i * 100);                      // the old place
            await t.flush();
            t.time();
            assert.strictEqual(t.m.posMs, (600 + 10 * i) * S);
        }
        assert.deepStrictEqual(t.sent(), [610, 620, 630, 640, 650, 660, 670, 680].map(s => s * S));
        assert.strictEqual(t.text('pl:time'), '11:20');
        t.done();
        t.time(681 * S);
        assert.strictEqual(t.m.posMs, 681 * S, 'the player\'s clock again');
    }));
    it('mixed presses across a finished seek, also when an older target arrives late', () => film({}, async t => {
        t.h.press('pl:fwd2'); await t.flush(); t.done();
        t.h.press('pl:rew'); t.h.press('pl:fwd2'); await t.flush();
        t.c.emit('state', { state: 'Buffering' }); t.time(620 * S);      // the seek before the last one
        assert.strictEqual(t.m.posMs, 650 * S);
        t.h.press('pl:fwd');
        assert.deepStrictEqual(t.sent(), [630, 620, 650, 660].map(s => s * S));
    }));
    it('a slow seek keeps its target for as long as it takes; a player that lands elsewhere is believed after 3 s', () => film({}, async t => {
        t.h.press('pl:fwd2'); await t.flush();
        for (let i = 0; i < 80; i++) { t.time(); t.h.clk.advance(250); }
        assert.strictEqual(t.m.posMs, 630 * S);
        t.c.emit('state', { state: 'Playing' }); t.time(500 * S);
        assert.strictEqual(t.m.posMs, 630 * S);
        t.h.clk.advance(3500); t.time(503 * S);
        assert.strictEqual(t.m.posMs, 503 * S);
    }));
    it('a refused seek goes back to where the film is', () => film({}, async t => {
        t.c.refuse = true;
        t.h.press('pl:fwd2');
        assert.strictEqual(t.m.posMs, 630 * S);
        await t.flush();
        assert.strictEqual(t.m.posMs, 600 * S);
        assert.strictEqual(t.text('pl:time'), '10:00');
    }));
    it('clamped: 0 and ' + END_MS / 1000 + ' s before the end; in the last seconds forwards does nothing', () => film({}, async t => {
        t.time(5 * S); t.h.press('pl:rew'); await t.flush(); t.done();
        t.time(DUR - 12 * S); t.h.press('pl:fwd2'); await t.flush(); t.done();
        t.time(DUR - 2 * S); t.h.press('pl:fwd');
        assert.deepStrictEqual(t.sent(), [0, DUR - END_MS]);
    }));
    it('a seek while another audio track is prepared is where the new session starts', () => film({}, async t => {
        t.c.emit('info', { durationMs: DUR, audio: [{ index: 1, lang: 'rus', selected: true }, { index: 2, lang: 'eng' }], subs: [] });
        let ready;
        t.h.app.call = cmd => (cmd === 'playback.prepare' ? new Promise(r => { ready = r; }) : Promise.resolve({}));
        t.h.press('pl:audio'); t.h.press('pl:track1');
        t.h.press('pl:fwd2'); await t.flush(); t.done();
        ready({ status: 'ready', session: 'c'.repeat(32), startMs: 600 * S });
        await t.flush();
        assert.strictEqual(t.c.opened[1].startMs, 630 * S);
    }));
});

describe('progress line by touch', () => {
    it('the band is at least 76 px high around the line and leaves every button its whole box', () => film({ item: EPISODE, mode3: true }, t => {
        const f = t.frame('pl:seek'), p = t.frame('pl:prog'), s = t.h.host.scene;
        assert.ok(f.h >= 76, f.h + ' px');
        assert.strictEqual(f.y + f.h / 2, p.y + p.h / 2);
        assert.ok(f.x < p.x && f.x + f.w > p.x + p.w);
        t.h.host.focus.focusables().filter(n => n.key !== 'pl:seek').forEach(n => {
            const b = n.frame;
            [[1, 1], [b.w / 2, 0], [b.w / 2, b.h / 2], [b.w - 1, b.h - 1]].forEach(d => assert.strictEqual(s.hitTest(b.x + d[0], b.y + d[1]), n, n.key));
        });
        assert.strictEqual(s.hitTest(p.x + 500, f.y + 1).key, 'pl:seek');
        assert.strictEqual(s.hitTest(p.x + 500, f.y + f.h - 1).key, 'pl:seek');
    }));
    it('a tap goes there, once', () => film({}, async t => {
        t.touch(1, t.at(72 * MIN, 30)); t.touch(3, t.at(72 * MIN, 30));
        assert.strictEqual(t.sent().length, 1);
        near(t.sent()[0], 72 * MIN, 3 * S);
        assert.ok(t.shown() && !t.bubble());
        assert.deepStrictEqual(t.c.cmds, [], 'no button pressed');
    }));
    it('dragging: the bubble and a larger knob follow, the film plays on, lifting sends ONE seek', () => film({}, async t => {
        const small = t.frame('pl:prog:dot').w;
        t.touch(1, t.at(600 * S));
        [20, 60, 90, 72].forEach(min => {
            t.touch(2, t.at(min * MIN, 20));
            t.time(t.c.clock + 250);
            const d = t.frame('pl:prog:dot');
            near(d.x + d.w / 2, t.at(min * MIN)[0], 1);
            assert.ok(d.w > small);
        });
        assert.deepStrictEqual(t.sent(), []);
        assert.strictEqual(t.text('pl:time'), '10:01', 'the film\'s own time');
        const want = /^1:1[12]:\d\d$/, b = t.frame('pl:bubble');
        assert.ok(t.bubble() && want.test(t.text('pl:bubble:time')), t.text('pl:bubble:time'));
        near(b.x + b.w / 2, t.at(72 * MIN)[0], 1);
        assert.ok(b.y + b.h <= t.frame('pl:prog').y - 20);
        assertInsideSafe(t.h.lines(), t.h.host.view.safe);
        const shown = t.text('pl:bubble:time');
        t.touch(3, t.at(72 * MIN, 20));
        assert.strictEqual(t.sent().length, 1);
        assert.strictEqual(t.text('pl:time'), shown, 'the place the bubble named');
        assert.strictEqual(t.frame('pl:prog:dot').w, small);
        assert.deepStrictEqual(t.c.cmds, []);
    }));
    it('past both ends: 0 and a few seconds before the end; the bubble stays on the layer', () => film({}, async t => {
        const safe = t.h.host.view.safe;
        [[-1, 0], [1, DUR - END_MS]].forEach(x => {
            t.touch(1, t.at(60 * MIN));
            t.touch(2, [x[0] < 0 ? safe.x : safe.x + safe.w - 1, t.at(0)[1]]);
            const b = t.frame('pl:bubble');
            assert.ok(b.x >= safe.x + 16 && b.x + b.w <= safe.x + safe.w - 16);
            t.touch(3, [x[0] < 0 ? safe.x : safe.x + safe.w - 1, t.at(0)[1]]);
            assert.strictEqual(t.sent().pop(), x[1]);
        });
    }));
    [1, -1].forEach(dir => it('well away from the line (' + (dir > 0 ? 'below' : 'above') + ') gives up, for good, and presses nothing', () => film({}, t => {
        t.touch(1, t.at(60 * MIN));
        t.touch(2, t.at(60 * MIN, dir * (CANCEL_PX - 5))); assert.ok(t.bubble(), 'near enough');
        t.touch(2, t.at(60 * MIN, dir * (CANCEL_PX + 5))); assert.ok(!t.bubble());
        t.touch(2, t.at(60 * MIN)); assert.ok(!t.bubble());
        t.touch(3, t.at(60 * MIN, dir * (CANCEL_PX + 5)));
        assert.deepStrictEqual([t.sent(), t.c.cmds, t.m.posMs], [[], [], 600 * S]);
        assert.ok(t.shown());
        t.hide();
    })));
    [false, true].forEach(full => it('hidden panels take no hits; the first touch on the line only shows them' + (full ? ' (full-screen film)' : ''), () => film({ full: full }, t => {
        const p = t.at(72 * MIN);
        t.hide();
        assert.strictEqual(t.h.host.covering, full, 'covers the display');
        assert.strictEqual(t.h.host.scene.hitTest(p[0], p[1]), null);
        t.touch(1, p); t.touch(2, t.at(80 * MIN)); t.touch(3, t.at(80 * MIN));
        assert.ok(t.shown() && !t.bubble());
        assert.deepStrictEqual(t.sent(), []);
        assert.strictEqual(t.h.host.covering, false);
        t.touch(1, p); t.touch(3, p);
        assert.strictEqual(t.sent().length, 1);
    })));
    it('a long drag keeps the panels; after it they hide as usual; a rebuild under the finger changes nothing', () => film({}, async t => {
        t.touch(1, t.at(60 * MIN)); t.h.clk.advance(3 * HIDE_MS); t.h.host.refresh(t.p); t.h.clk.advance(1);
        assert.ok(t.shown() && t.bubble());
        t.touch(2, t.at(30 * MIN)); t.touch(3, t.at(30 * MIN));
        assert.strictEqual(t.sent().length, 1);
        await t.flush(); t.done();
        t.hide();
    }));
    const LOST = {
        'a dialog': t => { const build = t.p.build; t.p.build = ctx => build(ctx).add(kit.dialog(ctx, 'dlg', 'FIXTURE', '', [{ key: 'dlg:ok', label: 'OK', onPress: () => {} }])); t.h.host.refresh(t.p); },
        'an error': t => { t.c.emit('playerError', { code: 'network' }); t.c.emit('state', { state: 'Error' }); },
        'another screen': t => t.h.app.open('diag'),
        'the app off the screen': t => { t.h.host.setVisible(false); t.h.host.setVisible(true); },
        CLOSED: t => { t.h.link.emit('closed'); t.h.clk.advance(800); },
        'the camera': t => { t.h.link.emit('state', { onScreen: true }); t.h.link.emit('state', { onScreen: false }); }
    };
    Object.keys(LOST).forEach(name => it(name + ' under the finger: no seek', () => film({}, t => {
        const p = t.at(60 * MIN);
        if (name === 'the camera') t.h.link.emit('state', { onScreen: true });
        t.touch(1, p); LOST[name](t); t.h.clk.advance(1);
        t.touch(2, p); t.touch(3, p);
        assert.deepStrictEqual(t.sent(), []);
        assert.strictEqual(t.m.scrub, null);
    })));
    it('an unknown duration: no target, no focus stop, the buttons still work; known later: both', () => film({ dur: null }, t => {
        assert.strictEqual(t.h.find('pl:seek'), null);
        const f = t.frame('pl:line');
        t.touch(1, [f.x + 700, f.y + 18]); t.touch(3, [f.x + 700, f.y + 18]);
        assert.deepStrictEqual(t.sent(), []);
        t.h.press('pl:fwd');
        assert.deepStrictEqual(t.sent(), [610 * S]);
        t.c.emit('time', { posMs: 600 * S, durationMs: DUR, bufferedMs: 0 }); t.h.clk.advance(1);
        assert.ok(t.h.host.focus.focusables().some(n => n.key === 'pl:seek'));
    }));
    it('no line to touch in an error or a stall, as no seek buttons', () => film({}, t => {
        t.c.emit('state', { state: 'Buffering' }); t.h.clk.advance(STALL_MS + 2000);
        assert.ok(t.h.find('pl:retry').isShown());
        assert.ok(!t.h.find('pl:seek') && !t.h.find('pl:fwd'));
    }));
    it('the film ends under the finger: no next episode until it is lifted, then the chosen place', () => film({ item: EPISODE }, t => {
        t.touch(1, t.at(60 * MIN));
        t.c.emit('state', { state: 'Ended' }); t.h.clk.advance(5000);
        assert.strictEqual(t.h.top(), t.p);
        t.touch(3, t.at(60 * MIN)); t.h.clk.advance(5000);
        assert.strictEqual(t.h.top(), t.p);
        assert.strictEqual(t.sent().length, 1);
    }));
});

describe('progress line by knob', () => {
    it('it is a stop of the knob; focus alone does nothing; outside the mode turning moves the focus', () => film({}, t => {
        t.input({ rotate: -20 });
        assert.strictEqual(t.focus(), 'pl:seek');
        t.input({ rotate: 1 });
        assert.strictEqual(t.focus(), 'pl:back');
        t.input({ tilt: 'up' });
        assert.strictEqual(t.focus(), 'pl:seek');
        assert.ok(!t.mode());
        assert.deepStrictEqual([t.sent(), t.c.cmds], [[], []]);
    }));
    it('press, slow turns of 10 s, press: one seek; the mode is shown and gone after it', () => film({}, async t => {
        t.enter();
        assert.ok(!t.h.find('pl:toggle'), 'the buttons make room for the hint');
        [1, 1, 1, -1].forEach(n => { t.input({ rotate: n }); t.h.clk.advance(700); });
        assert.strictEqual(t.text('pl:bubble:time'), '10:20');
        t.time(603 * S);
        assert.deepStrictEqual([t.sent(), t.text('pl:time'), t.focus()], [[], '10:03', 'pl:seek']);
        assertInsideSafe(t.h.lines(), t.h.host.view.safe);
        t.input({ press: 'short' });
        assert.deepStrictEqual(t.sent(), [620 * S]);
        assert.ok(!t.mode() && !t.bubble() && t.h.find('pl:toggle').isShown());
        assert.deepStrictEqual(t.c.cmds, []);
        await t.flush(); t.done(); t.hide();
    }));
    it('faster when turned quickly or for long, up to 5 min a step; a pause or the other way starts at 10 s again', () => film({}, t => {
        const run = (n, gap) => { for (let i = 0; i < n; i++) { t.input({ rotate: 1 }); t.h.clk.advance(gap - 1); } return t.m.scrub.ms - 600 * S; };
        t.enter(); const slow = run(12, 600); assert.strictEqual(slow, 120 * S); t.input({ tilt: 'up' });
        t.enter(); const long = run(12, 300); t.input({ tilt: 'up' });
        t.enter(); const quick = run(12, 50);
        assert.ok(long > 2 * slow && quick > 2 * long, [slow, long, quick].join(' '));
        assert.ok(quick + 2 * 300 * S >= 30 * MIN, 'half an hour takes at most 14 quick steps: 12 went ' + quick / MIN + ' min');
        let at = t.m.scrub.ms; t.input({ rotate: 1 });
        assert.strictEqual(t.m.scrub.ms - at, 300 * S);
        at = t.m.scrub.ms; t.input({ rotate: -1 });
        assert.strictEqual(t.m.scrub.ms - at, -10 * S, 'the other way');
        t.h.clk.advance(600); at = t.m.scrub.ms; t.input({ rotate: -1 });
        assert.strictEqual(t.m.scrub.ms - at, -10 * S, 'after a pause');
        assert.deepStrictEqual([stepFor(99, DUR), stepFor(99, 100 * MIN), stepFor(99, 20 * MIN), stepFor(99, MIN), stepFor(0, DUR)], [300, 120, 30, 10, 10]);
    }));
    it('ends are clamped; a press without a turn seeks nowhere', () => film({}, t => {
        t.enter(); t.input({ press: 'short' });
        assert.deepStrictEqual(t.sent(), []);
        t.enter(); for (let i = 0; i < 20; i++) t.input({ rotate: 16 });
        assert.strictEqual(t.m.scrub.ms, DUR - END_MS);
        for (let i = 0; i < 20; i++) t.input({ rotate: -16 });
        t.input({ press: 'short' });
        assert.deepStrictEqual(t.sent(), [0]);
    }));
    const CANCEL = {
        'tilt left': t => t.input({ tilt: 'left' }), 'tilt up': t => t.input({ tilt: 'up' }), 'long press': t => t.input({ press: 'long' }),
        'HMI back': t => { t.h.k.clicks.BTN_BACK(); t.h.clk.advance(1); },
        '8 s without input': t => { t.h.clk.advance(IDLE_MS - 600); assert.ok(t.mode(), 'not yet'); t.h.clk.advance(200); },
        'a touch on the picture': t => { t.touch(1, [1003, 300]); t.touch(3, [1003, 300]); },
        'a touch where a button was': t => { t.touch(1, t.toggle); t.touch(3, t.toggle); }
    };
    Object.keys(CANCEL).forEach(name => it(name + ' cancels, and does nothing else', () => film({}, t => {
        const f = t.frame('pl:toggle');
        t.toggle = [f.x + 50, f.y + 50];
        t.enter(); t.input({ rotate: 3 }); t.h.clk.advance(500);
        CANCEL[name](t);
        assert.ok(!t.mode() && !t.bubble() && t.shown());
        assert.strictEqual(t.h.top(), t.p);
        assert.deepStrictEqual([t.sent(), t.c.cmds, t.focus()], [[], [], 'pl:seek']);
        t.hide();
    })));
    it('each turn starts the 8 s again', () => film({}, t => {
        t.enter();
        for (let i = 0; i < 3; i++) { t.h.clk.advance(IDLE_MS - 1000); t.input({ rotate: 1 }); }
        assert.ok(t.mode());
        assert.strictEqual(t.m.scrub.ms, 630 * S);
    }));
    it('a finger on the line takes over', () => film({}, t => {
        t.enter(); t.input({ rotate: 3 });
        t.touch(1, t.at(72 * MIN));
        assert.ok(!t.mode() && t.bubble());
        t.touch(3, t.at(72 * MIN));
        assert.strictEqual(t.sent().length, 1);
        near(t.sent()[0], 72 * MIN, 3 * S);
    }));
    it('an error ends the mode', () => film({}, t => {
        t.enter();
        t.c.emit('playerError', { code: 'network' }); t.c.emit('state', { state: 'Error' }); t.h.clk.advance(1);
        assert.strictEqual(t.m.scrub, null);
        t.h.clk.advance(2 * IDLE_MS);
        assert.deepStrictEqual(t.sent(), []);
    }));
});

describe('seeking in motion (ADR-0020): as the seek buttons, nothing more', () => {
    ['pause', 'audioOnly', 'videoForPassengers'].forEach(mode => it(mode + ': the line is there exactly where the buttons are, parked and moving', () => film({ mode3: mode === 'videoForPassengers' }, t => {
        if (mode === 'audioOnly') t.h.app.drive.update({ 'playback.drivingMode': mode });
        [true, false].forEach(parked => {
            t.h.gate.set(parked); t.h.clk.advance(1);
            const keys = t.h.host.focus.focusables().map(n => n.key);
            assert.ok(keys.indexOf('pl:seek') >= 0 && keys.indexOf('pl:fwd') >= 0);
        });
        t.c.cmds.length = 0;
        t.touch(1, t.at(72 * MIN)); t.touch(3, t.at(72 * MIN));
        assert.strictEqual(t.sent().length, 1);
        assert.strictEqual(t.h.app.drive.decision().video, mode === 'videoForPassengers');
        if (mode === 'pause') { t.c.cmds.length = 0; ['Buffering', 'Playing'].forEach(s => t.c.emit('state', { state: s })); assert.ok(t.c.cmds.indexOf('pause') >= 0, 'still paused by the car'); }
    })));
    it('mode 3: one tilt up from the buttons still reaches the off switch; a touch on it works in the seek mode', () => film({ mode3: true }, async t => {
        t.h.gate.set(false); t.h.clk.advance(1);
        t.h.host.focus.focus('pl:toggle', 'rotate');
        t.input({ tilt: 'up' });
        assert.strictEqual(t.focus(), 'pl:vimOff');
        t.enter();
        const f = t.frame('pl:vimOff'), p = [f.x + 50, f.y + 44];
        t.touch(1, p); t.touch(3, p);
        assert.strictEqual(t.h.app.drive.decision().video, false);
        assert.ok(!t.mode());
        assert.deepStrictEqual(t.sent(), []);
        await t.h.settle();
    }));
});
