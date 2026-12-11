// SPDX-License-Identifier: MIT
'use strict';
// Film sound state machine (media_audio_bridge.js): the real bridge and the real adapter between a FAKE film
// player and the emulated MediaPlayer, on a manual clock (50 ms steps).
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { createMguMediaAudio } = require('../media_audio_mgu');
const { bindAudioToPlayer } = require('../media_audio_bridge');
const { createEmuMediaPlayer } = require('../emu_media_player');
const { createFakeFilmPlayer, perr } = require('./fake_film_player');
const { redactString } = require('../../log/redact');
const { fakeClock, flushAll } = require('./fake_platform');

const STEP = 50;
/** Every MediaPlayer call takes ms there and back; playFile acts at once but its answer comes after replyMs. */
function slowCalls(sig, clock, ms, replyMs) {
    const wait = (t, v) => new Promise(res => clock.setTimeout(() => res(v), t)), call = sig.call, proxy = sig.proxy;
    sig.call = (px, m, p) => (px.kind !== 'mp' ? call(px, m, p) : wait(ms / 2).then(() => { const r = call(px, m, p); return wait(m === 'playFile' && replyMs ? replyMs : ms / 2).then(() => r); }));
    sig.proxy = (i, n) => proxy(i, n).then(px => {
        if (px.kind !== 'mp' || px.slow) return px;
        const get = px.getValue;
        px.slow = true;
        px.getValue = f => wait(ms / 2).then(() => get(f)).then(v => wait(ms / 2, v));
        return px;
    });
}
/** film: options of the FAKE film player; car: switches of the emulated MediaPlayer. */
function rig(film, car, step) {
    const STEP = step || 50;
    const clock = fakeClock();
    const player = createFakeFilmPlayer(clock, film);
    const sig = createEmuMediaPlayer(Object.assign({ lengthOf: player.lengthOf }, clock, car || {}));
    const audio = createMguMediaAudio(Object.assign({ signals: sig, monoMs: clock.now }, clock));
    const r = {
        clock: clock, player: player, sig: sig, audio: audio, sounds: [], lost: [], errors: [], log: [],
        heardMs: 0, silentMax: 0, silent: 0, back: 0, worst: 0, off: null,
        bind(previous) {
            r.b = bindAudioToPlayer(audio, player, { onError: e => r.errors.push(e.code), onRouteLost: x => r.lost.push(x), onSound: s => r.sounds.push(s.state),
                log: { info: m => r.log.push(m), warn: m => r.log.push(m) }, previous: previous });
            return r.b;
        },
        /** film time heard now, or null */
        heard() { const h = sig.heard(); return h ? player.files[Number(/a-(\d+)/.exec(h.path)[1])].startMs + h.ms : null; },
        async go(ms, each) {
            let top = player.pos();
            for (let t = 0; t < ms; t += STEP) {
                clock.advance(STEP);
                await flushAll(2);
                const h = r.heard(), pos = player.pos();
                r.back = Math.max(r.back, top - pos); top = pos;
                if (h !== null) { r.heardMs += STEP; r.silent = 0; r.off = Math.round(h - pos); r.worst = Math.max(r.worst, Math.abs(r.off)); } else { r.silent += STEP; r.silentMax = Math.max(r.silentMax, r.silent); }
                if (each) each(t);
            }
        },
        calls: re => sig.car.calls.filter(c => re.test(c)),
        resetMeter() { r.heardMs = 0; r.silent = 0; r.silentMax = 0; r.worst = 0; r.back = 0; },
        st: () => r.b.snapshot().stats
    };
    r.bind();
    return r;
}

describe('sound bridge: start and rotation', () => {
    it('no connect before Playing; then connect, a finished cut, playFile; picture and sound together; never setTime', async () => {
        const r = rig();
        r.player.set('Resolving'); r.player.set('Buffering');
        await r.go(1000);
        assert.deepStrictEqual(r.calls(/^connect/), []);
        r.player.seek(600000);
        await r.go(3000);
        assert.strictEqual(r.player.cuts.length, 1);
        assert.deepStrictEqual(r.calls(/^(connect|playFile)/), ['connect', 'playFile:' + r.player.cuts[0].path]);
        assert.ok(Math.abs(r.off) <= 120, 'sound - picture ' + r.off);
        assert.ok(r.player.clocks.length > 4 && r.player.replies.every(x => x.applied));
        assert.strictEqual(r.b.snapshot().state, 'playing');
        assert.deepStrictEqual(r.sounds, ['starting', 'playing']);
        assert.deepStrictEqual(r.calls(/^setTime/), []);
        r.player.emit('audioFile', { fileId: 99, path: '/run/cinedrive-media/s1/a-99.aac', startMs: 0 });
        await r.go(500);
        assert.strictEqual(r.calls(/^playFile/).length, 1, 'events of an old player are ignored');
    });
    it('10 minutes with a 90 s lead: at most 8 rotations, no file runs out, short gaps, the picture never goes back', async () => {
        const r = rig();
        r.player.start(0);
        await r.go(3000);
        r.resetMeter();
        await r.go(600000);
        assert.ok(r.st().rot >= 6 && r.st().rot <= 8, r.st().rot + ' rotations');
        assert.deepStrictEqual(r.sig.car.ends, [], 'the MediaPlayer never reached a file end');
        assert.strictEqual(r.calls(/^connect/).length, 1);
        assert.ok(r.silentMax <= 100 && r.back <= 120 && r.worst <= 200, 'gap ' + r.silentMax + ', back ' + r.back + ', off ' + r.worst);
        assert.ok(r.heardMs >= 599000, r.heardMs);
    });
    it('a 10 s lead that grows; slow starts are learned (aheadMs)', async () => {
        const t0 = Date.now();
        const r = rig({}, { startDelay: 600 });
        let lead = 10000;
        r.player.opts.lead = () => lead;
        r.player.start(0);
        await r.go(120000, () => { lead = Math.min(90000, lead + STEP); });
        assert.deepStrictEqual(r.sig.car.ends, []);
        assert.ok(r.st().rot >= 2 && r.st().rot <= 8, r.st().rot);
        assert.ok(r.b.snapshot().aheadMs.rot > 400, JSON.stringify(r.b.snapshot().aheadMs));
        assert.ok(r.back <= 450, 'back ' + r.back);
        assert.ok(Date.now() - t0 < 20000);
    });
    it('a lead stuck at 5 s: the film rebuffers, no rotation storm', async () => {
        const r = rig({ lead: 5000 });
        r.player.start(0);
        await r.go(8000);
        assert.strictEqual(r.player.state, 'Buffering');
        assert.deepStrictEqual([r.st().rebuf, r.st().rot, r.st().opens], [1, 0, 1]);
        r.player.opts.lead = 60000;
        r.player.set('Playing');
        await r.go(5000);
        assert.ok(r.heard() !== null);
    });
    it('the picture has enough, only the sound is short: the film goes on, a hole, then sound again', async () => {
        const r = rig({ lead: 5000, videoLead: 60000 });
        r.player.start(0);
        await r.go(4500);
        r.player.opts.lead = 500;
        await r.go(12000);
        assert.strictEqual(r.player.state, 'Playing');
        assert.strictEqual(r.heard(), null);
        assert.ok(r.st().holes >= 1 && r.st().recov === 0, JSON.stringify(r.st()));
        assert.ok(r.calls(/^connect/).length <= 2, 'no reconnect per question');
        r.player.opts.lead = 40000;
        await r.go(5000);
        assert.ok(r.heard() !== null && Math.abs(r.off) <= 200);
        assert.ok(r.sounds.indexOf('recovering') < 0);
    });
    [['30 % low', n => n * 0.7, 12], ['1200 ms', () => 1200, 8]].forEach(x => {
        it('a wrong MediaPlayer total (' + x[0] + '): no rotation storm, sound goes on', async () => {
            const r = rig({}, { totalWrong: x[1] });
            r.player.start(0);
            await r.go(600000);
            assert.ok(r.st().rot <= x[2] && r.st().cold === 1, JSON.stringify(r.st()));
            assert.ok(r.silentMax <= 1500);
        });
    });
    it('the last file of the film ends by itself: no stall, no new start; Ended releases', async () => {
        const r = rig({ duration: 20000 });
        r.player.start(8000);
        await r.go(15000);
        assert.deepStrictEqual([r.st().opens, r.st().stalls, r.st().recov, r.st().holes], [1, 0, 0, 0]);
        assert.ok(r.player.cuts[0].final);
        r.player.set('Ended');
        await r.go(500);
        assert.deepStrictEqual(r.sig.car.connections, []);
    });
    it('no audio track / the sound ends before the picture: silent, no notice, no route kept', async () => {
        let r = rig({ noTrack: true });
        r.player.start(0);
        await r.go(5000);
        assert.deepStrictEqual([r.sounds.slice(-1)[0], r.sig.car.connections.length, r.st().opens], ['none', 0, 0]);
        r = rig();
        r.player.set('Resolving');
        r.player.emit('info', { audio: [] });
        r.player.start(0);
        await r.go(1000);
        assert.deepStrictEqual(r.calls(/^connect/), [], 'info says no track: the radio is left alone');
        r = rig({ audioEnd: 10000 });
        r.player.start(20000);
        await r.go(3000);
        assert.deepStrictEqual([r.sounds.slice(-1)[0], r.sig.car.connections.length], ['none', 0]);
    });
});

describe('sound bridge: seek, pause, leaving', () => {
    it('seek both ways: quiet, a fresh route, sound at the new place', async () => {
        const r = rig();
        r.player.start(100000);
        await r.go(3000);
        for (const to of [400000, 5000]) {
            r.player.seek(to);
            r.resetMeter();
            await r.go(3000);
            assert.ok(Math.abs(r.heard() - r.player.pos()) <= 120 && r.silentMax <= 1500, to + ': ' + r.heard() + ' / ' + r.player.pos());
            assert.ok(r.player.pos() >= to + 2500 && r.back <= 250);
        }
        assert.strictEqual(r.calls(/^connect/).length, 3);
        assert.strictEqual(r.sig.car.connections.length, 1);
    });
    it('a double seek during the connect: one sound, at the last place', async () => {
        const r = rig({}, { connectDelay: 800 });
        r.player.start(0);
        await r.go(300); r.player.seek(50000);
        await r.go(300); r.player.seek(90000);
        await r.go(5000);
        assert.ok(Math.abs(r.heard() - r.player.pos()) <= 120);
        assert.strictEqual(r.sig.car.opened.length, 1);
        assert.deepStrictEqual(r.errors, []);
    });
    it('pause during the connect (the car starts to move in «Пауза»): no file is ever opened, the route goes', async () => {
        const r = rig({}, { connectDelay: 800 });
        r.player.start(0);
        await r.go(300);
        r.player.pause();
        await r.go(5000);
        assert.deepStrictEqual([r.sig.car.opened.length, r.sig.car.connections.length], [0, 0]);
        assert.deepStrictEqual(r.errors, []);
    });
    it('pause while playFile or the start is under way: silent, and it stays silent', async () => {
        for (let at = 0; at <= 700; at += 50) {
            const r = rig({}, { startDelay: 400 });
            r.player.start(0);
            await r.go(at);
            r.player.pause();
            await r.go(2500);
            r.resetMeter();
            await r.go(5000);
            assert.strictEqual(r.heardMs, 0, 'paused after ' + at);
        }
    });
    [{}, { pauseIgnored: true }, { pauseIgnored: true, stopIgnored: true }, { pauseTakesRouteMs: 10000 }].forEach(sw => {
        it('pause 30 s and resume, car ' + JSON.stringify(sw) + ': silent within 2.5 s, sound back in sync', async () => {
            const r = rig({}, sw);
            r.player.start(0);
            await r.go(5000);
            r.player.pause();
            await r.go(2500);
            r.resetMeter();
            await r.go(27500);
            assert.strictEqual(r.heardMs, 0);
            r.player.set('Playing');
            await r.go(3000);
            assert.ok(r.heard() !== null && Math.abs(r.off) <= 120, r.off);
            assert.deepStrictEqual(r.lost, []);
        });
    });
    [{ pauseIgnored: true }, { pauseIgnored: true, stopIgnored: true }].forEach(sw => {
        it('states that follow each other, car ' + JSON.stringify(sw) + ': the second quiet() does not call off the silence', async () => {
            const paths = [['Buffering', 'Paused'], ['Seeking', 'Buffering'], ['Seeking', 'Paused'], ['Paused', 'Playing', 'Paused'], ['Seeking', 'Buffering', 'Playing', 'Paused']];
            for (const way of paths) {
                for (const gap of [0, 50, 100, 400, 700, 1000]) {
                    if (way.indexOf('Playing') > 0 && gap > 50) continue;        // there the sound really starts again
                    const r = rig({}, sw);
                    r.player.start(0);
                    await r.go(5000);
                    let left = 2500;
                    for (const s of way) { r.player.set(s); await r.go(gap); left -= gap; }
                    await r.go(Math.max(0, left));
                    r.resetMeter();
                    await r.go(15000);
                    assert.strictEqual(r.heardMs, 0, way.join('>') + ' every ' + gap + ' ms');
                }
            }
        });
    });
    [6000, 1e9].forEach(reply => {
        it('playFile plays but answers ' + (reply > 1e6 ? 'never' : 'after ' + reply + ' ms') + ': pause at the start, pause in a rotation and unbind() are silent within 2.5 s', async () => {
            for (const what of ['start', 'rotation', 'unbind']) {
                const r = rig({ lead: 30000 });
                slowCalls(r.sig, r.clock, 0, reply);
                r.player.start(0);
                await r.go(1000);
                assert.ok(r.heard() !== null);
                if (what === 'rotation') while (!r.st().rot) await r.go(STEP);
                if (what === 'unbind') r.b.unbind(); else r.player.pause();
                await r.go(2500);
                r.resetMeter();
                await r.go(15000);
                assert.strictEqual(r.heardMs, 0, what);
                if (what === 'unbind') continue;
                r.player.set('Playing');
                await r.go(1500);
                assert.ok(r.heard() !== null, 'the next start does not wait for the old answer');
                await r.go(14000);
                assert.deepStrictEqual([r.st().recov, r.heard() !== null], [0, true], 'playing without an answer is playing');
            }
        });
    });
    it('unbind() always releases the route, also during a start; the next film on the same adapter connects again', async () => {
        for (const ms of [0, 100, 300, 5000]) {
            const r = rig({}, { connectDelay: 200 });
            r.player.start(0);
            await r.go(ms);
            r.b.unbind(); r.b.unbind();
            ['state', 'info'].forEach(k => assert.strictEqual(r.player.listenerCount(k), 0));
            assert.strictEqual(r.audio.listenerCount('clock'), 0);
            r.player.state = 'Idle';
            r.bind();                                  // at once, the release still under way
            await r.go(2000);
            assert.deepStrictEqual(r.sig.car.connections, [], 'after ' + ms);
            r.player.start(0);
            await r.go(3000);
            assert.ok(r.heard() !== null);
        }
    });
});

describe('sound bridge: hold (driving in «Пауза»)', () => {
    it('silent at once at every moment of a start, a seek and a file change, though the player goes on playing; then sound again', async () => {
        for (const what of ['start', 'seek', 'rotation']) {
            for (let at = 0; at <= 1500; at += 150) {
                const r = rig({ lead: 15000 }, { startDelay: 300, connectDelay: 100 });
                r.player.start(0);
                if (what !== 'start') await r.go(5000);
                if (what === 'seek') r.player.seek(60000);
                if (what === 'rotation') while (!r.st().rot) await r.go(STEP);
                await r.go(at);
                r.b.hold(true);
                r.resetMeter();
                await r.go(10000);
                assert.deepStrictEqual([r.player.state, r.heardMs], ['Playing', 0], what + ' ' + at);
                r.player.seek(90000); r.player.set('Buffering'); r.player.set('Playing');
                await r.go(3000);
                assert.strictEqual(r.heardMs, 0, 'no state starts it');
                r.b.hold(false);
                await r.go(3000);
                assert.ok(r.heard() !== null && Math.abs(r.off) <= 400, what + ' ' + at + ': ' + r.off);
                assert.deepStrictEqual(r.errors, []);
            }
        }
    });
    it('a call while the player hangs: the film does not come back when the call ends', async () => {
        const r = rig({}, { pauseIgnored: true });
        r.player.pause = () => new Promise(() => {});
        r.player.start(0);
        await r.go(4000);
        r.sig.takeRoute('car_holds_sound');
        await r.go(20000);
        r.sig.giveBack();
        r.resetMeter();
        await r.go(20000);
        assert.deepStrictEqual([r.player.state, r.heardMs, r.lost], ['Playing', 0, ['car_holds_sound']]);
    });
});

describe('sound bridge: the MediaPlayer misbehaves', () => {
    [['plays 2.1 s and stops, every time', { freezeAt: 2100 }], ['never starts', { neverStarts: true }], ['refuses every file', { refuse: 'NOT_SUPPORTED' }]].forEach(x => {
        it(x[0] + ': three fresh starts after 0, 3 and 10 s, then «Без звука»; the picture never waits', async () => {
            const r = rig({ naiveClock: true }, x[1]);
            r.player.start(0);
            await r.go(60000);
            assert.deepStrictEqual([r.st().cold, r.st().recov], [4, 3]);
            assert.strictEqual(r.b.snapshot().state, 'failed');
            assert.ok(r.sounds.indexOf('recovering') > 0 && r.sounds.slice(-1)[0] === 'failed', r.sounds.join());
            assert.strictEqual(r.player.paused, 0);
            assert.ok(r.player.pos() >= 58500 && r.back <= 300, 'position ' + r.player.pos() + ', back ' + r.back);
            assert.deepStrictEqual(r.sig.car.connections, [], 'the route is given back');
            const n = r.player.clocks.length, c = r.calls(/^connect/).length;
            r.player.set('Buffering'); r.player.set('Playing');
            await r.go(5000);
            assert.strictEqual(r.calls(/^connect/).length, c, 'buffering is no reason to try again');
            assert.strictEqual(r.player.clocks.length, n);
            r.sig.car.sw.freezeAt = null; r.sig.car.sw.neverStarts = false; r.sig.car.sw.refuse = null;
            r.player.seek(100000);
            await r.go(3000);
            assert.ok(r.heard() !== null, 'a seek tries again');
            assert.strictEqual(r.sounds.slice(-1)[0], 'playing');
        });
    });
    it('a rotation that does not start: a fresh route right away, sound back; healthy sound resets the counter', async () => {
        const r = rig({ lead: 15000 });
        r.player.start(0);
        await r.go(5000);
        r.sig.car.sw.neverStarts = true;
        while (!r.st().rot) await r.go(STEP);
        r.sig.car.sw.neverStarts = false;
        await r.go(6000);
        assert.deepStrictEqual([r.st().rotFail, r.st().cold, r.b.snapshot().attempts], [1, 2, 1]);
        assert.ok(r.heard() !== null);
        await r.go(25000);
        assert.strictEqual(r.b.snapshot().attempts, 0);
    });
    it('a slow MediaPlayer clock: held back at most 1.5 s per file, the sound is cut again, and after two files ticks stop for the session', async () => {
        const r = rig({}, { slow: 0.5 });
        r.player.start(0);
        await r.go(120000);
        assert.ok(r.player.pos() >= 117000, 'position ' + r.player.pos());
        assert.ok(r.st().rot >= 2 && r.st().rot <= 6 && r.st().back <= 3000, JSON.stringify(r.st()));
        const n = r.player.clocks.length;
        await r.go(5000);
        assert.strictEqual(r.player.clocks.length, n);
        r.player.seek(300000);
        await r.go(5000);
        assert.strictEqual(r.player.clocks.length, n, 'not again after a seek');
        r.player.set('Idle'); r.player.start(0);
        await r.go(3000);
        assert.ok(r.player.clocks.length > n, 'a new film gets a new chance');
    });
    it('an elapsed that runs 10 % fast while the sound is right: the film is pulled ahead for two files at most, then in sync', async () => {
        const r = rig();
        const call = r.sig.proxy, fast = v => ({ elapsed: Math.round(v.elapsed * 1.1), total: v.total }), on = r.sig.on;
        r.sig.on = (px, name, fn) => on(px, name, name === 'currentItemTime' ? v => fn(fast(v)) : fn);
        r.sig.proxy = (i, k) => call(i, k).then(px => (px.kind === 'mp' ? Object.assign({}, px, { getValue: f => px.getValue(f).then(v => (f === 'currentItemTime' ? fast(v) : v)) }) : px));
        r.player.start(0);
        await r.go(60000);
        assert.ok(r.player.pos() <= 60000 + 3200, 'position ' + r.player.pos());
        r.resetMeter();
        await r.go(120000);
        assert.ok(r.worst <= 250, 'sound - picture ' + r.worst + ' ' + JSON.stringify(r.st()));
    });
    [[60, 900], [60, 1500], [120, 900], [300, 350]].forEach(x => {
        it('no events, getter calls of ' + x[0] + ' ms and a start delay of ' + x[1] + ' ms: measured all the same, in sync from the second file on', async () => {
            const r = rig({}, { eventsOff: true, startDelay: x[1] }, 5);
            slowCalls(r.sig, r.clock, x[0]);
            r.player.start(0);
            await r.go(15000);
            r.player.seek(100000);
            await r.go(6000);
            r.resetMeter();
            await r.go(15000);
            assert.ok(r.worst <= 150 && r.back === 0, 'sound - picture ' + r.worst + ', back ' + r.back + ' ' + JSON.stringify(r.b.snapshot()));
        });
    });
    it('a short hole in the sound: sound again soon after it, without events too', async () => {
        for (const eventsOff of [false, true]) {
            const r = rig({}, { eventsOff: eventsOff });
            r.player.opts.hole = [20000, 21000];
            r.player.start(0);
            await r.go(15000);
            r.resetMeter();
            await r.go(15000);
            assert.ok(r.silentMax >= 900 && r.silentMax <= 2000, 'silent ' + r.silentMax);
            assert.deepStrictEqual([r.st().holes, r.st().recov, r.heard() !== null], [1, 0, true]);
        }
    });
    it('another source chosen, or a call: the film pauses, once; play takes a fresh route', async () => {
        for (const reason of ['connection_gone', 'car_holds_sound']) {
            const r = rig();
            r.player.start(0);
            await r.go(4000);
            r.sig.takeRoute(reason);
            await r.go(6000);
            assert.deepStrictEqual([r.player.paused, r.lost], [1, [reason]]);
            assert.strictEqual(r.st().recov, 0);
            r.player.set('Playing');
            await r.go(3000);
            assert.ok(r.heard() !== null);
        }
    });
    it('another source chosen just as a rotation starts: still a pause, not a recovery that takes the sound back', async () => {
        const r = rig({ lead: 15000 });
        r.player.start(0);
        while (!r.st().rot) await r.go(STEP);
        r.sig.takeRoute('connection_gone');
        await r.go(8000);
        assert.deepStrictEqual([r.player.paused, r.lost, r.st().recov], [1, ['connection_gone'], 0]);
    });
    it('a total of 0 or 1 with a running clock is playback; a 1.5 s start delay is learned from the first start', async () => {
        for (const total of [0, 1]) {
            const r = rig({}, { totalWrong: () => total });
            r.player.start(0);
            await r.go(10000);
            assert.deepStrictEqual([r.st().recov, r.b.snapshot().state], [0, 'playing']);
        }
        const r = rig({}, { startDelay: 1500, eventsOff: true });
        r.player.start(0);
        await r.go(12000);
        r.resetMeter();
        await r.go(5000);
        assert.ok(r.worst <= 200 && r.st().rot === 1, 'sound - picture ' + r.worst + ', ' + JSON.stringify(r.st()));
    });
    it('the route goes while our sound had failed: recovery, the film is not paused', async () => {
        const r = rig({}, { neverStarts: true });
        r.player.start(0);
        await r.go(1500);
        r.sig.car.sw.neverStarts = false;
        r.sig.takeRoute('connection_gone');
        await r.go(8000);
        assert.deepStrictEqual([r.player.paused, r.lost], [0, []]);
        assert.ok(r.heard() !== null);
    });
    it('connect refused: recovery, then the notice; an old player without audioCut: the notice at once', async () => {
        let r = rig({}, { connectReply: { amError: 'E_NOT_POSSIBLE' } });
        r.player.start(0);
        await r.go(60000);
        assert.strictEqual(r.sounds.slice(-1)[0], 'failed');
        assert.deepStrictEqual(r.errors, ['audio_connect_refused', 'audio_connect_refused', 'audio_connect_refused', 'audio_connect_refused']);
        r = rig({ cutError: perr('unknown_cmd') });
        r.player.start(0);
        await r.go(2000);
        assert.deepStrictEqual([r.sounds.slice(-1)[0], r.st().recov, r.player.paused, r.sig.car.connections.length], ['failed', 0, 0, 0]);
    });
});

describe('sound bridge: facts for a report', () => {
    it('one line per file and a summary last, within the report limits, no path, unchanged by redaction; the previous session is kept', async () => {
        const r = rig({ lead: 12000 });
        r.player.start(0);
        await r.go(200000);
        const l = r.b.summaryLines();
        assert.strictEqual(l.length, 13, 'the last 12 files + the summary');
        assert.ok(/^sound: state=playing opens=\d+ cold=1 rot=\d+ /.test(l[12]), l[12]);
        assert.ok(/^snd a-\d+ rot len=\d+ lead=\d+ size=1K reply=OK first=\d+ms gap=-?\d+ms sync=-?\d+ms total=\d+ last=\d+\/\d+ mp=\w* ?-?.*end=rotated$/.test(l[3]), l[3]);
        r.player.set('Idle');
        r.player.start(0);
        await r.go(3000);
        const two = r.b.summaryLines();
        assert.strictEqual(two.length, 13 + 2);
        r.b.unbind();
        const b2 = r.bind(r.b.sessionLines());
        assert.strictEqual(b2.summaryLines().length, 2, 'the next screen gets the last session');
        two.forEach(x => { assert.ok(x.length <= 400 && x.indexOf('/run') < 0 && x.indexOf('://') < 0, x); assert.strictEqual(redactString(x), x); });
        assert.ok(r.log.length < 60 && r.log.every(m => m.indexOf('/run') < 0), r.log.length + ' log lines');
    });
});

describe('sound bridge: quiet switch (player cap audio_quiet)', () => {
    // FAKE film silence: 1.2 s every 7 s
    const SPANS = [];
    for (let t = 3000; t < 700000; t += 7000) SPANS.push([t, t + 1200]);
    /** Records every playFile with its time; the silences heard after the first start, as film times. */
    function quietRig(film, car) {
        const r = rig(Object.assign({ quietCap: true, quiet: SPANS }, film), Object.assign({ startDelay: 500 }, car || {}));
        r.pf = [];
        const pf = r.audio.playFile;
        r.audio.playFile = function (path, o) { r.pf.push({ id: o.fileId, at: r.clock.now() }); return pf.apply(r.audio, arguments); };
        r.gaps = [];
        let gap = null;
        r.watch = () => {
            const pos = r.player.pos();
            if (r.heard() === null) { if (gap) gap[1] = pos; else gap = [pos, pos]; } else if (gap) { r.gaps.push(gap); gap = null; }
        };
        return r;
    }
    const inSpan = (g, tol) => SPANS.some(z => g[0] >= z[0] - tol && g[1] <= z[1] + tol);
    it('10 minutes: every switch at its due time and inside a silence, one switch per file, no file runs out', async () => {
        const r = quietRig();
        r.player.start(0);
        await r.go(3000);
        r.gaps = [];
        r.resetMeter();                                 // the cold start's first delay is learned there, as before
        await r.go(600000, r.watch);
        const st = r.st();
        assert.ok(st.rot >= 6 && st.rot <= 9 && st.quiet === st.rot && st.quietFail === 0, JSON.stringify(st));
        assert.deepStrictEqual(r.sig.car.ends, [], 'the MediaPlayer never reached a file end');
        assert.ok(r.gaps.length >= st.rot && r.gaps.every(g => inSpan(g, 60)), 'silences outside the quiet places: ' + JSON.stringify(r.gaps.filter(g => !inSpan(g, 60))));
        // playFile at switchDueMonoMs (one 50 ms step of the manual clock), each cut played once
        r.pf.slice(1).forEach(x => {
            const c = r.player.cuts.filter(k => k.fileId === x.id)[0];
            assert.ok(c.holeMs > 0 && x.at - c.switchDueMonoMs >= 0 && x.at - c.switchDueMonoMs <= STEP, JSON.stringify([x, c]));
        });
        const due = r.player.cuts.filter(c => !(c.switchDueMonoMs > r.clock.now()));       // not the one still waiting
        assert.deepStrictEqual(r.pf.map(x => x.id), due.map(c => c.fileId), 'every cut played once, in order');
        assert.ok(r.player.cuts.length - due.length <= 1);
        assert.ok(r.player.cuts.slice(1).every(c => c.quietToMs - c.quietFromMs >= 0 && c.quietFromMs > c.posMs), 'ranges ahead of the position');
        // the start delay is learned as before (measured(): c.due is the new file's dueMonoMs)
        assert.ok(Math.abs(r.b.snapshot().aheadMs.rot - 540) < 150, JSON.stringify(r.b.snapshot().aheadMs));
        assert.ok(r.worst <= 200 && r.back <= 150, 'off ' + r.worst + ', back ' + r.back);
        const lines = r.b.summaryLines();
        assert.ok(lines.some(l => / rot .* quiet=-60dB move=-\d+ms$/.test(l)), lines.join('\n'));
        assert.ok(lines.some(l => / quiet=\d+\/0 /.test(l)), lines.join('\n'));
    });
    it('a player without the cap: no quiet asks, rotation as before', async () => {
        const r = quietRig({ quietCap: false });
        r.player.start(0);
        await r.go(200000);
        assert.ok(r.st().rot >= 2 && r.st().quiet === 0, JSON.stringify(r.st()));
        assert.ok(r.player.cuts.every(c => c.holeMs === undefined), 'no quiet arguments');
        assert.deepStrictEqual(r.sig.car.ends, []);
    });
    it('no quiet place (the player falls back to the plain cut): played at once, no second switch for that file', async () => {
        const r = quietRig({ quietWhy: 'decode' });
        r.player.start(0);
        await r.go(300000);
        const st = r.st();
        assert.ok(st.rot >= 3 && st.quiet === 0 && st.quietFail === st.rot, JSON.stringify(st));
        assert.ok(r.player.cuts.slice(1).every(c => c.holeMs > 0 && c.quietWhy === 'decode'), 'every rotation asked once with a range');
        assert.deepStrictEqual(r.pf.map(x => x.id), r.player.cuts.map(c => c.fileId), 'each cut played once, at once');
        r.pf.slice(1).forEach(x => { const c = r.player.cuts.filter(k => k.fileId === x.id)[0]; assert.ok(x.at - c.at <= STEP, JSON.stringify([x, c])); });
        assert.deepStrictEqual(r.sig.car.ends, []);
    });
    it('a quiet ask refused (short_audio): ROTATE at 2.5 s / 1.2 s as before, once', async () => {
        const r = quietRig({ quietError: perr('short_audio') });
        r.player.start(0);
        await r.go(300000);
        const st = r.st();
        assert.ok(st.rot >= 3 && st.quiet === 0 && st.quietFail >= st.rot, JSON.stringify(st));
        const plain = r.player.cuts.slice(1);
        assert.ok(plain.every(c => c.holeMs === undefined), 'the cuts that were played are plain ones');
        assert.deepStrictEqual(r.pf.map(x => x.id), r.player.cuts.map(c => c.fileId));
        assert.deepStrictEqual(r.sig.car.ends, []);
    });
    it('a short lead (20 s): the quiet cut would be shorter than 30 s, so ROTATE as before and no more switches', async () => {
        const counts = [];
        for (const cap of [false, true]) {
            const r = quietRig({ quietCap: cap, lead: 20000 });
            r.player.start(0);
            await r.go(200000);
            counts.push(r.st().rot);
            if (cap) assert.ok(r.st().quiet === 0 && r.st().quietFail >= r.st().rot && r.player.cuts.slice(1).every(c => c.holeMs === undefined), JSON.stringify(r.st()));
            assert.deepStrictEqual(r.sig.car.ends, []);
        }
        assert.strictEqual(counts[1], counts[0], 'rotations without / with the cap: ' + counts);
    });
    async function untilPending(r) {
        for (let i = 0; i < 4000; i++) {
            await r.go(STEP);
            const c = r.player.cuts[r.player.cuts.length - 1];
            if (c && c.switchDueMonoMs > r.clock.now() + 1000 && !r.pf.some(x => x.id === c.fileId)) return c;
        }
        throw new Error('no quiet switch waiting');
    }
    ['seek', 'pause', 'Buffering'].forEach(what => {
        it(what + ' while a quiet switch waits: it never happens; later sound is right', async () => {
            const r = quietRig();
            r.player.start(0);
            const c = await untilPending(r);
            if (what === 'seek') r.player.seek(300000);
            else if (what === 'pause') r.player.pause();
            else r.player.set('Buffering');
            await r.go(c.switchDueMonoMs - r.clock.now() + 2000);
            assert.ok(!r.pf.some(x => x.id === c.fileId), 'the waiting file was never played');
            if (what === 'pause') { assert.strictEqual(r.heard(), null); r.player.set('Playing'); }
            if (what === 'Buffering') r.player.set('Playing');
            r.resetMeter();
            await r.go(5000);
            assert.ok(r.heard() !== null && Math.abs(r.off) <= 150, 'sound back in sync: ' + r.off);
            assert.ok(r.pf.length === new Set(r.pf.map(x => x.id)).size, 'no file played twice');
        });
    });
    it('unbind while a quiet switch waits: nothing is played after it', async () => {
        const r = quietRig();
        r.player.start(0);
        const c = await untilPending(r);
        const n = r.pf.length;
        r.b.unbind();
        await r.go(c.switchDueMonoMs - r.clock.now() + 2000);
        assert.strictEqual(r.pf.length, n);
        assert.deepStrictEqual(r.sig.car.connections, []);
    });
});

// Kept from apps/cinedrive/test/player_combined.test.js (0.1.6 screen tests, «seeking while a sound file change is
// running»): the 0.1.7 screen uses the PCM route, so the same cases run here on the kept cut bridge directly.
describe('sound bridge (kept cut route): seeking while a sound file change is running', () => {
    /** A rotation's audioCut is asked; its answer waits for r.answer(). */
    async function changing(r) {
        const cut = r.player.audioCut;
        r.answer = null;
        r.player.audioCut = a => { r.player.audioCut = cut; return new Promise((res, rej) => { const p = cut(a).then(v => { r.oldId = v.fileId; return v; }); r.answer = () => p.then(res, rej); }); };
        for (let i = 0; i < 1200 && !r.answer; i++) await r.go(STEP);
        assert.ok(r.answer, 'a file change');
        r.files = r.sig.car.opened.length;
    }
    [['+10 s', 10000], ['far ahead', 90 * 60000], ['far back', 60000]].forEach(x => it('a seek (' + x[0] + ') during the change: the old place is never opened, the sound follows the picture', async () => {
        const r = rig({ lead: 20000 });
        r.player.start(0);
        await r.go(3000);
        await changing(r);
        const to = x[1] === 10000 ? r.player.pos() + 10000 : x[1];
        r.player.seek(to);
        await flushAll(3);
        assert.strictEqual(r.heard(), null, 'silent while seeking');
        r.answer(); await r.go(3200);
        assert.ok(typeof r.oldId === 'number', 'the old place\'s file was made');
        assert.ok(!r.sig.car.opened.some(f => new RegExp('/a-' + r.oldId + '\\.aac$').test(f.path)), 'the late file of the old place is not played');
        assert.strictEqual(r.sig.car.opened.length, r.files + 1, 'one file: the new place');
        assert.ok(r.heard() !== null && Math.abs(r.heard() - r.player.pos()) <= 400, 'heard ' + r.heard() + ', picture ' + r.player.pos());
        assert.ok(Math.abs(r.player.pos() - to) < 5000);
    }));
    it('no seek after all (a cancelled drag): the change goes on without a gap', async () => {
        const r = rig({ lead: 20000 });
        r.player.start(0);
        await r.go(3000);
        await changing(r);
        r.answer();
        let gap = 0;
        await r.go(5000, () => { if (r.heard() === null) gap += STEP; });
        assert.ok(gap <= 200, 'without sound for ' + gap + ' ms');
        assert.strictEqual(r.sig.car.opened.length, r.files + 1);
        assert.ok(Math.abs(r.heard() - r.player.pos()) <= 400, 'the next file in sync');
    });
    it('quick seeks during a change end in one start at the last place', async () => {
        const r = rig({ lead: 20000 });
        r.player.start(0);
        await r.go(3000);
        await changing(r);
        const n = r.sig.car.opened.length, seeks = [];
        for (let i = 0; i < 6; i++) { const to = r.player.pos() + 30000; seeks.push(to); r.player.seek(to); await r.go(100); }
        r.answer();
        await r.go(4000);
        assert.ok(r.heard() !== null && Math.abs(r.heard() - r.player.pos()) <= 400, 'sound at the last place');
        assert.ok(r.player.pos() >= seeks[5] && r.player.pos() < seeks[5] + 5000);
        assert.strictEqual(r.sig.car.opened.length, n + 1);
    });
});
