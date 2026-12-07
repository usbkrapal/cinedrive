// SPDX-License-Identifier: MIT
'use strict';
// The player's panels (player_osd.js): when they hide, what brings them back, what stays in mode 3 while moving,
// contrast of the dark edges, icons. FAKE Core, FAKE player client, FAKE clock and renderer link; desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const ui = require('../../../packages/ui');
const { startHarness, assertInsideSafe, checkSnapshot } = require('./harness');
const osdLook = require('../player_osd');
const { createOsd, EDGE, HIDE_MS, SHADE, shade } = osdLook;
const { Icon, NAMES } = require('../player_icons');
const { STALL_MS } = require('../screen_player');
const kit = require('../screen_kit');
const strings = require('../cd_strings');
const SM = require('../settings_model');

const MOVIE = { tmdbType: 'movie', tmdbId: 900002 }, EPISODE = { tmdbType: 'tv', tmdbId: 950001, season: 1, episode: 1 };
const MID = [1003, 400];                                  // the middle of the picture
const DUR = 6000000;

/** A playing film with a picture; opts: {mode3, lang, item, title, video: false} */
async function playing(opts, fn) {
    const o = opts || {}, h = await startHarness({});
    try {
        if (o.mode3) await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' });
        if (o.lang) { await SM.save(h.app, { 'ui.language': o.lang }); await h.settle(); }
        const c = new EventEmitter();
        c.cmds = [];
        ['video', 'stop', 'pause', 'play', 'seek', 'open'].forEach(n => { c[n] = () => { c.cmds.push(n); return Promise.resolve({}); }; });
        h.app.player.ensure = () => Promise.resolve(c);
        h.app.open('player', { session: 'b'.repeat(32), startMs: 0, title: o.title || 'FIXTURE', sourceId: 'FIXTURE', item: o.item || MOVIE });
        await h.settle();
        if (o.video !== false) c.emit('video', { path: '/dev/shm/mgu-video-cinedrive' });
        c.emit('state', { state: 'Playing' });
        c.emit('time', { posMs: 1000, durationMs: DUR, bufferedMs: 6000 });
        h.clk.advance(1);
        c.cmds.length = 0;
        const t = {
            h: h, c: c, p: h.top(),
            hidden: () => !h.find('pl:osd').isShown() && !h.find('pl:top').isShown(),
            shown: () => h.find('pl:osd').isShown() && h.find('pl:top').isShown(),
            focus: () => { const n = h.host.focus.current(); return n && n.key; },
            acted: () => c.cmds.filter(x => x !== 'video'),
            tap(x, y) { h.host.touch(1, x, y); h.clk.advance(20); h.host.touch(3, x, y); h.clk.advance(1); },
            tapKey(k) { h.host.scene.layout(); const f = h.find(k).frame; t.tap(f.x + f.w / 2, f.y + f.h / 2); },
            input(ev) { h.host.input(ev); h.clk.advance(1); },
            idle(ms) { h.clk.advance(ms || HIDE_MS + 10); },
            hide() { t.idle(); assert.ok(t.hidden(), 'hidden after ' + HIDE_MS + ' ms'); }
        };
        await fn(t);
    } finally { await h.stop(); }
}

describe('player panels: auto-hide', () => {
    it('both panels, the ring and every target go about 4 s after the last input; the picture stays', () => playing({}, t => {
        t.idle(HIDE_MS - 500);
        assert.ok(t.shown());
        t.input({ rotate: 1 });
        t.idle(HIDE_MS - 500);
        assert.ok(t.shown(), 'an input starts the time again');
        t.idle(600);
        assert.ok(t.hidden());
        assert.strictEqual(t.h.host.focus.focusables().length, 0);
        assert.strictEqual(t.focus(), null);
        const lines = t.h.lines();
        assert.deepStrictEqual(lines.filter(l => /^(GLYPHS|CARD|RRECT|RSTROKE|LINE|ARC|QUAD)/.test(l)), [], 'only the picture is drawn');
        assert.strictEqual(lines.filter(l => /^VIDEO /.test(l)).length, 1);
        ['pl:toggle', 'pl:back', 'pl:fwd'].forEach(k => { const f = t.h.find(k).frame; assert.strictEqual(t.h.host.scene.hitTest(f.x + f.w / 2, f.y + f.h / 2), null, k); });
    }));
    [['knob turn', { rotate: 1 }], ['tilt', { tilt: 'left' }], ['tilt up', { tilt: 'up' }], ['press', { press: 'short' }]].forEach(x => {
        it(x[0] + ' on hidden panels only shows them, with focus on play/pause; the next press acts', () => playing({}, t => {
            t.hide();
            t.input(x[1]);
            assert.ok(t.shown());
            assert.strictEqual(t.h.top(), t.p, 'still in the player');
            assert.deepStrictEqual(t.acted(), []);
            assert.strictEqual(t.focus(), 'pl:toggle');
            t.input({ press: 'short' });
            assert.deepStrictEqual(t.acted(), ['pause']);
        }));
    });
    it('a touch where a hidden button is only shows the panels; the next one acts', () => ['pl:toggle', 'pl:fwd2', 'pl:back'].reduce((p, key) => p.then(() => playing({}, t => {
        t.hide();
        t.tapKey(key);
        assert.ok(t.shown(), key);
        assert.strictEqual(t.h.top(), t.p);
        assert.deepStrictEqual(t.acted(), []);
        t.tapKey(key);
        assert.ok(key === 'pl:back' ? t.h.top() !== t.p : t.acted().length === 1, key + ' acts');
    })), Promise.resolve()));
    it('tap on the empty picture: shows, the second one hides; a near miss in the control row or a drag does not hide', () => playing({}, t => {
        t.hide();
        t.tap(MID[0], MID[1]); assert.ok(t.shown());
        t.tap(MID[0], MID[1]); assert.ok(t.hidden());
        t.tap(MID[0], MID[1]); assert.ok(t.shown());
        const f = t.h.find('pl:toggle').frame;
        t.tap(f.x - 10, f.y + 48); assert.ok(t.shown(), 'between two buttons');
        t.h.host.touch(1, MID[0], MID[1]); t.h.host.touch(2, MID[0] + 80, MID[1]); t.h.host.touch(3, MID[0] + 80, MID[1]);
        assert.ok(t.shown(), 'a drag');
        assert.deepStrictEqual(t.acted(), []);
    }));
    it('a finger held down keeps the panels', () => playing({}, t => {
        const f = t.h.find('pl:fwd').frame;
        t.h.host.touch(1, f.x + 40, f.y + 40);
        t.idle(3 * HIDE_MS);
        assert.ok(t.shown());
        t.h.host.touch(3, f.x + 40, f.y + 40);
        assert.deepStrictEqual(t.acted(), ['seek']);
    }));
    it('a knob held down keeps the panels too, and its press acts', () => playing({}, t => {
        const knob = pb => t.h.host.controller({ frontRotaryEncoderOperation: 5, frontRotaryEncoderPushButton: pb, frontRotaryEncoderDeflection: 0 });
        knob(0);
        t.idle(HIDE_MS - 100);
        knob(1); t.h.clk.advance(300);
        assert.ok(t.shown());
        knob(0);
        assert.deepStrictEqual(t.acted(), ['pause']);
    }));
    it('the app off the screen: no time runs; back on it the panels show for 4 s', () => playing({}, t => {
        const back = () => { t.h.host.setVisible(true); t.h.clk.advance(1); assert.ok(t.shown()); t.idle(HIDE_MS - 500); assert.ok(t.shown()); t.idle(600); assert.ok(t.hidden()); };
        t.idle(HIDE_MS - 500);
        t.h.host.setVisible(false); t.idle(5 * HIDE_MS);
        assert.ok(t.shown());
        back();
        t.h.host.setVisible(false); t.idle(5 * HIDE_MS);         // left with the panels hidden
        back();
        t.h.host._closed(); t.h.clk.advance(1000);               // the HMI was touched: hidden by the renderer, up again after 700 ms
        assert.ok(t.shown());
    }));
    it('another screen over the player: back from it the panels show for 4 s', () => playing({}, t => {
        [false, true].forEach(hide => {
            if (hide) t.hide();
            t.h.app.open('diag'); t.idle(3 * HIDE_MS);
            t.h.host.back('test'); t.h.clk.advance(1);
            assert.strictEqual(t.h.top(), t.p);
            assert.ok(t.shown());
            t.hide();
            t.input({ rotate: 1 });
        });
    }));
    ['long press', 'HMI back'].forEach(how => it(how + ' leaves at once, also with the panels hidden', () => playing({}, t => {
        t.hide();
        if (how === 'HMI back') t.h.k.clicks.BTN_BACK(); else t.input({ press: 'long' });
        t.h.clk.advance(200);
        assert.notStrictEqual(t.h.top(), t.p);
    })));
    it('time updates do not touch hidden panels; shown again they are up to date', () => playing({}, t => {
        t.hide();
        const s = t.h.host.scene, before = [s.stats.layouts, s.stats.recorded, t.h.host.stats.frames], text = t.h.find('pl:time').props.text;
        for (let i = 1; i <= 40; i++) { t.c.emit('time', { posMs: 5000 + i * 250, durationMs: DUR, bufferedMs: 6000 }); t.h.clk.advance(250); }
        assert.deepStrictEqual([s.stats.layouts, s.stats.recorded, t.h.host.stats.frames], before, 'no layout, no recording, no new frame (keep-alives only)');
        assert.strictEqual(t.h.find('pl:time').props.text, text);
        t.input({ rotate: 1 });
        assert.strictEqual(t.h.find('pl:time').props.text, '0:15');
        assert.strictEqual(t.h.find('pl:left').props.text, '1:40:00');
    }));
});

describe('player panels: never hidden while there is something to tell', () => {
    const CASES = {
        paused: t => t.c.emit('state', { state: 'Paused' }),
        buffering: t => t.c.emit('state', { state: 'Buffering' }),
        seeking: t => t.c.emit('state', { state: 'Seeking' }),
        reconnecting: t => t.c.emit('state', { state: 'Reconnecting' }),
        error: t => { t.c.emit('playerError', { code: 'network' }); t.c.emit('state', { state: 'Error' }); },
        'player gone': t => t.c.emit('close'),
        end: t => t.c.emit('state', { state: 'Ended' }),
        'audio only while moving': t => { t.h.app.drive.update({ 'playback.drivingMode': 'audioOnly' }); t.h.gate.set(false); },
        'paused by the car': t => t.h.gate.set(false)
    };
    Object.keys(CASES).forEach(name => {
        it(name + ': hidden panels come back and stay', () => playing({}, t => {
            t.hide();
            CASES[name](t);
            t.h.clk.advance(1);
            assert.ok(t.shown(), 'back');
            t.idle(3 * HIDE_MS);
            assert.ok(t.shown(), 'stay');
            t.tap(MID[0], 330);
            assert.ok(t.shown(), 'a tap on the picture does not hide them');
        }));
    });
    it('link lost while the film plays from its buffer (progress event): hidden panels stay hidden, shown ones hide', () => playing({}, t => {
        t.hide();
        for (let i = 0; i < 120; i++) { t.c.emit('progress', { stage: 'reconnecting', attempt: 2, waitedMs: i * 500 }); t.h.clk.advance(500); assert.ok(t.hidden(), i * 500 + ' ms'); }
        t.tap(MID[0], 330);
        assert.ok(t.shown() && t.h.find('pl:seek') && !t.h.find('pl:retry') && !t.h.find('pl:statusBox').isShown(), 'the usual controls');
        t.c.emit('progress', { stage: 'reconnecting', attempt: 6, waitedMs: 61000 });
        t.hide();
    }));
    it('stall notice and «Повторить» running', () => playing({}, async t => {
        t.c.emit('state', { state: 'Buffering' });
        t.idle(STALL_MS + 2000);
        assert.ok(t.shown() && t.h.find('pl:retry').isShown());
        t.h.app.call = () => new Promise(() => {});
        t.h.press('pl:retry');
        t.idle(3 * HIDE_MS);
        assert.ok(t.shown());
    }));
    it('playing without a picture yet', () => playing({ video: false }, t => { t.idle(3 * HIDE_MS); assert.ok(t.shown()); }));
    it('an open dialog, which also keeps its own input', () => playing({}, t => {
        let pressed = 0;
        const build = t.p.build;
        t.p.build = ctx => build(ctx).add(kit.dialog(ctx, 'dlg', 'FIXTURE', '', [{ key: 'dlg:ok', label: 'OK', onPress: () => { pressed++; } }]));
        t.h.host.refresh(t.p); t.h.clk.advance(1);
        t.idle(3 * HIDE_MS);
        assert.ok(t.shown());
        t.input({ press: 'short' });
        assert.strictEqual(pressed, 1);
    }));
    it('a dialog that opens over hidden panels brings them back', () => playing({}, t => {
        t.hide();
        const build = t.p.build;
        t.p.build = ctx => build(ctx).add(kit.dialog(ctx, 'dlg', 'FIXTURE', '', [{ key: 'dlg:ok', label: 'OK', onPress: () => {} }]));
        t.h.host.refresh(t.p); t.h.clk.advance(1);
        assert.ok(t.shown());
        assert.strictEqual(t.focus(), 'dlg:ok');
        t.idle(3 * HIDE_MS);
        assert.ok(t.shown());
        t.p.build = build; t.h.host.refresh(t.p);
        t.hide();
    }));
    it('a new notice during playback shows the panels for 4 s, the same one only once', () => playing({}, t => {
        let note = '';
        const osd = createOsd({ app: t.h.app, screen: t.p, canHide: () => true, notice: () => note });
        t.p.osd.stop();
        osd.sync(); t.idle();
        assert.strictEqual(osd.sync(), true);
        note = 'FIXTURE no sound';
        assert.strictEqual(osd.sync(), false);
        t.idle(HIDE_MS - 500); assert.strictEqual(osd.sync(), false);
        t.idle(600); assert.strictEqual(osd.sync(), true, 'a lasting notice does not hold them');
        note = ''; assert.strictEqual(osd.sync(), true);
        note = 'FIXTURE no sound'; assert.strictEqual(osd.sync(), false);
        osd.stop();
    }));
    it('after a wait the 4 s start at playback, not at the last input', () => playing({}, t => {
        t.c.emit('state', { state: 'Buffering' }); t.idle(3 * HIDE_MS);
        t.c.emit('state', { state: 'Playing' }); t.idle(HIDE_MS - 500);
        assert.ok(t.shown());
        t.idle(600);
        assert.ok(t.hidden());
    }));
});

describe('player panels: mode 3 (ADR-0020)', () => {
    it('moving: the off button stays when the panels hide, alone; one touch switches the picture off', () => playing({ mode3: true }, async t => {
        t.h.gate.set(false); t.hide();
        const b = t.h.find('pl:vimOff');
        assert.ok(b.isShown());
        assert.strictEqual(t.h.find('pl:vimOff:label').props.text, 'Выключить видео');
        assert.ok(b.frame.h >= 88 && b.frame.w >= 88, JSON.stringify(b.frame));
        assert.strictEqual(t.focus(), null, 'no focus, no ring on it while hidden');
        const lines = t.h.lines();
        assert.strictEqual(lines.filter(l => /^GLYPHS/.test(l)).length, 1, 'its label is the only text');
        assertInsideSafe(lines, t.h.host.view.safe);
        t.tapKey('pl:vimOff');
        assert.strictEqual(t.h.app.drive.decision().video, false);
        assert.ok(!t.h.lines().some(l => /^VIDEO /.test(l)), 'op 19 gone');
        assert.ok(t.acted().indexOf('pause') >= 0);
        assert.ok(t.shown());
        await t.h.settle();
    }));
    it('the touch counts also when the screen is rebuilt under the finger', () => playing({ mode3: true }, async t => {
        t.h.gate.set(false); t.hide();
        const f = t.h.find('pl:vimOff').frame;
        t.h.host.touch(1, f.x + 50, f.y + 44); t.h.host.refresh(t.p); t.h.host.touch(3, f.x + 50, f.y + 44);
        assert.strictEqual(t.h.app.drive.decision().video, false);
        await t.h.settle();
    }));
    // a finger on the off button while the car starts or stops, with the panels shown or hidden
    [[true, false, 'shown'], [false, true, 'shown'], [false, true, 'hidden']].forEach(x => it((x[0] ? 'parked -> moving' : 'moving -> parked') + ' under the finger, panels ' + x[2] + ': the tap still switches off', () => playing({ mode3: true }, async t => {
        t.h.gate.set(x[0]); t.h.clk.advance(1);
        if (x[2] === 'hidden') t.hide();
        const f = t.h.find('pl:vimOff').frame;
        t.h.host.touch(1, f.x + 4, f.y + 44);                     // the long label's left end
        t.h.gate.set(x[1]); t.h.clk.advance(1);
        assert.ok(t.h.find('pl:vimOff').isShown(), 'stays under the finger');
        t.h.host.touch(3, f.x + 4, f.y + 44);
        await t.h.settle();
        assert.strictEqual(t.h.app.settings['playback.drivingMode'], 'pause');
    })));
    it('moving, panels hidden: a finger that slips inside the off button switches off; one that leaves it shows the panels', () => playing({ mode3: true }, async t => {
        t.h.gate.set(false); t.hide();
        const f = t.h.find('pl:vimOff').frame, y = f.y + 44;
        t.h.host.touch(1, f.x + 50, y); t.h.host.touch(2, f.x + 50, f.y + f.h + 60); t.h.host.touch(3, f.x + 50, f.y + f.h + 60); t.h.clk.advance(1);
        assert.strictEqual(t.h.app.drive.decision().video, true);
        assert.ok(t.shown());
        t.hide();
        t.h.host.touch(1, f.x + 50, y); t.h.host.touch(2, f.x + 80, y + 14); t.h.host.touch(3, f.x + 80, y + 14);
        assert.strictEqual(t.h.app.drive.decision().video, false);
        await t.h.settle();
    }));
    it('a dialog over the off button keeps a held finger from pressing it', () => playing({ mode3: true }, t => {
        const f = t.h.find('pl:vimOff').frame, build = t.p.build;
        t.h.host.touch(1, f.x + 50, f.y + 44);
        t.p.build = ctx => build(ctx).add(kit.dialog(ctx, 'dlg', 'FIXTURE', '', [{ key: 'dlg:ok', label: 'OK', onPress: () => {} }]));
        t.h.host.refresh(t.p);
        t.h.host.touch(3, f.x + 50, f.y + 44);
        assert.strictEqual(t.h.app.settings['playback.drivingMode'], 'videoForPassengers');
    }));
    it('knob: tilt up goes to it, the next press switches off; a press on hidden panels does not', () => playing({ mode3: true }, async t => {
        t.h.gate.set(false); t.hide();
        t.input({ press: 'short' });
        assert.strictEqual(t.h.app.drive.decision().video, true);
        t.hide();
        t.input({ tilt: 'up' });
        assert.strictEqual(t.focus(), 'pl:vimOff');
        assert.strictEqual(t.h.app.drive.decision().video, true);
        t.input({ press: 'short' });
        assert.strictEqual(t.h.app.drive.decision().video, false);
        await t.h.settle();
    }));
    it('parked it hides with the panels, and comes back by itself when the car starts', () => playing({ mode3: true }, t => {
        t.hide();
        assert.ok(!t.h.find('pl:vimOff').isShown());
        t.h.gate.set(false); t.h.clk.advance(1);
        assert.ok(t.h.find('pl:vimOff').isShown());
        assert.ok(t.hidden(), 'the rest stays hidden');
        t.h.gate.set(true); t.h.clk.advance(1);
        assert.ok(!t.h.find('pl:vimOff').isShown());
    }));
    it('the panels offer nothing new in motion', () => playing({ mode3: true, item: EPISODE }, t => {
        const keys = () => t.h.host.focus.focusables().map(n => n.key).sort();
        const parked = keys();
        t.h.gate.set(false); t.h.clk.advance(1);
        assert.deepStrictEqual(keys(), parked);
    }));
});

describe('player: play/pause after the end and after a re-open', () => {
    const icon = t => t.h.find('pl:toggle:icon').props.name;
    // the native player keeps its wish to play on a seek from Ended
    const seekFromEnd = t => { t.c.emit('state', { state: 'Ended' }); t.h.press('pl:rew'); ['Seeking', 'Buffering', 'Playing'].forEach(s => t.c.emit('state', { state: s })); t.h.clk.advance(1); t.c.cmds.length = 0; };
    it('Ended, seek back, Playing: no end message, the panels hide, the button pauses', () => playing({}, t => {
        seekFromEnd(t);
        assert.ok(!t.h.find('pl:statusBox').isShown());
        assert.strictEqual(icon(t), 'pause');
        t.hide();
        t.input({ press: 'short' }); t.input({ press: 'short' });
        assert.deepStrictEqual(t.acted(), ['pause']);
    }));
    it('... the car starting to move in «Пауза» pauses it', () => playing({}, t => {
        seekFromEnd(t);
        t.h.gate.set(false); t.h.clk.advance(1);
        assert.deepStrictEqual(t.acted(), ['pause']);
    }));
    it('... and the next episode does not start by itself; at the end without a seek it does', () => playing({ item: EPISODE }, t => {
        seekFromEnd(t);
        t.idle(1600);
        assert.strictEqual(t.h.top(), t.p);
        t.c.emit('state', { state: 'Ended' });
        t.idle(1600);
        assert.notStrictEqual(t.h.top(), t.p);
    }));
    it('another audio track: the old session going Idle does not turn the button; a press while buffering pauses', () => playing({}, async t => {
        t.c.emit('info', { durationMs: DUR, audio: [{ index: 1, lang: 'rus', selected: true }, { index: 2, lang: 'eng' }], subs: [] });
        t.h.app.call = cmd => Promise.resolve(cmd === 'playback.prepare' ? { status: 'ready', session: 'c'.repeat(32), startMs: 1000 } : {});
        let reply;
        t.c.open = a => { t.c.cmds.push('open'); assert.strictEqual(a.autoplay, true); return new Promise(r => { reply = r; }); };
        t.h.press('pl:audio'); t.h.press('pl:track1');
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        assert.ok(reply, 'open sent');
        ['Idle', 'Resolving', 'Connecting', 'Buffering'].forEach(s => { t.c.emit('state', { state: s }); assert.strictEqual(icon(t), 'pause', s); });
        reply({}); await t.h.settle();
        t.c.cmds.length = 0;
        t.h.press('pl:toggle');
        assert.deepStrictEqual(t.acted(), ['pause']);
        assert.strictEqual(icon(t), 'play');
    }));
});

describe('player panels: look', () => {
    ['ru', 'en'].forEach(lang => it(lang + ': a toast never covers the error card or the progress line', () => playing({ lang: lang }, t => {
        ['network', 'source_refused'].forEach(code => {
            t.c.emit('playerError', { code: code }); t.c.emit('state', { state: 'Error' });
            t.h.app.toast('FIXTURE toast'); t.h.clk.advance(1);
            t.h.host.scene.layout();
            const a = t.h.find('toast').frame, card = t.h.find('pl:statusBox').frame, line = t.h.find('pl:line').frame;
            assert.ok(t.h.find('toast').isShown() && t.h.find('pl:statusBox').isShown());
            assert.ok(a.y >= card.y + card.h + 8 && a.y + a.h + 8 <= line.y, code + ' ' + JSON.stringify([card, a, line]));
        });
    })));
    it('what the eye sees lines up at both sides: icons, times, the off switch (parked and moving)', () => playing({ mode3: true, item: EPISODE }, t => {
        t.c.emit('info', { durationMs: DUR, audio: [{ index: 1, lang: 'rus', selected: true }, { index: 2, lang: 'eng' }], subs: [] });
        t.h.clk.advance(1); t.h.host.scene.layout();
        const safe = t.h.host.view.safe, L = safe.x + EDGE, R = safe.x + safe.w - EDGE, f = k => t.h.find(k).frame, right = k => f(k).x + f(k).w;
        // an icon's ink is 4 px inside its 48 px box, the off switch's text 24 px inside its pill
        assert.strictEqual(f('pl:back:icon').x + 4, L);
        assert.strictEqual(f('pl:time').x, L);
        assert.strictEqual(f('pl:title').x, L);
        ['pl:left', 'pl:audio:label', 'pl:vimOff:label'].forEach(k => assert.strictEqual(right(k), R, k));
        t.h.gate.set(false); t.h.clk.advance(1); t.h.host.scene.layout();
        assert.strictEqual(right('pl:vimOff:pill'), R);
        [[], [{ index: 1, lang: 'rus', selected: true }]].forEach(audio => {
            t.c.emit('info', { durationMs: DUR, audio: audio, subs: [] }); t.h.clk.advance(1); t.h.host.scene.layout();
            assert.strictEqual(right('pl:audio:label'), R, 'the audio button is also there with ' + audio.length + ' track(s)');
        });
        t.p.model.info = null; t.h.host.refresh(t.p); t.h.host.scene.layout();
        assert.strictEqual(right('pl:next:icon') - 4, R, 'nothing known about the file yet: next episode is the last one');
    }));
    it('a long title is cut, the episode is not; a long track name is cut, its number is not', () => playing({ mode3: true, item: EPISODE, title: 'FIXTURE very long title '.repeat(8) }, t => {
        t.h.gate.set(false);
        t.c.emit('info', { durationMs: DUR, audio: [{ index: 1, lang: 'english (us) dts', selected: true }, { index: 2, lang: 'eng' }], subs: [{ index: 3, lang: 'rus' }] });
        t.h.clk.advance(1); t.h.host.scene.layout();
        const f = k => t.h.find(k).frame;
        assert.ok(/…$/.test(t.h.find('pl:title').props.text));
        assert.strictEqual(t.h.find('pl:episode').props.text, 'S1E1');
        assert.ok(f('pl:episode').x >= f('pl:title').x + f('pl:title').w + 16 && f('pl:episode').x + f('pl:episode').w + 16 <= f('pl:vimOff:pill').x);
        assert.ok(/… 1\/2$/.test(t.h.find('pl:audio:label').props.text), t.h.find('pl:audio:label').props.text);
        assert.ok(f('pl:ctl:right').x + 1 >= f('pl:fwd2').x + f('pl:fwd2').w && f('pl:subs').x >= f('pl:ctl:right').x, 'the right group keeps its room');
    }));
    it('used by touch the focus is not drawn but stays; the knob shows it again', () => playing({}, t => {
        const ring = () => t.h.lines().filter(l => /^RSTROKE .* lw4 #65b2ffff$/.test(l)).length;
        assert.strictEqual(ring(), 1);
        t.tapKey('pl:fwd');
        assert.deepStrictEqual([ring(), t.focus()], [0, 'pl:fwd']);
        assert.ok(t.h.lines().some(l => /^RRECT \S+ \S+ 104 104 r52 #f5f7faff$/.test(l)), 'white main button');
        t.input({ rotate: 1 });
        assert.deepStrictEqual([ring(), t.focus()], [1, 'pl:fwd2']);
    }));
    it('parked the off switch is quiet (no fill, no outline), moving a pill', () => playing({ mode3: true }, t => {
        const p = () => t.h.find('pl:vimOff:pill');
        assert.ok(!p().props.background && !p().props.border);
        assert.strictEqual(t.h.find('pl:vimOff:label').props.text, 'Не показывать в пути');
        t.h.gate.set(false); t.h.clk.advance(1);
        assert.ok(p().props.background && p().props.border);
    }));
    it('the playhead sits at the end of the played part, inside the line, and moves in place', () => playing({}, t => {
        const dot = t.h.find('pl:prog:dot');
        [0, DUR / 2, DUR].forEach(ms => {
            t.c.emit('time', { posMs: ms, durationMs: DUR, bufferedMs: 0 }); t.h.host.scene.layout();
            const bar = t.h.find('pl:prog').frame, fill = t.h.find('pl:prog:fill').frame, d = dot.frame;
            assert.strictEqual(t.h.find('pl:prog:dot'), dot, 'no rebuild');
            assert.strictEqual(d.x + d.w / 2, fill.x + fill.w);
            assert.strictEqual(d.x, bar.x + Math.round((bar.w - d.w) * ms / DUR));
            assert.strictEqual(d.y + d.h / 2, fill.y + fill.h / 2);
        });
    }));
    ['ru', 'en'].forEach(lang => it(lang + ': targets at least 76 px, none overlap, all inside the layer, the knob reaches each', () => playing({ lang: lang, mode3: true, item: EPISODE }, t => {
        t.c.emit('info', { durationMs: DUR, audio: [{ index: 1, lang: 'rus', codec: 'aac', selected: true }, { index: 2, lang: 'rus', codec: 'aac' }], subs: [{ index: 3, lang: 'rus' }] });
        t.h.clk.advance(1);
        const lines = t.h.lines();
        assertInsideSafe(lines, t.h.host.view.safe);
        if (lang === 'ru') checkSnapshot('player_osd.ops.txt', lines);
        const all = t.h.host.focus.focusables();
        assert.deepStrictEqual(all.map(n => n.key), ['pl:vimOff', 'pl:seek', 'pl:back', 'pl:rew2', 'pl:rew', 'pl:toggle', 'pl:fwd', 'pl:fwd2', 'pl:subs', 'pl:next', 'pl:audio']);
        all.forEach((n, i) => {
            const f = n.frame;
            assert.ok(f.w >= 76 && f.h >= 76, n.key + ' ' + f.w + 'x' + f.h);
            all.slice(i + 1).forEach(m => { const g = m.frame; assert.ok(f.x + f.w <= g.x || g.x + g.w <= f.x || f.y + f.h <= g.y || g.y + g.h <= f.y, n.key + ' / ' + m.key); });
        });
        assert.strictEqual(t.h.find('pl:audio:label').props.text, 'RUS 1/2');
        const mid = t.h.find('pl:toggle').frame, safe = t.h.host.view.safe;
        assert.ok(Math.abs(mid.x + mid.w / 2 - (safe.x + safe.w / 2)) <= 1, 'play/pause in the middle');
        t.input({ rotate: -9 }); assert.strictEqual(t.focus(), 'pl:vimOff');
        all.slice(1).forEach(n => { t.input({ rotate: 1 }); assert.strictEqual(t.focus(), n.key); });
    })));
    // The film is hardly dimmed, so contrast is counted against the dark edge each thing brings along, over a white
    // picture and WITHOUT the shade's help: text and icons 4.5:1, the played part and the focus ring 3:1.
    const lin = v => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    const hex = c => [1, 3, 5].map(i => parseInt(c.substr(i, 2), 16) / 255);
    const lum = c => hex(c).reduce((sum, v, i) => sum + lin(v) * [0.2126, 0.7152, 0.0722][i], 0);
    const alphaOf = c => parseInt(c.slice(7), 16) / 255;
    /** Contrast of colour c beside white darkened by black at alpha a. */
    const onEdge = (c, a) => { const x = lum(c) + 0.05, y = lin(1 - a) + 0.05; return Math.max(x, y) / Math.min(x, y); };
    const C = ui.theme.colors;
    it('icons, the main button, the line and the focus ring: their dark edge is dark enough over a white picture', () => {
        const all = steps => 1 - steps.reduce((left, s) => left * (1 - alphaOf(s[1])), 1);       // right beside the shape every step lies
        assert.ok(onEdge(C.text, all(osdLook.EDGES)) >= 4.5);
        assert.ok(onEdge(C.accentHi, all(osdLook.LINE_EDGE)) >= 3);
        assert.ok(onEdge(C.accentHi, all(osdLook.PLATE)) >= 3);
        assert.ok(onEdge(C.text, alphaOf(osdLook.BOX)) >= 4.5);
        assert.ok(osdLook.PLATE.every(s => s[0] > 8), 'the plate reaches past the ring');
    });
    it('text: the pixels beside its letters are dark enough over a white picture (drawn here from the real atlases)', () => {
        const text = new ui.TextEngine(ui.defaultFaces()), W = 420, H = 80;
        [['section', 'Солёный колодец 30'], ['bodyStrong', '1:52:08 RUS 1/2'], ['secondaryStrong', 'Не показывать в пути']].forEach(x => {
            const scene = new ui.Scene({ text: text, theme: ui.theme });
            scene.setViewport(W, H);
            scene.setRoot(ui.Stack({ padding: 12 }).add(ui.Text({ text: x[1], style: ui.theme.type[x[0]], color: C.text, edge: osdLook.TEXT_EDGE })));
            const u = scene.render().words, f = new Float32Array(u.buffer, u.byteOffset, u.length);
            const left = new Float32Array(W * H).fill(1);          // what the black copies leave of the white picture
            let ink = null;
            for (let i = 0; i < u.length; i += u[i] === ui.OP.GLYPHS ? 4 + 8 * u[i + 3] : 2) {
                if (u[i] !== ui.OP.GLYPHS) { assert.strictEqual(u[i], ui.OP.CLEAR); continue; }
                const a = text.atlas(u[i + 1]), dark = (u[i + 2] >>> 8) === 0, op = (u[i + 2] & 255) / 255;
                const texel = (X, Y) => (X < 0 || Y < 0 || X >= a.w || Y >= a.h ? 0 : a.alpha[Y * a.w + X] / 255);
                if (!dark && !ink) ink = new Float32Array(W * H);
                for (let g = 0; g < u[i + 3]; g++) {
                    const b = i + 4 + g * 8, x0 = f[b], y0 = f[b + 1];
                    for (let py = Math.ceil(y0 - 0.5); py + 0.5 < y0 + f[b + 3]; py++) for (let px = Math.ceil(x0 - 0.5); px + 0.5 < x0 + f[b + 2]; px++) {
                        const tx = f[b + 4] + px - x0, ty = f[b + 5] + py - y0, X = Math.floor(tx), Y = Math.floor(ty), fx = tx - X, fy = ty - Y;     // linear, as the renderer
                        const v = (texel(X, Y) * (1 - fx) + texel(X + 1, Y) * fx) * (1 - fy) + (texel(X, Y + 1) * (1 - fx) + texel(X + 1, Y + 1) * fx) * fy;
                        if (dark) left[py * W + px] *= 1 - v * op; else ink[py * W + px] = Math.max(ink[py * W + px], v);
                    }
                }
            }
            const beside = [];
            for (let y = 1; y < H - 1; y++) for (let X = 1; X < W - 1; X++) {
                const p = y * W + X;
                if (ink[p] < 0.02 && [1, -1, W, -W].some(d => ink[p + d] >= 0.5)) beside.push(onEdge(C.text, 1 - left[p]));
            }
            beside.sort((a, b) => a - b);
            if (process.env.CINEDRIVE_OPS_DUMP === 'edge') console.log(x[0], beside.length, [0, 0.02, 0.05, 0.1, 0.5].map(q => beside[Math.floor(q * beside.length)].toFixed(2)).join(' '));
            assert.ok(beside.length > 300, x[0]);
            assert.ok(beside[Math.floor(beside.length * 0.05)] >= 4.5, x[0] + ': 95 % of the pixels 4.5:1, got ' + beside[Math.floor(beside.length * 0.05)]);
            assert.ok(beside[0] >= 3, x[0] + ': every pixel 3:1, got ' + beside[0]);
        });
    });
    it('everything white on the film has its edge; the film is dimmed 35-45 % at the bottom edge, less at the top, not in the middle', () => playing({ item: EPISODE }, t => {
        t.tap(MID[0], MID[1]); t.tap(MID[0], MID[1]);             // by touch: no focused button
        const lines = t.h.lines(), kind = l => l.split(' ')[0], count = l => +(/ n=(\d+)/.exec(l) || [])[1];
        lines.forEach((l, i) => {
            if (!/ #f5f7faff( |$)/.test(l)) return;
            if (kind(l) === 'GLYPHS') [1, 2].forEach(k => assert.ok(/^GLYPHS \S+ #000000/.test(lines[i - k]) && count(lines[i - k]) === 8 * count(l), l.slice(0, 60)));
            else if (kind(l) === 'LINE') {
                const p = l.split(' '), at = p.slice(0, 5).join(' ') + ' w', w = +p[5].slice(1);
                assert.strictEqual(lines.filter(m => m.indexOf(at) === 0 && / #000000/.test(m) && +m.split(' ')[5].slice(1) >= w + 3).length, 3, l);
            }
        });
        const top = t.h.find('pl:top').frame, low = t.h.find('pl:osd').frame, line = t.h.find('pl:line').frame, safe = t.h.host.view.safe;
        assert.ok(SHADE.bottom >= 0.35 && SHADE.bottom <= 0.45 && SHADE.top < SHADE.bottom);
        assert.ok(line.y - low.y <= 40, 'it ends just above the controls');
        assert.ok(low.y - (top.y + top.h) >= safe.h / 2 - 30, 'about half of the film is untouched');
        [[top, true, 'top'], [low, false, 'bottom']].forEach(x => {
            const h = x[0].h, st = shade(h, SHADE[x[2]], x[1]), a = st.map(s => alphaOf(s[1]));
            if (!x[1]) a.reverse();
            assert.ok(Math.abs(a[0] - SHADE[x[2]]) < 0.005 && a[a.length - 1] === 0 && a.every((v, i) => !i || v <= a[i - 1]), x[2]);
            st.forEach(s => assert.ok(Math.abs(s[0] * h - Math.round(s[0] * h)) < 1e-6, 'stops on whole px'));
            assert.ok(lines.some(l => l.indexOf(['CARD', x[0].x, x[0].y, x[0].w, h, 'r0'].join(' ')) === 0), x[2] + ' drawn with that height');
        });
        const quads = lines.reduce((n, l) => n + (count(l) || (/^(CLEAR|VIDEO)/.test(l) ? 0 : 1)), 0);
        assert.ok(quads < 1500, 'cost: ' + quads + ' quads');
    }));
    it('the English player has no Russian text', () => {
        const left = Object.keys(strings.RU).filter(k => /^(player|err)\./.test(k) && /[а-яё]/i.test(strings.translator('en')(k)));
        assert.deepStrictEqual(left, []);
    });
    it('a short seek shows no message and keeps the pause icon; a second of waiting shows it', () => playing({}, t => {
        t.c.emit('state', { state: 'Seeking' }); t.h.clk.advance(1);
        assert.ok(!t.h.find('pl:statusBox').isShown());
        assert.strictEqual(t.h.find('pl:toggle:icon').props.name, 'pause');
        t.h.clk.advance(1000);
        assert.ok(t.h.find('pl:statusBox').isShown());
        assert.strictEqual(t.h.find('pl:status').props.text, 'Буферизация… 1 с');
        t.h.press('pl:toggle');
        assert.deepStrictEqual(t.acted(), ['pause'], 'the button does what it shows');
        assert.strictEqual(t.h.find('pl:toggle:icon').props.name, 'play');
        t.c.emit('state', { state: 'Buffering' }); t.h.press('pl:toggle');
        assert.deepStrictEqual(t.acted(), ['pause', 'play']);
    }));
    it('the TMDB / Core banner never covers or moves the film', () => playing({}, t => {
        t.h.app.bannerText = () => 'FIXTURE banner';
        const f = JSON.stringify(t.h.find('pl:video').frame);
        t.h.host.refresh(t.p); t.h.clk.advance(1);
        assert.ok(!t.h.find('banner').isShown());
        assert.strictEqual(JSON.stringify(t.h.find('pl:video').frame), f);
    }));
    it('every icon draws inside its box with known ops', () => {
        NAMES.forEach(name => {
            const n = Icon({ key: 'i', name: name, color: '#FFFFFF' }), w = new ui.OpWriter();
            n.frame = { x: 0, y: 0, w: 72, h: 72 };
            n.paintSelf(w);
            const ops = ui.disassemble(w.words());
            assert.ok(ops.length >= 1, name);
            ops.forEach(l => l.split(' ').slice(1, 5).forEach(v => assert.ok(+v >= 0 && +v <= 72, name + ': ' + l)));
        });
    });
});
