// SPDX-License-Identifier: MIT
'use strict';
// 0.1.7 film sound (pcm_bridge.js): the real bridge and the real PCM route between a FAKE film player that speaks the
// frozen contract (fake_film_player.js: audioOut, carCard, the 'audioOut' event) and the EMULATED AudioManager +
// MediaPlayer, on a manual clock (50 ms steps). Desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { bindPcmToPlayer, PAUSE_RELEASE_MS } = require('../pcm_bridge');
const { createEmuPcmRoute } = require('../pcm_route_emu');
const { createFakeFilmPlayer } = require('./fake_film_player');
const { fakeClock, flushAll } = require('./fake_platform');

const STEP = 50;
/** film: options of the FAKE film player; o: {emu, failConnect, proc, wishes, offsets} */
function rig(film, o) {
    o = o || {};
    const clock = fakeClock();
    const player = createFakeFilmPlayer(clock, Object.assign({ timeEvents: true }, film || {}));
    const route = createEmuPcmRoute(Object.assign({ monoMs: clock.now, now: clock.now, emu: Object.assign({ lengthOf: () => 3600000 }, o.emu || {}), failConnect: o.failConnect }, clock));
    const r = {
        clock: clock, player: player, route: route, car: route.emu.car, sounds: [], lost: [], devices: [], errors: [], log: [], wish: o.wishes !== undefined ? o.wishes : true,
        proc: o.proc || { device: null, cardConflict: false },
        bind(previous) {
            r.b = bindPcmToPlayer(route, player, {
                onError: e => r.errors.push(e.code), onRouteLost: x => r.lost.push(x), onSound: s => r.sounds.push(s.state + (s.code ? ':' + s.code + (s.err !== undefined ? '/' + s.err : '') : '')),
                onDevice: d => r.devices.push(d), wishes: () => r.wish, proc: r.proc, offsets: o.offsets, previous: previous,
                log: { info: m => r.log.push(m), warn: m => r.log.push(m) }, timers: clock, monoMs: clock.now
            });
            return r.b;
        },
        async go(ms, each) { for (let t = 0; t < ms; t += STEP) { clock.advance(STEP); await flushAll(3); if (each) each(t); } },
        /** our AudioManager connections now: 'source->sink' */
        conns: () => route.emu.mineNow().map(c => c.sourceID + '->' + c.sinkID + (c.connectionState === 'CS_SUSPENDED' ? ' held' : '')),
        /** the film's sound reaches the speakers: the player writes and our route is connected */
        heard: () => player.pcmWriting() && route.emu.mineNow().some(c => !c.connectionState || c.connectionState === 'CS_CONNECTED'),
        cmds: () => player.pcm.cmds.slice(),
        last: () => r.sounds[r.sounds.length - 1]
    };
    r.bind();
    return r;
}
async function playing(r, ms) {
    r.player.start(0);
    await r.go(ms || 1500);
}

describe('pcm bridge: the device order', () => {
    it('media_sink first: route, audioOut on, the event; playing; the offset of the route is sent; onDevice', async () => {
        const r = rig({}, { offsets: { media_sink: 0, carlife: 0 } });
        await playing(r);
        assert.deepStrictEqual(r.conns(), ['901->1024']);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink']);
        assert.deepStrictEqual(r.sounds, ['starting', 'playing']);
        assert.deepStrictEqual(r.devices, ['media_sink']);
        assert.deepStrictEqual(r.player.pcm.offsets, [0]);
        assert.ok(r.heard());
        const l = r.b.summaryLines();
        assert.ok(/^pcm: dev=media_sink state=playing tries=media_sink:ok route=\d+ms open=\d+ms first=\d+ms /.test(l[0]), l[0]);
        assert.ok(/ lock=ok gid=2023 offset=0 card=\S+ lost=0$/.test(l[0]), l[0]);
        assert.strictEqual(l[l.length - 1], 'carlife spoof=off');
        assert.ok(!l.some(x => /\/run\//.test(x)), 'no paths in the report');
    });
    it('the last good device of this UI process comes first', async () => {
        const r = rig({}, { proc: { device: 'carlife', cardConflict: false } });
        await playing(r);
        assert.deepStrictEqual(r.conns(), ['287->1024']);
        assert.deepStrictEqual(r.cmds(), ['on:carlife']);
        assert.deepStrictEqual(r.car.hooks.map(h => h.availability), ['A_AVAILABLE']);
    });
    it('a failure of the next kind (device_open -2): off, the route goes, carlife; the spoof is restored when it goes', async () => {
        const r = rig({ pcmFail: { media_sink: { reason: 'device_open', err: -2 } } });
        await playing(r, 3000);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off', 'on:carlife']);
        assert.deepStrictEqual(r.conns(), ['287->1024']);
        assert.deepStrictEqual(r.devices, ['carlife']);
        assert.strictEqual(r.proc.device, 'carlife');
        assert.ok(r.heard());
        const l = r.b.summaryLines();
        assert.ok(/tries=media_sink:device_open,carlife:ok/.test(l[0]), l[0]);
        assert.ok(l.indexOf('pcm try: media_sink device_open/-2') >= 0, l.join('\n'));
        assert.strictEqual(l[l.length - 1], 'carlife spoof=on');
        r.b.unbind();
        await r.go(2000);
        assert.deepStrictEqual(r.conns(), []);
        assert.deepStrictEqual(r.car.hooks.map(h => h.availability), ['A_AVAILABLE', 'A_UNAVAILABLE']);
    });
    ['alsa_load', 'alsa_symbols', 'env', 'open_timeout', 'alsa_stuck'].forEach(why => it(why + ' stops the order: carlife is not tried, the notice names it', async () => {
        const r = rig({ pcmFail: { media_sink: { reason: why } } });
        await playing(r, 3000);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off']);
        assert.deepStrictEqual(r.conns(), []);
        assert.deepStrictEqual(r.sounds, ['starting', 'failed:' + why]);
        assert.ok(!r.heard());
    }));
    it('no event within 6 s: off, release, the next device', async () => {
        const r = rig({ pcmFail: { media_sink: 'silent' } });
        r.player.start(0);
        await r.go(5500);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink']);
        await r.go(2500);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off', 'on:carlife']);
        assert.ok(r.heard());
        assert.ok(r.b.summaryLines().indexOf('pcm try: media_sink timeout/-') >= 0);
    });
    it('a route error tries the next device', async () => {
        const r = rig({}, { failConnect: { media_sink: 'audio_connect_refused' } });
        await playing(r);
        assert.deepStrictEqual(r.cmds(), ['on:carlife']);
        assert.ok(r.heard());
    });
});

describe('pcm bridge: everything failed', () => {
    const cases = [
        ['smartx_lock before a busy device', { media_sink: { reason: 'device_open', err: -16 }, carlife: { reason: 'smartx_lock', lock: { state: 'missing', detail: 'gid' } } }, {}, 'failed:smartx_lock'],
        ['another device error before a busy one', { media_sink: { reason: 'device_open', err: -16 }, carlife: { reason: 'device_open', err: -2 } }, {}, 'failed:device_open/-2'],
        ['busy alone', { media_sink: { reason: 'device_open', err: -16 }, carlife: { reason: 'device_open', err: -16 } }, {}, 'failed:device_open/-16'],
        ['a device error before a route error', { carlife: { reason: 'params' } }, { media_sink: 'audio_no_sink' }, 'failed:params'],
        ['route errors only', {}, { media_sink: 'audio_connect_refused', carlife: 'audio_availability_refused' }, 'failed:audio_connect_refused']
    ];
    cases.forEach(c => it(c[0] + ': ' + c[3], async () => {
        const r = rig({ pcmFail: c[1] }, { failConnect: c[2] });
        await playing(r, 3000);
        assert.strictEqual(r.last(), c[3]);
        assert.deepStrictEqual(r.conns(), []);
        assert.ok(!r.heard());
        assert.strictEqual(r.player.state, 'Playing', 'the film goes on');
    }));
    it('no new try until a user action; a seek or pause and play tries again', async () => {
        const r = rig({ pcmFail: { media_sink: { reason: 'device_open', err: -2 }, carlife: { reason: 'device_open', err: -2 } } });
        await playing(r, 3000);
        const n = r.cmds().length;
        r.player.set('Buffering'); await r.go(200); r.player.set('Playing'); await r.go(2000);
        assert.strictEqual(r.cmds().length, n, 'a stall is no user action');
        r.player.seek(60000); await r.go(2000);
        assert.ok(r.cmds().length > n, 'a seek tries again');
        assert.strictEqual(r.last(), 'failed:device_open/-2');
    });
    it('a 0.1.6 player (no pcm_out, no hello.pcm): failed old_player, nothing is asked of the car or the player', async () => {
        const r = rig({ noPcm: true });
        await playing(r);
        assert.deepStrictEqual(r.sounds, ['failed:old_player']);
        assert.deepStrictEqual(r.cmds(), []);
        assert.deepStrictEqual(r.car.calls.filter(c => /connect/.test(c)), []);
        r.b.unbind();
        assert.deepStrictEqual(r.cmds(), [], 'no audioOut to a player without it');
    });
    it('libasound did not load at the player\'s start (hello.pcm ok:false): failed with its reason', async () => {
        const r = rig({ helloPcm: { ok: false, reason: 'alsa_symbols', routes: ['media_sink', 'carlife'] } });
        await playing(r);
        assert.deepStrictEqual(r.sounds, ['failed:alsa_symbols']);
        assert.deepStrictEqual(r.conns(), []);
    });
    it('a film without a sound track: none, no notice, the route goes', async () => {
        const r = rig({ noTrack: true });
        await playing(r);
        assert.deepStrictEqual(r.sounds, ['starting', 'none']);
        await r.go(2000);
        assert.deepStrictEqual(r.conns(), []);
    });
});

describe('pcm bridge: early acquire, pause, end', () => {
    ['Ready', 'Buffering'].forEach(st => it('acquired in ' + st + ' when the film is meant to play; not when it is not', async () => {
        const r = rig();
        r.player.set('Resolving'); r.player.set('Connecting'); r.player.set(st);
        await r.go(1000);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink']);
        assert.deepStrictEqual(r.conns(), ['901->1024']);
        assert.strictEqual(r.player.pcm.state, 'ready');
        assert.ok(!r.heard());
        r.player.set('Playing'); await r.go(300);
        assert.ok(r.heard());
        assert.deepStrictEqual(r.cmds(), ['on:media_sink'], 'nothing more at Playing');
        const r2 = rig({}, { wishes: false });
        r2.player.set('Resolving'); r2.player.set(st);
        await r2.go(1000);
        assert.deepStrictEqual(r2.cmds(), []);
    }));
    it('Paused, Buffering, Seeking: nothing; the route and the device stay; playing again needs no new audioOut', async () => {
        const r = rig();
        await playing(r);
        r.player.pause(); await r.go(2000);
        assert.strictEqual(r.player.pcm.state, 'paused');
        r.player.set('Playing'); await r.go(500);
        r.player.seek(100000); await r.go(500);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink']);
        assert.deepStrictEqual(r.conns(), ['901->1024']);
        assert.ok(r.heard());
    });
    it('paused for 10 minutes: off, card stopped, route released; playing again acquires', async () => {
        const r = rig();
        await playing(r, 5000);
        r.player.pause();
        await r.go(PAUSE_RELEASE_MS - 1000);
        assert.deepStrictEqual(r.conns(), ['901->1024']);
        await r.go(4000);
        assert.deepStrictEqual(r.conns(), []);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off']);
        r.player.set('Playing'); await r.go(1500);
        assert.ok(r.heard());
    });
    ['Ended', 'Error', 'Idle'].forEach(st => it(st + ': off and release', async () => {
        const r = rig();
        await playing(r);
        r.player.set(st); await r.go(2000);
        assert.deepStrictEqual(r.conns(), []);
        assert.ok(r.cmds().indexOf('off') > 0);
        assert.strictEqual(r.last(), 'off');
    }));
    it('a new session (another track): audioOut on again on the kept route', async () => {
        const r = rig();
        await playing(r);
        r.player.start(5000);
        await r.go(1000);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'on:media_sink']);
        assert.ok(r.heard());
    });
    it('unbind always releases: during an acquire too', async () => {
        const r = rig({ pcmOpenMs: 3000 });
        r.player.start(0);
        await r.go(500);
        r.b.unbind();
        await r.go(5000);
        assert.deepStrictEqual(r.conns(), []);
        assert.strictEqual(r.cmds()[r.cmds().length - 1], 'off');
        assert.ok(!r.heard());
    });
});

describe('pcm bridge: the car takes the sound', () => {
    it('a call while playing: audioOut off within one watch tick, the film pauses with onRouteLost; «Пуск» acquires again', async () => {
        const r = rig();
        await playing(r);
        r.route.emu.takeRoute('car_holds_sound', true);
        const t0 = r.clock.now();
        while (r.cmds().indexOf('off') < 0) { await r.go(STEP); assert.ok(r.clock.now() - t0 <= 300, 'off at once'); }
        assert.ok(!r.heard());
        await r.go(1500);
        assert.deepStrictEqual(r.lost, ['car_holds_sound']);
        assert.strictEqual(r.player.state, 'Paused');
        r.route.emu.giveBack();
        await r.go(1000);
        assert.ok(!r.heard(), 'nothing comes back by itself');
        r.player.set('Playing'); await r.go(1500);
        assert.ok(r.heard());
    });
    it('a short hold (a warning tone): off at once, on again after it, the film plays on', async () => {
        const r = rig();
        await playing(r);
        r.route.simulateSuspend(400);
        await r.go(250);
        assert.ok(!r.heard());
        await r.go(1500);
        assert.deepStrictEqual(r.lost, []);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off', 'on:media_sink']);
        assert.ok(r.heard());
        assert.strictEqual(r.player.state, 'Playing');
    });
    it('another source while playing: paused with onRouteLost(connection_gone)', async () => {
        const r = rig();
        await playing(r);
        r.route.emu.takeRoute('connection_gone');
        await r.go(1500);
        assert.deepStrictEqual(r.lost, ['connection_gone']);
        assert.strictEqual(r.player.state, 'Paused');
    });
    it('the route lost while paused by the user: no onRouteLost; playing again acquires a new route', async () => {
        const r = rig();
        await playing(r);
        r.player.pause(); r.wish = false;
        await r.go(500);
        r.route.emu.takeRoute('connection_gone');
        await r.go(3000);
        assert.deepStrictEqual(r.lost, []);
        r.wish = true; r.player.set('Playing'); await r.go(1500);
        assert.ok(r.heard());
        assert.deepStrictEqual(r.conns(), ['901->1024']);
    });
    it('a call while the film buffers and is meant to play: onRouteLost', async () => {
        const r = rig();
        await playing(r);
        r.player.set('Buffering');
        r.route.emu.takeRoute('car_holds_sound', true);
        await r.go(3000);
        assert.deepStrictEqual(r.lost, ['car_holds_sound']);
    });
    it('the player\'s device stalls (lost stalled): onRouteLost(sound_stalled), the route stays; «Пуск» turns it on again', async () => {
        const r = rig();
        await playing(r);
        r.player.pcm.open = false;
        r.player.pcmEvent({ state: 'lost', reason: 'stalled' });
        await r.go(200);
        assert.deepStrictEqual(r.lost, ['sound_stalled']);
        assert.strictEqual(r.player.state, 'Paused');
        assert.deepStrictEqual(r.conns(), ['901->1024']);
        r.player.set('Playing'); await r.go(1000);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off', 'on:media_sink']);
        assert.ok(r.heard());
        assert.ok(/ lost=1$/.test(r.b.summaryLines()[0]));
    });
});

describe('pcm bridge: write failures', () => {
    it('alsa_write: recovering, playing again: playing', async () => {
        const r = rig();
        await playing(r, 10000);
        r.player.pcmEvent({ state: 'failed', reason: 'alsa_write', err: -5 });
        await r.go(100);
        assert.strictEqual(r.last(), 'recovering');
        r.player.pcmEvent({ state: 'playing' });
        await r.go(100);
        assert.strictEqual(r.last(), 'playing');
    });
    it('three failures in 30 s: off, release, one fresh acquire; three more: failed', async () => {
        const r = rig();
        await playing(r, 10000);
        for (let i = 0; i < 3; i++) { r.player.pcmEvent({ state: 'failed', reason: 'alsa_write', err: -5 }); await r.go(5000); }
        await r.go(10000);                      // the new card starts 3 s after playing: a failure then would be a conflict
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off', 'on:media_sink']);
        assert.strictEqual(r.last(), 'playing');
        assert.strictEqual(r.player.pcm.cards.length, 2, 'a new card on the new route');
        for (let i = 0; i < 3; i++) { r.player.pcmEvent({ state: 'failed', reason: 'alsa_write', err: -5 }); await r.go(5000); }
        await r.go(2000);
        assert.ok(/^failed:alsa_write/.test(r.last()), r.last());
        assert.deepStrictEqual(r.conns(), []);
    });
    it('failures 40 s apart never add up', async () => {
        const r = rig();
        await playing(r, 10000);
        for (let i = 0; i < 4; i++) { r.player.pcmEvent({ state: 'failed', reason: 'alsa_write', err: -5 }); await r.go(16000); r.player.pcmEvent({ state: 'playing' }); await r.go(100); }
        assert.deepStrictEqual(r.cmds(), ['on:media_sink']);
    });
    it('PCM switched off for the process after it played (alsa_stuck): failed soundStuck, the route goes', async () => {
        const r = rig();
        await playing(r);
        r.player.pcmEvent({ state: 'failed', reason: 'alsa_stuck' });
        await r.go(2000);
        assert.strictEqual(r.last(), 'failed:alsa_stuck');
        assert.deepStrictEqual(r.conns(), []);
    });
});

describe('pcm bridge: «Пауза» while driving (hold)', () => {
    it('hold: audioOut off at once; the player confirms: the route and the card stay; hold(false) turns it on again', async () => {
        const r = rig();
        await playing(r, 6000);
        r.b.hold(true);
        await r.go(STEP);
        assert.strictEqual(r.cmds()[1], 'off');
        assert.ok(!r.heard());
        await r.go(2000);
        assert.deepStrictEqual(r.conns(), ['901->1024']);
        r.b.hold(false);
        await r.go(1000);
        assert.ok(r.heard());
    });
    it('a player that does not answer: the route is released within 1 s (the car-side switch)', async () => {
        const r = rig();
        await playing(r, 6000);
        r.player.opts.pcmHang = true;
        r.b.hold(true);
        await r.go(1000);
        assert.ok(r.player.pcmWriting(), 'the hung player still writes');
        await r.go(1000);
        assert.deepStrictEqual(r.conns(), [], 'the car no longer takes it');
        assert.ok(!r.heard());
    });
    it('a player that answers but still writes: released too', async () => {
        const r = rig();
        await playing(r, 6000);
        const out = r.player.audioOut;
        r.player.audioOut = (on, d) => (on ? out(on, d) : Promise.resolve({ state: 'off', writtenMs: 0, xruns: 0 }));
        r.b.hold(true);
        await r.go(1500);
        assert.ok(r.player.pcmWriting());
        assert.deepStrictEqual(r.conns(), []);
        r.player.audioOut = out;
        r.b.hold(false);
        await r.go(1500);
        assert.ok(r.heard(), 'a new route after the hold');
        await r.go(5000);
        assert.strictEqual(r.player.pcm.cards.length, 2, 'and a new card on it');
        await r.go(10000);
        assert.strictEqual(r.car.radio, 0, 'the card keeps the HMI from taking the new route');
    });
});

describe('pcm bridge: the silent card', () => {
    it('only after playing plus 3 s of advancing film, on media_sink; the emulated MediaPlayer shows it', async () => {
        const r = rig();
        r.player.start(0);
        await r.go(2500);
        assert.deepStrictEqual(r.player.pcm.cards, []);
        r.player.pause(); await r.go(2000);         // the route is up less than CARD_IDLE_MS: only advancing film counts
        assert.deepStrictEqual(r.player.pcm.cards, [], 'a paused film does not advance');
        r.player.set('Playing'); await r.go(2500);
        assert.strictEqual(r.player.pcm.cards.length, 1);
        await r.go(2000);
        assert.ok(/card-1\.aac$/.test(r.car.opened[0].path));
        assert.strictEqual(r.b.snapshot().card, 'shown');
        assert.ok(/ card=shown /.test(r.b.summaryLines()[0]));
    });
    it('no card on carlife, none from a player without car_card', async () => {
        const r = rig({ pcmFail: { media_sink: { reason: 'device_open', err: -2 } } });
        await playing(r, 10000);
        assert.deepStrictEqual(r.player.pcm.cards, []);
    });
    it('a refused card is only recorded: the sound plays on', async () => {
        const r = rig({ cardError: Object.assign(new Error('x'), { code: 'internal', detail: 'audio_file' }) });
        await playing(r, 6000);
        assert.strictEqual(r.b.snapshot().card, 'failed');
        assert.ok(r.heard());
    });
    ['device_open -16', 'alsa_write'].forEach(why => it('card conflict (' + why + ' within 5 s of the card): the card stops for this UI process, the sound is switched on once more', async () => {
        const r = rig();
        r.player.start(0);
        await r.go(4500);
        assert.strictEqual(r.player.pcm.cards.length, 1);
        r.player.pcmEvent(why === 'alsa_write' ? { state: 'failed', reason: 'alsa_write', err: -5 } : { state: 'failed', reason: 'device_open', err: -16 });
        await r.go(1500);
        assert.strictEqual(r.proc.cardConflict, true);
        assert.strictEqual(r.car.state, 'PAUSE', 'the card is paused');
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'on:media_sink']);
        assert.ok(r.heard());
        assert.ok(/ card=off\(conflict\) /.test(r.b.summaryLines()[0]));
        r.player.start(0);
        await r.go(8000);
        assert.strictEqual(r.player.pcm.cards.length, 1, 'no more cards');
    }));
});

describe('pcm bridge: the HMI\'s idle rule on media_sink (about 10 s with nothing played on MediaPlayer)', () => {
    [8000, 25000].forEach(buf => it('Buffering ' + buf / 1000 + ' s before Playing: the card keeps the route, the film is not paused', async () => {
        const r = rig({}, { wishes: true });
        r.player.set('Resolving'); r.player.set('Connecting'); r.player.set('Buffering');
        await r.go(buf);
        assert.strictEqual(r.player.pcm.cards.length, 1, 'the card starts while the film buffers');
        r.player.set('Playing');
        await r.go(20000);
        assert.deepStrictEqual(r.lost, []);
        assert.strictEqual(r.player.state, 'Playing');
        assert.strictEqual(r.car.radio, 0);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink']);
        assert.ok(r.heard());
    }));
    it('no MediaPlayer (no card can show): the taken media_sink is no listener\'s loss; carlife, the film plays on', async () => {
        const r = rig({}, { emu: { mpAvailable: false } });
        await playing(r, 30000);
        assert.deepStrictEqual(r.lost, []);
        assert.strictEqual(r.player.state, 'Playing');
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off', 'on:carlife']);
        assert.strictEqual(r.proc.device, 'carlife');
        assert.ok(r.heard());
        assert.strictEqual(r.car.radio, 1, 'one take, then the route stays');
    });
    it('a player without car_card: the same, carlife after the first take', async () => {
        const r = rig({ noCardCap: true });
        await playing(r, 30000);
        assert.deepStrictEqual(r.lost, []);
        assert.deepStrictEqual(r.cmds(), ['on:media_sink', 'off', 'on:carlife']);
        assert.ok(r.heard());
    });
});

describe('pcm bridge: the route changes while an acquire runs', () => {
    it('media_sink gone while the bridge waits for the event (the player\'s ready already sent): a fresh acquire, sound', async () => {
        const r = rig({ pcmFail: { media_sink: 'silent' } });
        r.player.start(0);
        await r.go(1000);
        r.route.simulateRouteLost('connection_gone');
        await r.go(0);
        r.player.pcmEvent({ state: 'ready' });
        await r.go(15000);
        const s = r.b.snapshot();
        assert.strictEqual(s.on, true, JSON.stringify(s));
        assert.ok(s.dev, JSON.stringify(s));
        assert.ok(r.heard() || s.state === 'playing', JSON.stringify(s) + ' ' + r.cmds());
        assert.notStrictEqual(s.state, 'starting');
    });
    it('the AudioManager restarts during route.connect: the acquire is tried again', async () => {
        const r = rig({}, { emu: { connectDelay: 1500 } });
        r.player.start(0);
        await r.go(500);
        r.route.emu.restartAm();
        await r.go(10000);
        assert.ok(r.cmds().length >= 1, 'audioOut on was sent');
        assert.ok(r.heard());
        assert.strictEqual(r.last(), 'playing');
    });
    it('a short hold while waiting for the event: no false timeout, no switch to carlife', async () => {
        const r = rig({ pcmFail: { media_sink: 'silent' } });
        r.player.start(0);
        await r.go(1000);
        r.player.opts.pcmFail = {};                 // the open our own off cancelled answers next time
        r.route.simulateSuspend(300);
        await r.go(8000);
        assert.ok(!r.cmds().some(c => c === 'on:carlife'), r.cmds().join(','));
        assert.ok(!r.b.snapshot().stats.tries.some(t => t.reason === 'timeout'), JSON.stringify(r.b.snapshot().stats.tries));
        assert.strictEqual(r.b.snapshot().on, true);
        assert.ok(r.heard());
    });
});

describe('pcm bridge: report lines', () => {
    it('the previous session, then this one', async () => {
        const r = rig();
        await playing(r);
        r.b.unbind();
        const prev = r.b.sessionLines();
        assert.ok(/^pcm: dev=/.test(prev[0]));
        const r2 = rig();
        r2.b.unbind();
        r2.bind(prev);
        assert.deepStrictEqual(r2.b.summaryLines().slice(0, prev.length), prev);
    });
});
