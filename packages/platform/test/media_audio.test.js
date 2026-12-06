// SPDX-License-Identifier: MIT
'use strict';
// MediaAudio adapters (ADR-0004): mgu against a FAKE AudioManager/MediaPlayer, emu with a manual clock,
// and the bridge to the player client (audioFile -> playFile/setTime, currentItemTime -> clock).
const assert = require('assert');
const EventEmitter = require('events');
const { describe, it } = require('../../../test/run');
const M = require('../media_audio_mgu');
const { createEmuMediaAudio } = require('../media_audio_emu');
const { bindAudioToPlayer } = require('../media_audio_bridge');
const { fakeSomeip, fakeClock, flushAll } = require('./fake_platform');

const DIR = M.MEDIA_DIR;
const FILE = DIR + 's1-1/a-1.aac';
const wait = ms => new Promise(r => setTimeout(r, ms));
function rejectsWith(p, code) {
    return p.then(() => { throw new Error('expected ' + code); }, e => { assert.strictEqual(e.code, code, e.message); return e; });
}
const fast = (sig, extra) => M.createMguMediaAudio(Object.assign({ signals: sig, waitMs: 200, pollMs: 20, connectPollMs: 5, routeCheckMs: 30, kickMs: 60, monoMs: () => 777 }, extra || {}));

describe('media audio mgu: AudioManager route', () => {
    it('connects OAPGenericMedia to MediaSink_Front and waits for CS_CONNECTED', async () => {
        const sig = fakeSomeip({ connectedAfter: 2 });
        const a = fast(sig);
        const states = [];
        a.on('state', s => states.push(s.state));
        await a.connect();
        assert.deepStrictEqual(sig.car.connections, [{ mainConnectionID: 50, sourceID: 901, sinkID: 1024 }]);
        assert.ok(sig.car.calls.filter(c => c === 'getListMainConnections').length >= 3, 'polled until connected');
        assert.deepStrictEqual(states, ['connecting', 'connected']);
        await a.connect();
        assert.strictEqual(sig.car.calls.filter(c => c === 'connect').length, 1, 'a second connect() is a no-op');
        await a.release();
    });
    it('a stale connection of our source on that sink goes first; other sources are left alone', async () => {
        const sig = fakeSomeip({ connections: [{ mainConnectionID: 7, sourceID: 901, sinkID: 1024 }, { mainConnectionID: 8, sourceID: 902, sinkID: 1024 }] });
        const a = fast(sig);
        await a.connect();
        assert.ok(sig.car.calls.indexOf('disconnect:7') >= 0);
        assert.ok(sig.car.calls.indexOf('disconnect:8') < 0);
        await a.release();
        assert.deepStrictEqual(sig.car.connections.map(c => c.mainConnectionID), [8], 'release drops only our own connection');
    });
    it('no source / no sink / refused / never connected: rejected with a code, state error, nothing left behind', async () => {
        await rejectsWith(fast(fakeSomeip({ sources: [{ sourceID: 5, name: 'FAKE_Other' }] })).connect(), 'audio_no_source');
        await rejectsWith(fast(fakeSomeip({ sinks: [{ sinkID: 9, name: 'FAKE_Phone' }] })).connect(), 'audio_no_sink');
        const refused = fakeSomeip({ connectReply: { amError: 'E_NOT_POSSIBLE' } });
        const a = fast(refused);
        await rejectsWith(a.connect(), 'audio_connect_refused');
        assert.strictEqual(a.state, 'error');
        assert.strictEqual(refused.car.calls.filter(c => c === 'connect').length, 2, 'one retry');
        const slow = fakeSomeip({ connectedAfter: 1e9 });
        await rejectsWith(fast(slow).connect(), 'audio_connect_timeout');
        assert.deepStrictEqual(slow.car.connections, [], 'the half-made connection was removed');
    });
    it('no SOME/IP (emulator kit stub, or none): audio_unavailable', async () => {
        await rejectsWith(fast(null).connect(), 'audio_unavailable');
        await rejectsWith(fast({ proxy: () => Promise.reject(new Error('emulator: no SOME/IP')), call: () => null, onAvailable: () => null }).connect(), 'audio_error');
        await rejectsWith(fast(fakeSomeip({ available: false })).connect(), 'audio_unavailable');
    });
});

describe('media audio mgu: MediaPlayer', () => {
    it('refuses paths outside the media folder', async () => {
        const sig = fakeSomeip();
        const a = fast(sig);
        await a.connect();
        for (const p of ['/tmp/x.aac', DIR + '../etc/x.aac', DIR + 'a/../../x.aac', DIR + 'x.mp3', 'http://192.0.2.1/x.aac', '', DIR + 'x\0.aac']) {
            await rejectsWith(a.playFile(p, {}), 'audio_bad_path');
        }
        assert.ok(M.safeMediaPath(FILE));
        assert.ok(!sig.car.calls.some(c => /^playFile/.test(c)));
        await a.release();
    });
    it('playFile needs the route first', async () => {
        await rejectsWith(fast(fakeSomeip()).playFile(FILE, {}), 'audio_not_connected');
    });
    it('playFile then setTime(atMs - startMs); clock = startMs + elapsed; junk ticks ignored', async () => {
        const sig = fakeSomeip();
        const a = fast(sig, { pollMs: 10000 });
        const clocks = [];
        a.on('clock', c => clocks.push(c));
        await a.connect();
        await a.playFile(FILE, { startMs: 60000, atMs: 75000 });
        assert.deepStrictEqual(sig.car.calls.filter(c => /^(playFile|setTime)/.test(c)), ['playFile:' + FILE, 'setTime:15000']);
        sig.tick(0, 1);              // right after playFile
        sig.tick(200, 60000);        // before our setTime landed
        sig.tick(15100, 60000);
        sig.tick(15600, 60000);
        assert.deepStrictEqual(clocks.map(c => c.elapsedMs), [75100, 75600]);
        assert.strictEqual(clocks[0].monoMs, 777);
        assert.strictEqual(clocks[0].fileElapsedMs, 15100);
        await a.release();
    });
    it('falls back to polling currentItemTime when no event comes; no clock while paused', async () => {
        const sig = fakeSomeip();
        const a = fast(sig);
        const clocks = [];
        a.on('clock', c => clocks.push(c.elapsedMs));
        await a.connect();
        await a.playFile(FILE, { startMs: 0 });
        sig.car.time = { elapsed: 4000, total: 60000 };
        await wait(120);
        assert.ok(sig.car.calls.indexOf('getValue:currentItemTime') >= 0);
        assert.ok(clocks.length > 0 && clocks[0] === 4000, JSON.stringify(clocks));
        await a.pause();
        const n = clocks.length;
        sig.tick(5000, 60000);
        await wait(80);
        assert.strictEqual(clocks.length, n, 'paused: no clock');
        await a.resume();
        sig.tick(5100, 60000);
        assert.strictEqual(clocks[clocks.length - 1], 5100);
        assert.deepStrictEqual(sig.car.calls.filter(c => /^sendButtonEvent:(PAUSE|PLAY)/.test(c)).slice(-4),
            ['sendButtonEvent:PAUSE/PRESS', 'sendButtonEvent:PAUSE/RELEASE', 'sendButtonEvent:PLAY/PRESS', 'sendButtonEvent:PLAY/RELEASE']);
        await a.release();
    });
    it('no tick after playFile: one PLAY press (kick)', async () => {
        const sig = fakeSomeip();
        const a = fast(sig, { pollMs: 10000 });
        await a.connect();
        await a.playFile(FILE, {});
        await wait(120);
        assert.ok(sig.car.calls.indexOf('sendButtonEvent:PLAY/PRESS') >= 0);
        await a.release();
    });
    it('setTime seeks inside the file in media time', async () => {
        const sig = fakeSomeip();
        const a = fast(sig, { pollMs: 10000 });
        await a.connect();
        await rejectsWith(a.setTime(1000), 'audio_no_file');
        await a.playFile(FILE, { startMs: 1000 });
        await a.setTime(31000);
        assert.ok(sig.car.calls.indexOf('setTime:30000') >= 0);
        await a.release();
    });
    it('route lost (the car takes the sink): routeLost event, state suspended', async () => {
        const sig = fakeSomeip();
        const a = fast(sig, { pollMs: 10000 });
        const lost = [];
        a.on('routeLost', e => lost.push(e.reason));
        await a.connect();
        await a.playFile(FILE, {});
        sig.car.connections = [];
        await wait(100);
        assert.deepStrictEqual(lost, ['connection_gone']);
        assert.strictEqual(a.state, 'suspended');
        await rejectsWith(a.resume(), 'audio_not_connected');
        await a.release();
    });
    it('after a route loss connect() + playFile() make a new route at the position', async () => {
        const sig = fakeSomeip();
        const a = fast(sig, { pollMs: 10000 });
        await a.connect();
        await a.playFile(FILE, { startMs: 0 });
        sig.car.connections = [];
        await wait(100);
        assert.strictEqual(a.state, 'suspended');
        await a.connect();
        await a.playFile(FILE, { startMs: 0, atMs: 42000 });
        assert.strictEqual(a.state, 'playing');
        assert.strictEqual(sig.car.connections.length, 1);
        assert.ok(sig.car.calls.indexOf('setTime:42000') >= 0);
        await a.release();
    });
    it('a backward seek drops the old ticks from before it landed', async () => {
        const sig = fakeSomeip();
        const a = fast(sig, { pollMs: 10000 });
        const clocks = [];
        a.on('clock', c => clocks.push(c.elapsedMs));
        await a.connect();
        await a.playFile(FILE, { startMs: 0, atMs: 600000 });
        sig.tick(600100, 7200000);
        await a.setTime(10000);
        sig.tick(600600, 7200000);   // old position, still ticking
        sig.tick(10100, 7200000);
        sig.tick(600900, 7200000);   // settle is over once a tick near the target came
        assert.deepStrictEqual(clocks.slice(0, 2), [600100, 10100]);
        await a.release();
    });
    it('a bad route-check reply is a warning, never an unhandled rejection', async () => {
        const sig = fakeSomeip();
        const warns = [];
        const a = fast(sig, { pollMs: 10000, log: { warn: m => warns.push(m), info() {} } });
        const unhandled = [];
        const onU = r => unhandled.push(r);
        process.on('unhandledRejection', onU);
        try {
            await a.connect();
            await a.playFile(FILE, {});
            const call = sig.call;
            sig.call = (px, method, params) => method === 'getListMainConnections' ? Promise.resolve({ notAList: 1 }) : call(px, method, params);
            await wait(100);
            sig.call = call;
            await flushAll();
            assert.deepStrictEqual(unhandled, []);
            assert.ok(warns.some(m => /route check: audio_bad_reply/.test(m)), JSON.stringify(warns));
            assert.strictEqual(a.state, 'playing');
        } finally { process.removeListener('unhandledRejection', onU); }
        await a.release();
    });
    it('MediaPlayer unavailable while playing: routeLost, the proxy is built again on the next playFile', async () => {
        const sig = fakeSomeip();
        const a = fast(sig, { pollMs: 10000 });
        const lost = [];
        a.on('routeLost', e => lost.push(e.reason));
        await a.connect();
        await a.playFile(FILE, {});
        sig.car.mpAvail(false);
        assert.deepStrictEqual(lost, ['mediaplayer_restart']);
        assert.strictEqual(a.mp, null);
        await rejectsWith(a.resume(), 'audio_not_connected');
        await a.connect();
        await a.playFile(FILE, {});
        assert.ok(a.mp);
        assert.strictEqual(a.state, 'playing');
        await a.release();
    });
    it('declares the interfaces it uses (names as in PLAYER_RESEARCH §2)', () => {
        assert.strictEqual(M.AM_IFACE, 'org.genivi.am.commandinterface.CommandControl');
        assert.strictEqual(M.MP_IFACE, 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer');
        assert.strictEqual(M.MP_INSTANCE, 'OapGenericMedia');
    });
});

describe('media audio emu', () => {
    it('simulates the MediaPlayer clock: counts while playing, stands while paused', async () => {
        const clock = fakeClock();
        const a = createEmuMediaAudio(Object.assign({ tickMs: 500, monoMs: () => 1 }, clock));
        const seen = [];
        a.on('clock', c => seen.push(c.elapsedMs));
        await rejectsWith(a.playFile(FILE, {}), 'audio_not_connected');
        await a.connect();
        await a.playFile('/run/cinedrive-media/s1/a-1.aac', { startMs: 10000, atMs: 12000 });
        clock.advance(1000);
        assert.deepStrictEqual(seen, [12500, 13000]);
        await a.pause();
        clock.advance(1000);
        assert.strictEqual(seen.length, 2);
        await a.resume();
        clock.advance(500);
        assert.deepStrictEqual(seen.slice(-1), [13500]);
        await a.setTime(20000);
        clock.advance(500);
        assert.deepStrictEqual(seen.slice(-1), [20500]);
        await a.release();
        clock.advance(2000);
        assert.strictEqual(seen.length, 4);
        assert.deepStrictEqual(a.calls.slice(0, 2), ['connect', 'playFile a-1.aac at 2000']);
    });
    it('refuses the paths the car refuses; the media folder is configurable', async () => {
        const a = createEmuMediaAudio({});
        await a.connect();
        for (const p of ['/tmp/x.aac', DIR + '../etc/x.aac', DIR + 'x.mp3', '']) await rejectsWith(a.playFile(p, {}), 'audio_bad_path');
        await a.playFile(FILE, {});
        const b = createEmuMediaAudio({ mediaDir: '/tmp/cd-media' });
        await b.connect();
        await rejectsWith(b.playFile(FILE, {}), 'audio_bad_path');
        await b.playFile('/tmp/cd-media/s1/a-1.aac', {});
        assert.strictEqual(b.state, 'playing');
        await a.release(); await b.release();
    });
    it('resume after a route loss is refused: audio_not_connected', async () => {
        const a = createEmuMediaAudio({});
        await a.connect();
        await a.playFile(FILE, {});
        a.simulateRouteLost();
        await rejectsWith(a.resume(), 'audio_not_connected');
        await a.release();
    });
    it('test knobs: connect refused, route lost', async () => {
        await rejectsWith(createEmuMediaAudio({ failConnect: 'audio_no_source' }).connect(), 'audio_no_source');
        const a = createEmuMediaAudio({});
        const lost = [];
        a.on('routeLost', e => lost.push(e.reason));
        await a.connect();
        a.simulateRouteLost();
        assert.deepStrictEqual(lost, ['car_holds_sound']);
        await a.release();
    });
});

/** FAKE player client: an EventEmitter with clock()/pause() like packages/player_client. */
function fakePlayer() {
    const p = new EventEmitter();
    p.clocks = []; p.paused = 0;
    p.clock = (e, m, f) => { p.clocks.push(f === undefined ? [e, m] : [e, m, f]); return Promise.resolve({}); };
    p.pause = () => { p.paused++; return Promise.resolve({}); };
    return p;
}

describe('media audio bridge', () => {
    it('audioFile -> connect + playFile at the position; clock forwarded while Playing; pause/resume/release follow the player', async () => {
        const clock = fakeClock();
        const audio = createEmuMediaAudio(Object.assign({ tickMs: 500, monoMs: () => 42 }, clock));
        const player = fakePlayer();
        const errors = [];
        const b = bindAudioToPlayer(audio, player, { onError: e => errors.push(e) });
        player.emit('state', { state: 'Playing' });
        player.emit('time', { posMs: 5000 });
        player.emit('audioFile', { fileId: 1, path: '/run/cinedrive-media/s1/a-1.aac', startMs: 0 });
        await b.idle();
        assert.strictEqual(audio.state, 'playing');
        clock.advance(500);
        assert.deepStrictEqual(player.clocks, [[5500, 42, 1]], 'file time + fileId of the file the car plays');
        // rotation: the next file starts at 60 s while the position is 59.9 s
        player.emit('time', { posMs: 59900 });
        player.emit('audioFile', { fileId: 2, path: '/run/cinedrive-media/s1/a-2.aac', startMs: 60000 });
        await b.idle();
        assert.deepStrictEqual(audio.calls.filter(c => /^playFile/.test(c)), ['playFile a-1.aac at 5000', 'playFile a-2.aac at 0']);
        assert.strictEqual(audio.calls.filter(c => c === 'connect').length, 1);
        player.emit('state', { state: 'Paused' });
        await b.idle();
        assert.strictEqual(audio.state, 'paused');
        clock.advance(2000);
        assert.strictEqual(player.clocks.length, 1, 'no clock while paused');
        player.emit('state', { state: 'Playing' });
        await b.idle();
        assert.strictEqual(audio.state, 'playing');
        player.emit('state', { state: 'Ended' });
        await b.idle();
        assert.strictEqual(audio.state, 'idle');
        assert.deepStrictEqual(errors, []);
        b.unbind();
        assert.strictEqual(player.listenerCount('audioFile'), 0);
        assert.strictEqual(audio.listenerCount('clock'), 0);
    });
    it('a paused player opening a new file keeps the car paused', async () => {
        const audio = createEmuMediaAudio({});
        const player = fakePlayer();
        const b = bindAudioToPlayer(audio, player);
        player.emit('state', { state: 'Paused' });
        player.emit('audioFile', { fileId: 1, path: '/run/cinedrive-media/s1/a-1.aac', startMs: 0 });
        await b.idle();
        assert.strictEqual(audio.state, 'paused');
        await audio.release();
        b.unbind();
    });
    it('errors go to onError, never throw; route lost pauses the player', async () => {
        const audio = createEmuMediaAudio({ failConnect: 'audio_connect_refused' });
        const player = fakePlayer();
        const errors = [], lost = [];
        const b = bindAudioToPlayer(audio, player, { onError: e => errors.push(e.code), onRouteLost: r => lost.push(r) });
        player.emit('audioFile', { fileId: 1, path: '/run/cinedrive-media/s1/a-1.aac', startMs: 0 });
        await b.idle();
        assert.deepStrictEqual(errors, ['audio_connect_refused']);
        audio.emit('routeLost', { reason: 'car_holds_sound' });
        await flushAll();
        assert.strictEqual(player.paused, 1);
        assert.deepStrictEqual(lost, ['car_holds_sound']);
        b.unbind();
    });
    it('route lost, then the user resumes: a new route and the last file at the last position (emu)', async () => {
        const clock = fakeClock();
        const audio = createEmuMediaAudio(Object.assign({ tickMs: 500, monoMs: () => 1 }, clock));
        const player = fakePlayer();
        const errors = [];
        const b = bindAudioToPlayer(audio, player, { onError: e => errors.push(e.code) });
        player.emit('state', { state: 'Playing' });
        player.emit('time', { posMs: 61000 });
        player.emit('audioFile', { fileId: 2, path: DIR + 's1/a-2.aac', startMs: 60000 });
        await b.idle();
        audio.simulateRouteLost('car_holds_sound');
        await flushAll();
        assert.strictEqual(player.paused, 1);
        player.emit('state', { state: 'Paused' });
        player.emit('time', { posMs: 64000 });
        await b.idle();
        player.emit('state', { state: 'Playing' });
        await b.idle();
        assert.deepStrictEqual(errors, []);
        assert.strictEqual(audio.state, 'playing');
        assert.strictEqual(audio.snapshot().connected, true);
        assert.strictEqual(audio.calls.filter(c => c === 'connect').length, 2);
        assert.deepStrictEqual(audio.calls.filter(c => /^playFile/.test(c)), ['playFile a-2.aac at 1000', 'playFile a-2.aac at 4000']);
        assert.ok(audio.calls.indexOf('resume') < 0, 'no bare resume after a route loss');
        await audio.release();
        b.unbind();
    });
    it('route lost on the FAKE car (connection gone), then resume: reconnect + playFile, no silent PLAY', async () => {
        const sig = fakeSomeip();
        const audio = fast(sig, { pollMs: 10000 });
        const player = fakePlayer();
        const errors = [];
        const b = bindAudioToPlayer(audio, player, { onError: e => errors.push(e.code) });
        player.emit('state', { state: 'Playing' });
        player.emit('time', { posMs: 3000 });
        player.emit('audioFile', { fileId: 1, path: FILE, startMs: 0 });
        await b.idle();
        sig.car.connections = [];
        await wait(100);
        assert.strictEqual(player.paused, 1);
        player.emit('state', { state: 'Paused' });
        player.emit('time', { posMs: 9000 });
        await b.idle();
        player.emit('state', { state: 'Playing' });
        await b.idle();
        assert.deepStrictEqual(errors, []);
        assert.strictEqual(audio.state, 'playing');
        assert.strictEqual(sig.car.connections.length, 1, 'a new route');
        assert.deepStrictEqual(sig.car.calls.filter(c => /^setTime/.test(c)), ['setTime:3000', 'setTime:9000']);
        await audio.release();
        b.unbind();
    });
    it('works with the mgu adapter on the FAKE car: player audioFile reaches MediaPlayer playFile', async () => {
        const sig = fakeSomeip();
        const audio = fast(sig, { pollMs: 10000 });
        const player = fakePlayer();
        const b = bindAudioToPlayer(audio, player);
        player.emit('state', { state: 'Playing' });
        player.emit('audioFile', { fileId: 1, path: FILE, startMs: -20 });
        await b.idle();
        sig.tick(1000, 60000);
        assert.deepStrictEqual(player.clocks, [[1000, 777, 1]], 'file-relative time (the player adds startMs -20) + fileId');
        await audio.release();
        b.unbind();
    });
});
