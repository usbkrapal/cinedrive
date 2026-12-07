// SPDX-License-Identifier: MIT
'use strict';
// The player's panels, full screen and seeking together with the film's sound: the real player screen, sound bridge
// and car adapter (media_audio_mgu.js) on the EMULATED MediaPlayer, a FAKE film player with the native state rules
// (no seek while a session opens, `pause` during a seek is kept), FAKE Core, renderer link, gate and clock. Desk only.
const assert = require('assert'), EventEmitter = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness, fakeKitCtx, fakeGate } = require('./harness');
const cinedrive = require('../cinedrive_app');
const driveLock = require('../../../packages/platform/drive_lock');
const { FakeLink, fakeClock } = require('../../../packages/ui/test/fake_link');
const ui = require('../../../packages/ui');
const SM = require('../settings_model');
const { HIDE_MS } = require('../player_osd');
const { createMguMediaAudio } = require('../../../packages/platform/media_audio_mgu');
const { createEmuMediaPlayer } = require('../../../packages/platform/emu_media_player');
const { createFakeFilmPlayer, perr } = require('../../../packages/platform/test/fake_film_player');

const SAFE = { x: 108, y: 82, w: 1790, h: 638 }, FULL = { x: 84, y: 0, w: 1836, h: 720 };
const XREADY = { caps: { touch: true, controller: true, frontGate: true, video: true }, appArea: SAFE };
const S = 1000, MIN = 60000, DUR = 7200000, STEP = 50;
const MOVIE = { tmdbType: 'movie', tmdbId: 900002 }, EPISODE = { tmdbType: 'tv', tmdbId: 950001, season: 1, episode: 1 };
const AUDIO = [{ index: 1, lang: 'rus', codec: 'aac', selected: true }, { index: 2, lang: 'eng', codec: 'aac' }];
const RUN1 = '1'.repeat(16), RUN2 = '2'.repeat(16);
const RESTORING = 'Восстанавливаем звук…', NO_SOUND = 'Без звука: плеер автомобиля не отвечает';

/** FAKE native player for the player screen. hold: 'seek' / 'open' stays in Seeking / Connecting until go(). */
function filmPlayer(clock, timers, o) {
    const p = createFakeFilmPlayer(clock, Object.assign({ duration: DUR }, o)), set = p.set, start = p.start, seek = p.seek;
    let want = true, finishing = false, go = null, opening = false;
    p.seeks = []; p.opens = []; p.cmds = []; p.hold = null;
    p.set = (state, why) => {
        if (finishing && (state === 'Resolving' || state === 'Connecting')) return;
        if (state === 'Playing' && !want) state = opening ? 'Ready' : 'Paused';        // autoplay false: the first buffering ends in Ready
        set(state, why);
    };
    const finish = fn => { go = () => { go = null; finishing = true; try { fn(); } finally { finishing = false; } p.time(); }; };
    const ok = fn => { try { return Promise.resolve(fn() || {}); } catch (e) { return Promise.reject(e); } };
    p.time = () => p.emit('time', { posMs: Math.round(p.pos()), durationMs: p.opts.duration, bufferedMs: 6000 });
    p.go = () => { assert.ok(go, 'nothing held'); go(); };
    p.open = a => ok(() => {
        p.opens.push(a);
        set('Idle');
        want = a.autoplay !== false;
        set('Resolving'); set('Connecting');
        finish(() => { p.emit('info', { durationMs: p.opts.duration, audio: p.opts.audio || AUDIO, subs: [] }); opening = true; start(a.startMs); opening = false; p.emit('video', { path: '/dev/shm/mgu-video-cinedrive' }); });
        if (p.hold !== 'open') go();
    });
    p.seek = a => ok(() => {
        if (['Idle', 'Resolving', 'Connecting', 'Error'].indexOf(p.state) >= 0) throw perr('bad_state');
        assert.deepStrictEqual(Object.keys(a), ['ms'], 'absolute');
        p.seeks.push(a.ms);
        Object.keys(p.files).forEach(k => { p.files[k].stale = true; });
        set('Seeking');
        finish(() => seek(a.ms));
        if (p.hold !== 'seek') { const mine = go; timers.setTimeout(() => { if (go === mine) go(); }, 300); }
    });
    p.pause = () => ok(() => { p.cmds.push('pause'); want = false; if (['Playing', 'Buffering', 'Ready'].indexOf(p.state) >= 0) set('Paused'); });
    p.play = () => ok(() => { p.cmds.push('play'); if (p.state === 'Ended') throw perr('bad_state'); want = true; if (p.state === 'Paused' || p.state === 'Ready') set('Playing'); });
    p.video = on => ok(() => { p.videoOn = on; });
    p.stop = () => ok(() => { go = null; set('Idle'); });
    timers.setInterval(() => {
        if (p.state !== 'Playing') return;
        p.time();
        if (p.pos() >= p.opts.duration) set('Ended');
    }, 250);
    return p;
}

/** A film with sound at 10:00. o: {mode, item, film (fake film player options), relay (through Core's https relay)} */
async function film(o, fn) {
    const h = await startHarness({ linkOpts: { xready: XREADY } });
    try {
        if (o.mode === 'videoForPassengers') assert.ok(await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': o.mode }));
        else if (o.mode) assert.ok(await h.app.driveOn({ 'playback.drivingMode': o.mode }));
        const T = h.clk.timers, c = filmPlayer({ now: h.clk.now }, T, o.film), flat = Object.assign({ now: h.clk.now, lengthOf: c.lengthOf }, T);
        const car = createEmuMediaPlayer(flat), audio = createMguMediaAudio(Object.assign({ signals: car, monoMs: h.clk.now }, T));
        h.app.platform.createMediaAudio = () => audio;
        h.app.player.ensure = () => Promise.resolve(c);
        const call = h.app.call;
        h.app.call = (name, a, x) => (name === 'diag.status' && o.relay ? Promise.resolve({ runId: t.coreRun }) : name === 'playback.prepare' ? new Promise(res => { t.ready = () => res({ status: 'ready', session: 'c'.repeat(32), startMs: a.startMs, relayRun: o.relay ? t.coreRun : undefined }); }) : call(name, a, x));
        const t = {
            h: h, c: c, car: car, audio: audio, coreRun: RUN1,
            flush: async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); },
            /** Film time in small steps; each(): checked after every step. */
            run: async (ms, each) => { for (let i = 0; i < ms; i += STEP) { h.clk.advance(STEP); await t.flush(); if (each) each(); } },
            until: async (cond, ms, what) => { for (let i = 0; i < ms; i += STEP) { if (cond()) return i; await t.run(STEP); } return assert.fail('not within ' + ms + ' ms: ' + what); },
            /** The place in the film that is heard now, or null. */
            heard: () => { const x = car.heard(); return x ? c.files[Number(/a-(\d+)/.exec(x.path)[1])].startMs + x.ms : null; },
            inSync: what => { const a = t.heard(); assert.ok(a !== null && Math.abs(a - c.pos()) < 400, what + ': heard ' + a + ', picture ' + c.pos()); },
            sounds: what => t.until(() => t.heard() !== null, 5000, what).then(() => t.run(500)).then(() => t.inSync(what)),
            hidden: () => h.top().osd.hidden(),
            hide: async () => { await t.until(t.hidden, HIDE_MS + 2000, 'panels hidden'); await t.run(100); t.covered('hidden'); },
            picture: () => { const f = h.link.frames(); return ui.disassemble(f[f.length - 1].words).some(l => /^VIDEO /.test(l)); },
            covered: what => assert.deepStrictEqual([h.link.claims, h.host.covering, t.picture()], [[FULL], true, true], what),
            strip: (what, picture) => assert.deepStrictEqual([h.link.claims, h.host.covering, t.picture()], [[SAFE], false, picture], what),
            status: () => { const n = h.find('pl:status'); return n && n.isShown() ? n.props.text.trim() : ''; },
            at: ms => { h.host.scene.layout(); const f = h.find('pl:prog').frame; return [f.x + 9 + (f.w - 18) * ms / c.opts.duration, f.y + 9]; },
            touch: (phase, p) => { h.host.touch(phase, p[0], p[1]); h.clk.advance(1); },
            knob: ev => { h.host.input(ev); h.clk.advance(1); },
            seekMode: n => { h.host.focus.focus('pl:seek', 'rotate'); t.knob({ press: 'short' }); assert.strictEqual(h.top().model.scrub.by, 'knob'); if (n) t.knob({ rotate: n }); },
            m: () => h.top().model
        };
        h.app.open('player', { session: 'b'.repeat(32), startMs: o.startMs === undefined ? 600 * S : o.startMs, title: 'FIXTURE', sourceId: 'FIXTURE', item: o.item || MOVIE, relayRun: o.relay ? RUN1 : undefined });
        await t.sounds('the film starts');
        await fn(t);
        assert.deepStrictEqual(h.k.errors, []);
    } finally { await h.stop(); }
}
const test = (name, o, fn) => it(name, done => { done.timeout(60000); return film(o, fn); });

describe('sound notices and the full-screen film', () => {
    test('file changes alone never bring the panels back', { film: { lead: 20000 } }, async t => {
        await t.hide();
        const n = t.car.car.opened.length;
        await t.run(60000, () => assert.ok(t.hidden()));
        assert.ok(t.car.car.opened.length >= n + 3, 'files were changed');
        t.covered('all the time'); t.inSync('after the changes');
    });
    [null, 'videoForPassengers'].forEach(mode => test('trouble with the sound shows its line and the strip for 4 s each, then full screen again' + (mode ? ', moving' : ''), { mode: mode, film: { lead: 20000 } }, async t => {
        if (mode) { t.h.gate.set(false); await t.run(100); }
        await t.hide();
        t.car.car.sw.neverStarts = true;
        await t.until(() => t.status() === RESTORING, 30000, RESTORING);
        await t.run(100); t.strip(RESTORING, true);
        await t.until(t.hidden, HIDE_MS + 500, 'hidden again'); await t.run(100); t.covered('still restoring');
        await t.until(() => t.status() === NO_SOUND, 40000, NO_SOUND);
        await t.run(100); t.strip(NO_SOUND, true);
        await t.hide();
        await t.run(30000, () => assert.ok(t.hidden(), 'told once'));
        assert.deepStrictEqual([t.c.state, t.c.cmds], ['Playing', []], 'the film goes on');
    }));
    test('a notice under a finger on «Выключить видео»: the tap still counts', { mode: 'videoForPassengers', film: { lead: 20000 } }, async t => {
        t.h.gate.set(false); await t.run(100);
        await t.hide();
        const f = t.h.find('pl:vimOff').frame, p = [f.x + f.w / 2, f.y + f.h / 2];
        t.touch(1, p);
        t.car.car.connections = []; t.car.car.connectReply = { amError: 'E_NOT_POSSIBLE' };
        t.audio.emit('stalled', { fileId: t.audio.file.fileId, start: false });
        await t.until(() => t.status() === RESTORING, 2000, 'the notice');
        t.touch(3, p); await t.run(100);
        t.strip('off', false);
        assert.strictEqual(t.c.state, 'Paused');
    });
    test('a notice during a drag and in the seek mode keeps the chosen place', { film: { lead: 20000 } }, async t => {
        for (const by of ['touch', 'knob']) {
            t.c.seeks.length = 0;
            if (by === 'touch') { t.touch(1, t.at(20 * MIN)); t.touch(2, t.at(60 * MIN)); } else t.seekMode(3);
            const ms = t.m().scrub.ms;
            t.audio.emit('stalled', { fileId: t.audio.file.fileId, start: false });
            await t.flush(); t.h.clk.advance(1);
            assert.strictEqual(t.status(), RESTORING);
            assert.deepStrictEqual(t.m().scrub, { by: by, ms: ms });
            if (by === 'touch') t.touch(3, t.at(60 * MIN)); else t.knob({ press: 'short' });
            assert.deepStrictEqual(t.c.seeks, [ms]);
            await t.run(400); await t.sounds('after the seek');
            assert.ok(t.heard() > ms - 400);
        }
    });
});

describe('seeking while a sound file change is running', () => {
    /** The change is asked; the player's answer waits for t.answer(). */
    async function changing(t) {
        const cut = t.c.audioCut;
        t.c.audioCut = a => { t.c.audioCut = cut; return new Promise((res, rej) => { const r = cut(a); t.answer = () => r.then(res, rej); }); };
        t.answer = null;
        await t.until(() => t.answer, 30000, 'a file change');
        t.files = t.car.car.opened.length;
        t.h.top().osd.show(); t.h.clk.advance(1);
    }
    const far = { '+10': t => t.h.press('pl:fwd'), 'a far tap on the line': t => { t.touch(1, t.at(90 * MIN)); t.touch(3, t.at(90 * MIN)); }, 'a far tap back': t => { t.touch(1, t.at(MIN)); t.touch(3, t.at(MIN)); } };
    Object.keys(far).forEach(name => test(name + ': the old place is never opened, the sound follows the picture', { film: { lead: 20000 } }, async t => {
        await changing(t);
        far[name](t);
        assert.strictEqual(t.c.seeks.length, 1);
        await t.flush();
        assert.strictEqual(t.heard(), null, 'silent while seeking');
        t.answer(); await t.run(200);
        assert.strictEqual(t.car.car.opened.length, t.files, 'the late file of the old place is not played');
        await t.run(300); await t.sounds('the new place');
        assert.ok(Math.abs(t.c.pos() - t.c.seeks[0]) < 5000);
    }));
    ['drag', 'knob'].forEach(by => test('a cancelled ' + by + ': no seek, the change goes on without a gap', { film: { lead: 20000 } }, async t => {
        await changing(t);
        if (by === 'drag') { const p = t.at(90 * MIN); t.touch(1, p); t.touch(2, [p[0], p[1] - 200]); t.touch(3, [p[0], p[1] - 200]); } else { t.seekMode(5); t.knob({ press: 'long' }); }
        assert.strictEqual(t.m().scrub, null);
        t.answer();
        let gap = 0;
        await t.run(5000, () => { if (t.heard() === null) gap += STEP; });
        assert.ok(gap <= 200, 'without sound for ' + gap + ' ms');
        assert.strictEqual(t.car.car.opened.length, t.files + 1);
        assert.deepStrictEqual(t.c.seeks, []);
        t.inSync('the next file');
    }));
    test('quick presses during a change end in one start at the last place', { film: { lead: 20000 } }, async t => {
        await changing(t);
        const n = t.car.car.opened.length;
        for (let i = 0; i < 6; i++) { t.h.press('pl:fwd2'); await t.run(100); }
        t.answer(); await t.run(400); await t.sounds('the last place');
        assert.strictEqual(t.c.seeks.length, 6);
        assert.strictEqual(t.c.seeks[5] - t.c.seeks[0], 150 * S);
        assert.ok(t.c.pos() >= t.c.seeks[5] && t.c.pos() < t.c.seeks[5] + 5000);
        assert.strictEqual(t.car.car.opened.length, n + 1);
    });
});

describe('another audio track during the seek mode', () => {
    ['knob', 'touch', 'button'].forEach(by => ['prepared', 'connecting'].forEach(when => test('a place confirmed (' + by + ') while the new session is ' + when + ' is where the film goes on, with sound', {}, async t => {
        t.h.press('pl:audio'); t.h.press('pl:track1'); await t.flush();
        if (by === 'knob') t.seekMode(6); else if (by === 'touch') { t.touch(1, t.at(20 * MIN)); t.touch(2, t.at(60 * MIN)); }
        t.c.hold = 'open';
        if (when === 'connecting') { t.ready(); await t.run(200); assert.strictEqual(t.c.state, 'Connecting'); assert.strictEqual(t.heard(), null); }
        if (by !== 'button') assert.ok(t.m().scrub, 'still choosing');
        if (by === 'knob') t.knob({ press: 'short' }); else if (by === 'touch') t.touch(3, t.at(60 * MIN)); else t.h.press('pl:fwd2');
        const want = t.m().posMs;
        assert.ok(want > 625 * S);
        await t.run(100);
        assert.strictEqual(t.m().posMs, want, 'shown from now on');
        if (when === 'prepared') { t.ready(); await t.run(200); }
        assert.strictEqual(t.c.opens[1].audioTrack, 1);
        t.c.hold = null; t.c.go();
        await t.run(500); await t.sounds('the other track');
        assert.ok(t.c.pos() >= want && t.c.pos() < want + 5000, t.c.pos() + ' / ' + want);
    })));
});

describe('a call or another source takes the sound during a full-screen film', () => {
    ['car_holds_sound', 'connection_gone'].forEach(why => [true, false].forEach(popup => test(why + (popup ? ' with a popup' : '') + ': paused, controls and strip, silent until «Пуск»', { mode: 'videoForPassengers' }, async t => {
        t.h.gate.set(false); await t.run(100);
        await t.hide();
        t.car.takeRoute(why);
        if (popup) t.h.host.setVisible(false);
        await t.until(() => t.c.state === 'Paused', 6000, 'paused');
        if (popup) { await t.run(1000); t.h.host.setVisible(true); }
        await t.run(100);
        t.strip(why, true);
        assert.ok(t.h.find('pl:toggle').isShown() && t.h.find('pl:vimOff').isShown());
        const n = t.car.car.opened.length;
        t.touch(1, t.at(60 * MIN)); t.touch(3, t.at(60 * MIN));          // a seek does not take the sound back
        await t.run(10000);
        assert.deepStrictEqual([t.c.state, t.heard(), t.car.car.opened.length], ['Paused', null, n]);
        t.strip('still paused', true);
        assert.ok(t.h.find('pl:statusBox').isShown());
        assert.strictEqual(t.h.find('pl:status').props.text, 'Нажмите «Пуск», чтобы продолжить');
        t.h.press('pl:toggle'); await t.sounds('«Пуск»');
        assert.strictEqual(t.h.find('pl:status').props.text, ' ', 'the hint goes with the pause');
        assert.ok(t.c.pos() >= t.c.seeks[0]);
        await t.hide();
    })));
    test('a call during a drag: paused, the drag goes on, lifting seeks and stays silent', {}, async t => {
        t.touch(1, t.at(20 * MIN));
        t.car.takeRoute('car_holds_sound');
        await t.until(() => t.c.state === 'Paused', 6000, 'paused');
        t.touch(2, t.at(60 * MIN)); t.touch(3, t.at(60 * MIN));
        await t.run(3000);
        assert.strictEqual(t.c.seeks.length, 1);
        assert.deepStrictEqual([t.c.state, t.heard()], ['Paused', null]);
    });
});

describe('the car starts moving during a film with sound (ADR-0020): picture, sound and strip at once', () => {
    const WHEN = {
        'full screen': { begin: t => t.hide(), end: () => {} },
        'a drag': { begin: t => { t.touch(1, t.at(20 * MIN)); t.touch(2, t.at(60 * MIN)); }, end: t => t.touch(3, t.at(60 * MIN)), seek: true },
        'the seek mode': { begin: t => t.seekMode(3), end: t => t.knob({ press: 'short' }), seek: true },
        'a running seek': { begin: async t => { t.c.hold = 'seek'; t.h.press('pl:fwd2'); await t.run(100); }, end: t => { t.c.hold = null; t.c.go(); }, seek: true, silent: true },
        'a sound start': { begin: async t => { t.car.car.sw.connectDelay = 600; t.h.press('pl:fwd2'); await t.until(() => t.c.state === 'Playing', 1000, 'playing'); await t.run(100); }, end: () => {}, seek: true, silent: true }
    };
    [null, 'audioOnly', 'videoForPassengers'].forEach(mode => Object.keys(WHEN).forEach(name => test((mode || 'pause') + ', ' + name, { mode: mode }, async t => {
        const w = WHEN[name], picture = mode === 'videoForPassengers';
        await w.begin(t);
        if (w.silent) assert.strictEqual(t.heard(), null);
        const n = t.h.link.frames().length;
        t.h.gate.set(false); t.h.clk.advance(1);
        if (picture) { if (name === 'full screen') t.covered('moving'); else t.strip('moving', true); } else {
            assert.strictEqual(t.h.link.frames().length, n + 1, 'the very next frame');
            t.strip('moving', false);
            assert.strictEqual(t.c.videoOn, false, 'decoding stops');
        }
        await t.flush();
        if (!w.silent) assert.strictEqual(t.heard() === null, mode === null, 'sound at once');
        if (picture) assert.ok(t.h.find('pl:vimOff').isShown());
        let heard = 0, shown = 0;
        const watch = () => { if (t.heard() !== null) heard += STEP; if (t.picture()) shown += STEP; if (!picture) assert.strictEqual(t.h.host.covering, false); };
        await t.run(500, watch);
        w.end(t);
        await t.run(6000, watch);
        assert.strictEqual(t.c.seeks.length, w.seek ? 1 : 0);
        assert.strictEqual(shown > 0, picture, 'picture');
        if (mode === null) {
            assert.deepStrictEqual([heard, t.c.state], [0, 'Paused']);
            t.h.gate.set(true); await t.run(3000);
            assert.deepStrictEqual([t.heard(), t.c.state], [null, 'Paused'], 'parked again: paused until «Пуск»');
            t.strip('parked again', true);
            t.h.press('pl:toggle');
        } else {
            assert.ok(heard > 3000, 'heard ' + heard);
            t.inSync('moving');
            t.h.gate.set(true);
        }
        await t.run(200); await t.sounds('parked again');
        await t.hide();
    })));
});

describe('the film ends while seeking', () => {
    const o = { item: EPISODE, startMs: 100 * S, film: { duration: 110 * S } };
    ['touch', 'knob'].forEach(by => {
        const begin = async t => {
            if (by === 'touch') { t.touch(1, t.at(90 * S)); t.touch(2, t.at(60 * S)); } else t.seekMode(-4);
            for (let i = 0; i < 15 && t.c.state !== 'Ended'; i++) { await t.run(1000); if (by === 'knob') t.knob({ rotate: -1 }); }
            assert.strictEqual(t.c.state, 'Ended');
            for (let i = 0; i < 4; i++) { await t.run(1000); if (by === 'knob') t.knob({ rotate: -1 }); }
            assert.strictEqual(t.h.top().id, 'player', 'no next episode while choosing');
            assert.strictEqual(t.heard(), null);
            assert.strictEqual(t.car.car.connections.length, 0, 'the route is released');
            t.strip('the end', true);
        };
        test(by + ': the chosen place plays on with sound, no next episode', o, async t => {
            await begin(t);
            const ms = t.m().scrub.ms;
            if (by === 'touch') t.touch(3, t.at(60 * S)); else t.knob({ press: 'short' });
            await t.run(400); await t.sounds('the chosen place');
            assert.deepStrictEqual(t.c.seeks, [ms]);
            await t.run(3000);
            assert.deepStrictEqual([t.h.top().id, t.c.state], ['player', 'Playing']);
            await t.hide();
        });
        test(by + ' cancelled after the end: the next episode starts as without it', o, async t => {
            await begin(t);
            if (by === 'touch') { const p = t.at(60 * S); t.touch(2, [p[0], p[1] - 200]); t.touch(3, [p[0], p[1] - 200]); } else t.knob({ press: 'long' });
            await t.run(3500);
            assert.strictEqual(t.h.top().id, 'sources');
            assert.deepStrictEqual([t.c.seeks, t.heard()], [[], null]);
        });
        test(by + ', the car starts after the end in «Пауза»: the chosen place stays silent', o, async t => {
            await begin(t);
            t.h.gate.set(false); await t.run(100);
            if (by === 'touch') t.touch(3, t.at(60 * S)); else t.knob({ press: 'short' });
            await t.run(5000, () => { assert.strictEqual(t.heard(), null); assert.strictEqual(t.picture(), false); });
            assert.strictEqual(t.c.state, 'Paused');
        });
    });
});

describe('driving starts in «Пауза»: the car is silenced without the player', () => {
    const later = (t, ms, code) => new Promise((res, rej) => t.h.clk.timers.setTimeout(() => rej(perr(code)), ms));
    /** Film sound from now on, in ms. */
    const heard = async (t, ms) => { let n = 0; await t.run(ms, () => { if (t.heard() !== null) n += STEP; }); return n; };
    test('the player hangs: silent at once, the pause is repeated, parked again it ends paused and silent, play works', {}, async t => {
        const pause = t.c.pause;
        let asked = 0;
        t.c.pause = () => { asked++; return later(t, 5000, 'ETIMEDOUT'); };
        t.h.gate.set(false);
        assert.strictEqual(await heard(t, 20000), 0);
        assert.ok(t.c.state === 'Playing' && asked >= 3 && asked <= 6, asked + ' pauses');
        assert.strictEqual(t.car.car.connections.length, 1, 'a good car keeps the route');
        t.h.gate.set(true);
        assert.strictEqual(await heard(t, 3000), 0, 'parked, the player still hangs');
        t.c.pause = pause;
        assert.strictEqual(await heard(t, 10000), 0);
        assert.strictEqual(t.c.state, 'Paused');
        t.h.press('pl:toggle');
        await t.sounds('play after it');
        await t.run(5000);
        assert.strictEqual(t.c.state, 'Playing');
    });
    ['refused', 'timed out', 'slow'].forEach(how => [0, 150].forEach(at => test('another track, the open is ' + how + ', driving ' + at + ' ms after it', {}, async t => {
        const open = t.c.open, n = t.c.opens.length;
        t.c.open = a => (how === 'slow' ? new Promise(res => t.h.clk.timers.setTimeout(() => res(open(a)), 3000)) : later(t, how === 'refused' ? 200 : 5000, how === 'refused' ? 'bad_session' : 'ETIMEDOUT'));
        t.h.press('pl:audio'); t.h.press('pl:track1'); await t.flush(); t.ready(); await t.flush();
        await t.run(at);
        t.h.gate.set(false);
        assert.strictEqual(await heard(t, 15000), 0);
        assert.deepStrictEqual([t.c.state, t.c.opens.length - n], ['Paused', how === 'slow' ? 1 : 0]);
        t.h.gate.set(true);
        assert.strictEqual(await heard(t, 5000), 0, 'parked again');
    })));
    test('driving and parked again while a seek runs: paused and silent', {}, async t => {
        t.c.hold = 'seek';
        t.h.press('pl:fwd'); await t.run(100);
        t.h.gate.set(false); await t.run(100); t.h.gate.set(true); await t.run(100);
        t.c.go();
        assert.strictEqual(await heard(t, 5000), 0);
        assert.strictEqual(t.c.state, 'Paused');
    });
    ['audioOnly', 'videoForPassengers'].forEach(mode => test(mode + ': driving never stops the sound', { mode: mode }, async t => {
        for (const parked of [false, true, false, true]) { t.h.gate.set(parked); assert.strictEqual(await heard(t, 3000), 3000); }
        assert.deepStrictEqual(t.c.cmds, []);
    }));
});

describe('the film is opened again by itself and driving starts in «Пауза»', () => {
    const heard = async (t, ms) => { let n = 0; await t.run(ms, () => { if (t.heard() !== null) n += STEP; }); return n; };
    // an older player (no audio_langs) started the English track: the app opens the file again with the Russian one
    const ENG = [{ index: 1, lang: 'eng', codec: 'aac', selected: true, default: true }, { index: 2, lang: 'rus', codec: 'aac' }];
    const WAYS = {
        'a Core recovery': { o: { relay: true }, begin: async t => { t.h.app.emit('core', 'down'); t.coreRun = RUN2; t.h.app.emit('core', 'up'); await t.flush(); } },
        'a language re-open': { o: { film: { audio: ENG } }, begin: async () => null },
        'another track from the list': { o: {}, begin: async t => { t.h.press('pl:audio'); t.h.press('pl:track1'); await t.flush(); } }
    };
    /** Silent for good: moving, parked again, and until «Пуск», which brings the sound back. */
    const staysSilent = async (t, what) => {
        assert.strictEqual(await heard(t, 5000), 0, what + ': moving');
        t.h.gate.set(true);
        assert.strictEqual(await heard(t, 20000), 0, what + ': parked again');
        assert.deepStrictEqual([t.c.state, t.m().wantPlay, t.m().pausing], ['Paused', false, false], what);
    };
    const plays = async (t, what) => {
        const ready = t.ready;
        t.h.press('pl:toggle'); await t.flush();
        if (t.ready !== ready || (t.m().relayRun && t.m().relayRun !== t.coreRun)) { t.ready(); await t.flush(); }       // a recovery that waited for «Пуск»
        await t.sounds(what + ': «Пуск»');
        await t.run(3000);
        assert.strictEqual(t.c.state, 'Playing');
    };
    Object.keys(WAYS).forEach(what => {
        const w = WAYS[what];
        test(what + ': the car starts while the session is prepared', w.o, async t => {
            await w.begin(t);
            assert.ok(t.ready, 'a session is being prepared');
            t.h.gate.set(false); await t.flush();
            t.ready(); await t.flush();
            await staysSilent(t, what);
            await plays(t, what);
        });
        test(what + ': the car starts and stops while the session is prepared, the player hangs', w.o, async t => {
            const pause = t.c.pause, n = t.c.opens.length;
            await w.begin(t);
            t.c.pause = () => new Promise((res, rej) => t.h.clk.timers.setTimeout(() => rej(perr('ETIMEDOUT')), 5000));
            t.h.gate.set(false); assert.strictEqual(await heard(t, 2000), 0);
            t.h.gate.set(true); assert.strictEqual(await heard(t, 2000), 0);
            t.c.pause = pause;
            t.ready(); await t.flush();
            assert.ok(t.c.opens.slice(n).every(x => x.autoplay === false), 'opened paused, if at all');
            assert.strictEqual(await heard(t, 10000), 0);
            assert.deepStrictEqual([t.c.state, t.m().movingPaused], ['Paused', true], 'waits for «Пуск»');
        });
        test(what + ': the car starts while the session opens', w.o, async t => {
            await w.begin(t);
            t.c.hold = 'open';
            t.ready(); await t.flush();
            assert.strictEqual(t.c.opens[t.c.opens.length - 1].autoplay, true);
            t.h.gate.set(false);
            assert.strictEqual(await heard(t, 2000), 0);
            t.c.hold = null; t.c.go();
            await staysSilent(t, what);
            await plays(t, what);
        });
        ['the car stops first', 'the call ends first'].forEach(order => test(what + ': a call holds the sound, the car starts, ' + order, w.o, async t => {
            await w.begin(t);
            t.car.takeRoute('car_holds_sound');
            await t.until(() => t.c.state === 'Paused', 5000, 'paused by the call');
            t.h.gate.set(false); await t.flush();
            t.ready(); await t.flush();
            assert.strictEqual(await heard(t, 5000), 0, 'call, moving');
            const ends = [() => t.h.gate.set(true), () => t.car.giveBack()];
            if (order === 'the call ends first') ends.reverse();
            ends[0](); assert.strictEqual(await heard(t, 10000), 0, order);
            ends[1](); assert.strictEqual(await heard(t, 10000), 0, 'both over');
            assert.deepStrictEqual([t.c.state, t.m().wantPlay], ['Paused', false]);
            await plays(t, what);
        }));
    });
    test('a call after the recovered session was opened paused: the end of the call starts nothing', WAYS['a Core recovery'].o, async t => {
        t.car.takeRoute('car_holds_sound');
        await t.until(() => t.c.state === 'Paused', 5000, 'paused by the call');
        await WAYS['a Core recovery'].begin(t);
        t.ready(); await t.flush();
        assert.strictEqual(t.c.opens[t.c.opens.length - 1].autoplay, false);
        t.h.gate.set(false); await t.run(1000);
        t.car.giveBack(); await t.run(1000);
        t.h.gate.set(true);
        assert.strictEqual(await heard(t, 10000), 0);
        await plays(t, 'after the call');
    });
    test('the dead relay ended the film with an error, the car starts and stops: no recovery by itself, «Повторить» plays', WAYS['a Core recovery'].o, async t => {
        const n = t.c.opens.length;
        t.c.emit('playerError', { code: 'network' }); t.c.set('Error', 'network'); await t.flush();
        t.h.gate.set(false); await t.run(1000);
        await WAYS['a Core recovery'].begin(t);
        t.h.gate.set(true);
        assert.strictEqual(await heard(t, 60000), 0);
        assert.deepStrictEqual([t.c.opens.length, t.ready], [n, undefined]);
        t.h.press('pl:retry'); await t.flush(); t.ready(); await t.flush();
        await t.sounds('«Повторить»');
    });
    test('the end, «Пуск» from the start, the car starts before the seek is answered: no play is sent', {}, async t => {
        await t.run(500);
        t.c.set('Ended'); await t.flush();
        t.c.cmds.length = 0;
        t.h.press('pl:toggle'); t.h.gate.set(false);
        await staysSilent(t, 'from the start');
        assert.ok(t.c.cmds.indexOf('play') < 0, t.c.cmds.join());
        await plays(t, 'from the start');
    });
    test('a pause of the user is not taken for one of the car', WAYS['a Core recovery'].o, async t => {
        t.h.press('pl:toggle'); await t.run(500);
        await WAYS['a Core recovery'].begin(t);
        t.ready(); await t.run(2000);
        assert.deepStrictEqual([t.c.state, t.c.opens[t.c.opens.length - 1].autoplay, t.m().movingPaused, t.status()], ['Ready', false, false, '']);
    });
});

describe('a call that begins while the film has no sound of its own yet (ADR-0004 points 6, 7)', () => {
    const heard = async (t, ms) => { let n = 0; await t.run(ms, () => { if (t.heard() !== null) n += STEP; }); return n; };
    const WHEN = {
        playing: async () => null,
        buffering: async t => { t.c.set('Buffering'); await t.run(100); t.later = () => t.c.set('Playing'); },
        seeking: async t => { t.c.hold = 'seek'; t.h.press('pl:fwd2'); await t.run(100); t.later = () => { t.c.hold = null; t.c.go(); }; },
        'a sound start': async t => { t.car.car.sw.connectDelay = 300; t.h.press('pl:fwd2'); await t.until(() => t.c.state === 'Playing', 1000, 'playing'); await t.run(100); t.car.car.sw.connectDelay = 0; }
    };
    Object.keys(WHEN).forEach(name => [2, 12, 60].forEach(s => test(name + ', a call of ' + s + ' s: paused, silent after it, «Пуск» plays', {}, async t => {
        await WHEN[name](t);
        t.car.takeRoute('car_holds_sound', true);
        await t.run(1000);
        if (t.later) t.later();
        assert.strictEqual(await heard(t, s * 1000 - 1000), 0, 'during the call');
        t.car.giveBack();
        assert.strictEqual(await heard(t, 30000), 0, 'after the call');
        assert.deepStrictEqual([t.c.state, t.m().routePaused, t.m().wantPlay, t.status()], ['Paused', true, false, 'Нажмите «Пуск», чтобы продолжить']);
        t.h.press('pl:toggle'); await t.sounds('«Пуск»');
    })));
    test('a new track is opened during a call: paused as soon as its sound is refused; «Пуск» during the call too', {}, async t => {
        t.h.press('pl:audio'); t.h.press('pl:track1'); await t.flush();
        t.c.hold = 'open'; t.ready(); await t.run(200);
        t.car.takeRoute('car_holds_sound', true);
        t.c.hold = null; t.c.go();
        await t.until(() => t.c.state === 'Paused', 3000, 'paused');
        t.h.press('pl:toggle'); await t.run(100);
        assert.strictEqual(t.c.state, 'Playing');
        await t.until(() => t.c.state === 'Paused', 3000, 'paused again');
        t.car.giveBack();
        assert.strictEqual(await heard(t, 20000), 0);
        t.h.press('pl:toggle'); await t.sounds('after the call');
    });
    test('a pause of the user is not turned into one of the call', {}, async t => {
        t.c.hold = 'seek'; t.h.press('pl:fwd2'); await t.run(100);
        t.h.press('pl:toggle'); await t.flush();
        t.car.takeRoute('car_holds_sound', true); await t.run(2000);
        t.c.hold = null; t.c.go(); await t.run(1000);
        assert.deepStrictEqual([t.c.state, t.m().routePaused], ['Paused', false]);
    });
    test('the player hangs when the call begins: the pause is repeated, no sound comes back, also after a rebuffer', {}, async t => {
        const pause = t.c.pause;
        t.c.pause = () => new Promise((res, rej) => t.h.clk.timers.setTimeout(() => rej(perr('ETIMEDOUT')), 5000));
        t.car.takeRoute('car_holds_sound', true);
        await t.until(() => t.m().routePaused, 4000, 'the call is seen');
        await t.run(3000); t.car.giveBack();
        t.c.set('Buffering'); await t.run(200); t.c.set('Playing');
        assert.strictEqual(await heard(t, 5000), 0);
        t.c.pause = pause;
        assert.strictEqual(await heard(t, 10000), 0);
        assert.deepStrictEqual([t.c.state, t.m().routePaused, t.m().movingPaused], ['Paused', true, false]);
        t.h.press('pl:toggle'); await t.sounds('«Пуск»');
    });
    test('after a call another track opens paused and says what to do', {}, async t => {
        t.car.takeRoute('car_holds_sound'); await t.until(() => t.c.state === 'Paused', 5000, 'paused');
        t.car.giveBack();
        t.h.press('pl:audio'); t.h.press('pl:track1'); await t.flush(); t.ready();
        assert.strictEqual(await heard(t, 5000), 0);
        assert.strictEqual(t.status(), 'Нажмите «Пуск», чтобы продолжить');
        t.h.press('pl:toggle'); await t.sounds('«Пуск»');
    });
});

describe('«Пуск», then the car starts and stops before a slow player has carried it out', () => {
    [500, 3000, 12000].forEach(ms => ['late', 'late, no answer', 'refused'].forEach(how => test(how + ', driving for ' + ms + ' ms: silent until the next «Пуск»', {}, async t => {
        t.h.press('pl:toggle'); await t.run(500);
        const play = t.c.play, pause = t.c.pause, T = t.h.clk.timers, at = t.h.clk.now() + 4000;
        // one connection: what is sent after the play waits behind it
        const inTurn = fn => () => new Promise((res, rej) => T.setTimeout(() => fn().then(how === 'late, no answer' && fn === play ? () => rej(perr('ETIMEDOUT')) : res, rej), Math.max(0, at - t.h.clk.now())));
        t.c.play = how === 'refused' ? () => new Promise((res, rej) => T.setTimeout(() => rej(perr('bad_state')), 4000)) : inTurn(play);
        t.c.pause = inTurn(pause);
        t.h.press('pl:toggle'); await t.run(100);
        t.h.gate.set(false);
        let n = 0;
        const watch = () => { if (t.heard() !== null) n += STEP; };
        await t.run(ms, watch); t.h.gate.set(true); await t.run(15000, watch);
        assert.deepStrictEqual([n, t.c.state, t.m().movingPaused, t.m().pausing], [0, 'Paused', true, false]);
        t.c.play = play; t.c.pause = pause;
        t.h.press('pl:toggle'); await t.sounds('«Пуск»');
    })));
});

describe('the app ends', () => {
    ['shutdown', 'SIGTERM'].forEach(how => it(how + ' while a film sounds: PAUSE and disconnect leave at once' + (how === 'SIGTERM' ? ', then the signal goes on' : ''), () => {
        const clk = fakeClock(), kit = fakeKitCtx(), proc = new EventEmitter(), done = [];
        kit.ctx.app = new EventEmitter();
        proc.pid = 1; proc.kill = (pid, sig) => done.push(sig);
        const r = cinedrive.start(kit.ctx, { process: proc }, { link: new FakeLink({}), timers: clk.timers, now: clk.now, env: {}, gate: fakeGate(true), connectCore: () => new Promise(() => {}), platform: { createDriveLock: lo => driveLock.create(lo) } });
        const sig = createEmuMediaPlayer(Object.assign({ now: clk.now, lengthOf: () => 60000, pauseIgnored: true }, clk.timers));
        const a = r.app.mediaAudio = createMguMediaAudio(Object.assign({ signals: sig, monoMs: clk.now }, clk.timers));
        return a.reconnect().then(() => a.playFile('/run/cinedrive-media/s1/a-1.aac', { fileId: 1, lenMs: 60000 })).then(async () => {
            for (let i = 0; i < 40; i++) { clk.advance(STEP); await new Promise(res => setImmediate(res)); }
            assert.ok(sig.heard());
            (how === 'shutdown' ? kit.ctx.app : proc).emit(how);
            for (let i = 0; i < 4; i++) await new Promise(res => setImmediate(res));
            assert.ok(sig.car.calls.indexOf('sendButtonEvent:PAUSE/PRESS') >= 0);
            assert.deepStrictEqual([sig.heard(), sig.car.connections, done], [null, [], []]);
            clk.advance(200);
            assert.deepStrictEqual(done, how === 'SIGTERM' ? ['SIGTERM'] : []);
            r.host.detach();
        });
    }));
});
