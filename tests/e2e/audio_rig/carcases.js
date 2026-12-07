// SPDX-License-Identifier: MIT
'use strict';
// Audio rig: what a viewer does with a 75-minute film in the car (README.md "Car film"). Needs the film of
// carfilm.py (--car-film DIR). The limits are what we think a viewer accepts; they are not car measurements.
//   x.press(sec, times, gapMs)  the UI's ±10 / ±30 buttons, expected place: the sum of all presses
//   x.expect(ok, text), x.fact(name, value): the scenario's own limits and numbers, in scenarioFailures / facts

const MIN = 60000;
// steady play: no picture stop over 1 s (2 s in all), one silence at most 0.6 s, sound 97 % of the time and
// 94 % within 200 ms of the picture. After a press: picture in 5 s, sound 3 s later at most, 2 s off at most.
const LIMITS = { soundPct: 97, inSyncPct: 94, gapMaxMs: 600, speed: 0.98, frozenMaxS: 1, frozenS: 2, waitMs: 5000, soundAfterPictureMs: 3000, landMs: 2000, pausedSoundMaxS: 1.5 };
// short runs with many starts: the first second of sound after each start weighs more
const ACTIVE = Object.assign({}, LIMITS, { soundPct: 88, inSyncPct: 85 });

async function jumps(x) {
    await x.play(20);
    for (const m of [15, 30, -15, -30]) { await x.jump(m * MIN); await x.play(60); }
}
/** The car took the sound: the film must pause by itself, not run on silently, and wait for the viewer. */
async function pausedByCar(x, t0, what) {
    const ms = await x.waitState(['Paused', 'Suspended'], 6000, t0);
    x.fact(what + ': film paused after ms', ms);
    x.expect(ms !== null && ms <= 4000, what + ': the film did not pause within 4 s (' + ms + ')');
}
async function call(x, afterFile) {
    await x.play(25);
    if (afterFile) x.fact('call began this long after a file change ms', await x.nextPlayFile(100000));
    const t0 = x.now(), at = x.pos();
    x.idle(); x.car.routeLoss(15000);
    await pausedByCar(x, t0, 'call');
    await x.sleep(Math.max(0, 16000 - (x.now() - t0)));
    x.fact('film moved on during the call ms', Math.round(x.pos() - at));
    x.expect(x.state() === 'Paused', 'after the call the state is ' + x.state());
    await x.resume();
    await x.play(30);
}
function quiet(x, t0, what) { const ms = Math.round(x.silence(t0)); x.fact('silence in the 5 s after ' + what + ' ms', ms); x.expect(ms <= 600, what + ': ' + ms + ' ms without sound'); }
/** the UI hides the picture (not run here); the player must also stop making new ones. Takes 2 s */
async function decoding(x, on) { const n = x.frame(); await x.play(2); x.expect((x.frame() !== n) === on, 'moving: the player ' + (on ? 'makes no' : 'still makes') + ' new pictures'); }
/** start moving for 20 s, stop again; the calls of screen_player.js applyGate with the real decide() */
async function drive(x, mode) {
    await x.play(20);
    await x.gate(mode, true);
    const t0 = x.now();
    if (mode === 'pause') {
        x.idle();
        const ms = await x.waitState(['Paused'], 3000, t0);
        x.fact('paused after ms', ms); x.expect(ms !== null && ms <= 1000, 'moving: not paused within 1 s');
        await x.play(2);
        await decoding(x, false);
        await x.play(16);
        await x.gate(mode, false);
        await x.sleep(3000);
        x.expect(x.state() === 'Paused', 'parked again: the film started by itself');
        await x.resume();
    } else {
        await x.play(1);
        await decoding(x, mode === 'videoForPassengers');
        await x.play(2);
        quiet(x, t0, 'starting to move');
        await x.play(15);
        x.expect(x.state() === 'Playing', 'moving: the sound does not go on (' + x.state() + ')');
        const t1 = x.now();
        await x.gate(mode, false);
        await x.play(5);
        quiet(x, t1, 'stopping');
    }
    await x.play(30);
}

const SCENARIOS = {
    // the silence before the first sound has its own limit (3 s after the picture), here it is 5 % of the time
    'car-play20s': { limits: Object.assign({}, LIMITS, { soundPct: 90, inSyncPct: 87 }), run: x => x.play(21) },
    'car-play5m': { limits: LIMITS, run: x => x.play(301) },
    'car-play20m': { limits: LIMITS, run: x => x.play(1201) },
    'car-jumps': { limits: Object.assign({}, LIMITS, { soundPct: 95, inSyncPct: 92 }), run: jumps },
    'car-jumps-mkv': { file: 'film.mkv', limits: Object.assign({}, LIMITS, { soundPct: 95, inSyncPct: 92 }), run: jumps },
    'car-jumps-1080': { file: 'film1080.mp4', limits: Object.assign({}, LIMITS, { soundPct: 95, inSyncPct: 92 }), run: jumps },
    'car-play5m-1080': { file: 'film1080.mp4', limits: LIMITS, run: x => x.play(301) },
    'car-steps': { limits: ACTIVE, startMs: 10 * MIN, run: async x => { await x.play(12); for (const s of [10, -10, 30, -30]) { await x.press(s, 1); await x.play(15); } } },
    'car-steps8': { limits: ACTIVE, startMs: 20 * MIN, run: async x => { await x.play(12); for (const s of [10, -10, 30, -30]) { await x.press(s, 8, 250); await x.play(20); } } },
    // the only way to go 15 minutes on with the buttons of 0.1.4
    'car-press30x30': { limits: ACTIVE, startMs: 5 * MIN, run: async x => { await x.play(12); await x.press(30, 30, 250); await x.play(30); await x.press(-30, 30, 250); await x.play(30); } },
    'car-end': { limits: ACTIVE, run: async x => { await x.play(12); await x.jump(null, x.durationMs - MIN); await x.end(90); } },
    'car-pause': { limits: ACTIVE, startMs: 30 * MIN, run: async x => {
        for (const s of [10, 300]) {
            await x.play(20); await x.pause();
            await x.sleep(1000);
            const at = x.picture();
            await x.sleep(s * 1000 - 1000);
            x.expect(Math.abs(x.picture() - at) < 100, 'the picture moved during the ' + s + ' s pause');
            x.expectPlace(at, 1000, 'resume after ' + s + ' s');
            await x.resume();
        }
        await x.play(30);
    } },
    'car-track': { limits: ACTIVE, run: async x => { await x.play(12); await x.jump(40 * MIN); await x.play(8); await x.track(1); await x.play(30); await x.track(0); await x.play(20); } },
    'car-resume47': { limits: ACTIVE, startMs: 47 * MIN, run: x => x.play(60) },
    'car-twofilms': { limits: ACTIVE, files: ['film2.mp4'], startMs: 12 * MIN, run: async x => { await x.play(25); await x.otherFilm('film2.mp4', 0); await x.play(40); await x.otherFilm('film.mp4', 13 * MIN); await x.play(25); } },
    'car-call': { limits: ACTIVE, run: x => call(x, false) },
    'car-call-filechange': { limits: ACTIVE, run: x => call(x, true) },
    'car-radio': { limits: ACTIVE, run: async x => {
        await x.play(25);
        const t0 = x.now();
        x.idle(); x.car.routeLoss(0);            // the radio was chosen; our connect would be accepted
        await pausedByCar(x, t0, 'radio');
        const n = x.car.stats.connects;
        await x.sleep(30000);
        x.fact('connects while the radio played', x.car.stats.connects - n);
        x.expect(x.car.stats.connects === n && x.state() === 'Paused', 'the app took the sound back from the radio by itself');
        await x.resume(); await x.play(25);
    } },
    // the mute key: the MediaPlayer may know nothing of it ('amp') or be paused by the car ('pause'): UNKNOWN on our car
    'car-mute-amp': { limits: Object.assign({}, ACTIVE, { soundPct: 60, inSyncPct: 60, gapMaxMs: 11000 }), run: x => mute(x, 'amp') },
    'car-mute-pause': { limits: Object.assign({}, ACTIVE, { soundPct: 60, inSyncPct: 60, gapMaxMs: 14000, frozenMaxS: 1 }), run: x => mute(x, 'pause') },
    // the app only hides its surface (host.setVisible), it sends the player nothing: film and sound go on
    'car-popup': { limits: LIMITS, run: async x => {
        await x.play(25);
        const at = x.picture(), t0 = x.now();
        await x.play(5);
        const off = Math.round(x.picture() - at - (x.now() - t0));
        x.fact('place after the popup, ms off', off); x.expect(Math.abs(off) < 500, 'the film is ' + off + ' ms off after the popup');
        await x.play(30);
    } },
    'car-drive-pause': { limits: ACTIVE, run: x => drive(x, 'pause') },
    'car-drive-audio': { limits: ACTIVE, run: x => drive(x, 'audioOnly') },
    'car-drive-video': { limits: LIMITS, run: x => drive(x, 'videoForPassengers') },
    'car-noaac': { file: 'film_ac3.mkv', only: 'scenario', run: async x => {
        await x.sleep(12000);
        const codes = x.errors(), shown = !x.pictureHidden();
        x.fact('player errors', codes.join(' ')); x.fact('picture', shown);
        x.expect((shown && x.state() === 'Playing') || codes.indexOf('unsupported_audio_codec') >= 0, 'neither a picture nor a clear error: ' + x.state() + ' ' + codes.join(' '));
    } }
};
async function mute(x, how) {
    await x.play(25);
    x.car.mute(how);
    await x.play(10);
    x.car.unmute();
    const t0 = x.now(), ms = await x.waitSound(15000, t0);
    x.fact('sound after unmute ms', ms); x.expect(ms !== null && ms <= 3000, 'no film sound within 3 s after unmute (' + ms + ')');
    x.expect(x.state() === 'Playing', 'after unmute the state is ' + x.state());
    await x.play(30);
}

// firstByteMs: a torrent server looks for the pieces of a new place first
const VARIANTS = {
    lte: { car: {}, link: 8, firstByteMs: 500, limits: { waitMs: 8000 } },
    // no network from 60 s to 85 s after the open: the film may stop, but must go on by itself
    tunnel: { car: {}, link: s => (s > 60 && s < 85 ? 0 : 8), firstByteMs: 500, limits: { waitMs: 8000, frozenMaxS: 10, frozenS: 12, gapMaxMs: 12000, soundPct: 90, inSyncPct: 87, speed: 0.9 } }
};
const CASES = Object.keys(SCENARIOS).map(s => s + '/normal').concat('car-jumps/lte', 'car-press30x30/lte', 'car-steps8/lte', 'car-play5m/tunnel', 'car-jumps/slow-open', 'car-call/events');

module.exports = { SCENARIOS: SCENARIOS, VARIANTS: VARIANTS, CASES: CASES };
