// SPDX-License-Identifier: MIT
'use strict';
// packages/player_client against the FAKE player (dev/fake_player.js): session hand-off over
// player-ctl, open {session} on player.sock, state/time/video events, park-gated MGVF frames.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createFakePlayer, parseArgs } = require('../../../dev/fake_player');
const { createFakeServer, fakeError } = require('../../../dev/lib/fake_jsonl_server');
const { connectPlayer } = require('../player_client');
const { connectPlayerCtl, newSessionToken } = require('../player_ctl_client');
const P = require('../player_schemas');
const mgvf = require('../../../dev/mgvf/mgvf');

const wait = ms => new Promise(r => setTimeout(r, ms));
function waitFor(pred, ms) {
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
        (function poll() {
            if (pred()) { resolve(); return; }
            if (Date.now() - t0 > (ms || 3000)) { reject(new Error('timed out waiting')); return; }
            setTimeout(poll, 10);
        })();
    });
}
function rejectsWith(p, code) {
    return p.then(() => { throw new Error('expected rejection ' + code); }, e => { assert.strictEqual(e.code, code, e.message); return e; });
}

describe('player_client: schemas', () => {
    it('open takes a session, never a url', () => {
        assert.ok(P.validateCommand(P.COMMANDS, 'open', { session: 'a'.repeat(32) }).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'open', { session: 'A'.repeat(32) }).ok);
        assert.ok(!('url' in P.COMMANDS.open));
        assert.ok(!('url' in P.validateCommand(P.COMMANDS, 'open', { session: 'a'.repeat(32), url: 'http://192.0.2.1/x' }).value));
    });
    it('seek needs exactly one of ms / deltaMs; offset ±500', () => {
        assert.ok(!P.validateCommand(P.COMMANDS, 'seek', {}).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'seek', { ms: 1, deltaMs: 1 }).ok);
        assert.ok(P.validateCommand(P.COMMANDS, 'seek', { deltaMs: -10000 }).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'offset', { ms: 501 }).ok);
    });
    it('session.open: http(s) URL without userinfo, credentials in auth', () => {
        const s = newSessionToken();
        assert.ok(/^[0-9a-f]{32}$/.test(s));
        assert.ok(P.validateCommand(P.CTL_COMMANDS, 'session.open', { session: s, url: 'http://192.0.2.1:8090/stream/x?link=y&index=1&play', auth: { user: 'u', password: 'p' } }).ok);
        assert.ok(!P.validateCommand(P.CTL_COMMANDS, 'session.open', { session: s, url: 'http://u:p@192.0.2.1:8090/stream/x' }).ok);
        assert.ok(!P.validateCommand(P.CTL_COMMANDS, 'session.open', { session: s, url: 'file:///etc/passwd' }).ok);
    });
});

describe('player_client: against the FAKE player', () => {
    let dir, player, ctl, p;
    const opts = () => ({ sockPath: path.join(dir, 'p.sock'), ctlPath: path.join(dir, 'pc.sock'), shmDir: path.join(dir, 'shm'), w: 64, h: 48, fps: 20, stepMs: 5, durationMs: 1500 });
    before(async () => {
        dir = tmp.mkdtemp('cd-pc-');
        player = createFakePlayer(opts());
        await player.start();
        ctl = await connectPlayerCtl({ path: path.join(dir, 'pc.sock') });
        p = await connectPlayer({ path: path.join(dir, 'p.sock') });
    });
    after(async () => { p.close(); ctl.close(); await player.stop(); tmp.rmrf(dir); });

    async function session() {
        const s = newSessionToken();
        await ctl.openSession({ session: s, url: 'http://fake-torrserver.invalid/stream/fake?index=1&play', auth: { user: 'fixture', password: 'FIXTURE-fake-password' }, ttlMs: 60000 });
        return s;
    }

    it('unknown, reused or revoked sessions are refused with bad_session', async () => {
        await rejectsWith(p.open({ session: newSessionToken() }), 'bad_session');
        const s = await session();
        assert.strictEqual((await ctl.revoke(s)).revoked, true);
        await rejectsWith(p.open({ session: s }), 'bad_session');
        await rejectsWith(p.open({ session: 'nope' }), 'bad_args');
    });
    it('open -> Resolving..Playing, info + video events, time advances; video gate off writes no frames', async () => {
        const states = [];
        const on = ev => states.push(ev.state);
        p.on('state', on);
        const s = await session();
        await p.open({ session: s, startMs: 100 });
        await waitFor(() => p.snapshot().state === 'Playing');
        assert.deepStrictEqual(states.slice(0, 4), ['Resolving', 'Connecting', 'Buffering', 'Playing']);
        await waitFor(() => p.snapshot().video !== null && p.snapshot().posMs > 100);
        assert.strictEqual(p.snapshot().info.durationMs, 1500);
        assert.strictEqual(p.snapshot().flags.videoGated, true, 'fails closed until the UI opens the gate');
        assert.strictEqual(player.frames, 0);
        await rejectsWith(p.open({ session: s }), 'bad_session');
        p.removeListener('state', on);
    });
    it('video(true) writes MGVF frames (header matches the video event); video(false) stops them', async () => {
        await p.video(true);
        await waitFor(() => player.frames >= 3);
        const r = mgvf.parseHeader(fs.readFileSync(player.file).slice(0, mgvf.HEADER_SIZE));
        assert.ok(r.ok, r.error);
        assert.deepStrictEqual([r.header.w, r.header.h, r.header.matrix], [p.snapshot().video.w, p.snapshot().video.h, mgvf.MATRIX.BT709]);
        assert.ok(r.header.seq >= 3);
        assert.strictEqual(p.snapshot().flags.videoGated, false);
        await p.video(false);
        const n = player.frames;
        await wait(150);
        assert.strictEqual(player.frames, n);
    });
    it('pause/play/seek/stop and bad_state', async () => {
        await p.pause();
        await waitFor(() => p.snapshot().state === 'Paused');
        const pos = (await p.status()).posMs;
        await wait(80);
        assert.strictEqual((await p.status()).posMs, pos, 'paused position is frozen');
        await p.seek({ ms: 1000 });
        await waitFor(() => p.snapshot().state === 'Paused' && p.snapshot().posMs >= 1000);
        await p.play();
        await waitFor(() => p.snapshot().state === 'Ended', 3000);
        await rejectsWith(p.play(), 'bad_state');
        await p.seek({ ms: 0 });                                  // like the native player: it still wants to play
        await waitFor(() => p.snapshot().state === 'Playing');
        await p.stop();
        await waitFor(() => p.snapshot().state === 'Idle');
        await rejectsWith(p.resume(), 'bad_state');
    });
    it('audioCut and rebuffer (0.1.4): the FAKE player has no sound', async () => {
        await p.stop();
        await rejectsWith(p.audioCut({ aheadMs: 200, minMs: 3000 }), 'bad_state');
        await rejectsWith(p.rebuffer(), 'bad_state');
        await rejectsWith(p.audioCut({ aheadMs: 6000 }), 'bad_args');
        await p.open({ session: await session() });
        await waitFor(() => p.snapshot().state === 'Playing');
        assert.strictEqual((await rejectsWith(p.audioCut(), 'no_audio')).detail, 'none');
        assert.deepStrictEqual(await p.rebuffer(), { applied: false });
        await p.stop();
        assert.ok(p.hello.caps.indexOf('audio_cut') >= 0);
    });
    it('audioCut replies are checked before they reach the car', () => {
        const ok = { fileId: 3, path: '/run/cinedrive-media/s1-1/a-3.aac', startMs: -20, untilMs: 90000, dueMonoMs: 5, posMs: 0, bytes: 9, final: false };
        assert.deepStrictEqual(P.validateReply('audioCut', ok).value, ok);
        ['fileId', 'path', 'startMs', 'untilMs', 'dueMonoMs', 'final'].forEach(k => { const x = Object.assign({}, ok); delete x[k]; assert.ok(!P.validateReply('audioCut', x).ok, k); });
        assert.ok(!P.validateReply('audioCut', {}).ok);
        ['short_audio', 'no_audio'].forEach(c => assert.ok(P.ERRORS.indexOf(c) >= 0));
    });
    it('a second UI client is refused (one client per player)', async () => {
        await rejectsWith(connectPlayer({ path: path.join(dir, 'p.sock'), timeoutMs: 500 }), 'ECLOSED');
    });
});

describe('player_client: robustness', () => {
    it('unknown duration: info/time without durationMs (or a 0.1.0 player\'s -1) still update position and tracks', async () => {
        const dir = tmp.mkdtemp('cd-pc-');
        let clockArgs = null;
        const srv = createFakeServer({
            path: path.join(dir, 'nodur.sock'), proto: 1, helloMode: 'reply',
            handle: (cmd, a, ctx) => {
                if (cmd === 'clock') { clockArgs = a; return { applied: true }; }
                ctx.event('info', { durationMs: -1, container: 'matroska', audio: [{ index: 1, codec: 'aac', selected: true }] });
                ctx.event('time', { posMs: 1200, durationMs: -1, bufferedMs: 0 });
                ctx.event('time', { posMs: 1450 });
                return {};
            }
        });
        await srv.listen();
        const p = await connectPlayer({ path: path.join(dir, 'nodur.sock') });
        const bad = [];
        p.on('error', e => bad.push(e.code));
        await p.status();
        await waitFor(() => p.snapshot().posMs === 1450);
        const s = p.snapshot();
        assert.strictEqual(s.durationMs, null);
        assert.ok(s.info && s.info.audio.length === 1 && !('durationMs' in s.info));
        assert.deepStrictEqual(bad, []);
        // clock: fileId is part of the contract (PLAYER.md §5) and reaches the player
        await p.clock(500, 1000, 7);
        assert.deepStrictEqual(clockArgs, { elapsedMs: 500, monoMs: 1000, fileId: 7 });
        await p.clock(500, 1000);
        assert.ok(!('fileId' in clockArgs));
        p.close();
        await srv.close();
        tmp.rmrf(dir);
    });
    it('schemas: source_refused is a known player error; durationMs is never negative', () => {
        assert.ok(P.ERRORS.indexOf('source_refused') >= 0);
        assert.ok(!P.validateEvent('time', { posMs: 1, durationMs: -1 }).ok);
        assert.ok(P.validateEvent('time', { posMs: 1 }).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'clock', { elapsedMs: 1, monoMs: 1, fileId: -1 }).ok);
    });
    it('a PoC player without sessions -> player_too_old; malformed events never throw', async () => {
        const dir = tmp.mkdtemp('cd-pc-');
        const srv = createFakeServer({
            path: path.join(dir, 'old.sock'), proto: 1, helloMode: 'reply',
            handle: (cmd, a, ctx) => {
                ctx.event('state', { state: 'Bogus' });            // fails the contract: dropped
                ctx.event('time', { posMs: 5 });
                if (cmd === 'open') throw fakeError('not_implemented');
                return {};
            }
        });
        await srv.listen();
        const p = await connectPlayer({ path: path.join(dir, 'old.sock') });
        const bad = [];
        p.on('error', e => bad.push(e.code));
        await rejectsWith(p.open({ session: newSessionToken() }), 'player_too_old');
        await waitFor(() => p.snapshot().posMs === 5);
        assert.strictEqual(p.snapshot().state, 'Idle');
        assert.deepStrictEqual(bad, ['bad_event']);
        const closed = new Promise(r => p.once('close', r));
        await srv.close();
        await closed;
        await rejectsWith(p.play(), 'ECLOSED');
        tmp.rmrf(dir);
    });
    it('CLI options are checked', () => {
        assert.throws(() => parseArgs(['--fps', '0'], {}), /fps/);
        assert.throws(() => parseArgs(['--size', '15x15'], {}), /size/);
        assert.strictEqual(parseArgs([], { CINEDRIVE_PLAYER_SOCK: '/tmp/p.sock' }).sockPath, '/tmp/p.sock');
    });
});

describe('player_client: non-AAC sound (ADR-0033) through the FAKE player', () => {
    /** One session with the FIXTURE track set `audio`: the hello caps, the `info` tracks, the state it ends in, the error. */
    async function run(audio, more, open) {
        const dir = tmp.mkdtemp('cd-pc-');
        const player = createFakePlayer(Object.assign({ sockPath: path.join(dir, 'p.sock'), ctlPath: path.join(dir, 'pc.sock'), shmDir: path.join(dir, 'shm'), w: 64, h: 48, fps: 20, stepMs: 2, durationMs: 1500, audio: audio }, more || {}));
        await player.start();
        const ctl = await connectPlayerCtl({ path: path.join(dir, 'pc.sock') }), p = await connectPlayer({ path: path.join(dir, 'p.sock') });
        try {
            const s = newSessionToken(), errors = [];
            await ctl.openSession({ session: s, url: 'http://fake-torrserver.invalid/stream/fake?index=1&play', ttlMs: 60000 });
            p.on('playerError', e => errors.push(e.code + ' ' + (e.detail || '')));
            await p.open(Object.assign({ session: s }, open || {}));
            await waitFor(() => ['Playing', 'Error'].indexOf(p.snapshot().state) >= 0);
            return { caps: p.hello.caps, ctlCaps: ctl.hello.caps, audio: p.snapshot().info.audio, state: p.snapshot().state, errors: errors };
        } finally { p.close(); ctl.close(); await player.stop(); tmp.rmrf(dir); }
    }
    const pick = r => r.audio.filter(x => x.selected).map(x => x.index);

    it('AC-3, DTS, E-AC-3 only: the cap, playable + transcode on every track, the Russian AC-3 plays', async () => {
        const r = await run('ac3-only', null, { audioLangs: ['ru'] });
        assert.ok(r.caps.indexOf('audio_transcode') >= 0 && r.ctlCaps.indexOf('audio_transcode') >= 0);
        assert.deepStrictEqual(r.audio.map(x => [x.codec, x.playable, x.transcode]), [['ac3', true, true], ['dts', true, true], ['eac3', true, true]]);
        assert.deepStrictEqual([r.state, pick(r), r.errors], ['Playing', [1], []]);
    });
    it('the language before the codec: a Russian AC-3 over an English AAC; within a language AAC first', async () => {
        assert.deepStrictEqual(pick(await run('default-ac3', null, { audioLangs: ['ru'] })), [1]);
        assert.deepStrictEqual(pick(await run('several', null, { audioLangs: ['en'] })), [4]);
        const t = await run('titles', null, { audioLangs: ['ru'] });
        assert.deepStrictEqual([pick(t), t.audio[1].transcode, t.audio[2].transcode], [[3], true, false]);
    });
    it('a codec still not supported: not playable, the session fails naming it', async () => {
        const r = await run('unplayable');
        assert.deepStrictEqual(r.audio.map(x => [x.codec, x.playable]), [['wmav2', false], ['cook', false]]);
        assert.deepStrictEqual([r.state, r.errors], ['Error', ['unsupported_audio_codec wmav2']]);
    });
    it('legacy-audio: a 0.1.5 player, AAC only, no new fields and no cap', async () => {
        const r = await run('ac3-only', { legacyAudio: true });
        assert.ok(r.caps.indexOf('audio_transcode') < 0);
        assert.ok(r.audio.every(x => !('playable' in x) && !('transcode' in x)));
        assert.deepStrictEqual([r.state, r.errors], ['Error', ['unsupported_audio_codec ac3']]);
        assert.strictEqual(parseArgs(['--legacy-audio', '--audio', 'ac3-only'], {}).legacyAudio, true);
        assert.strictEqual(parseArgs([], { CINEDRIVE_FAKE_LEGACY_AUDIO: '1' }).legacyAudio, true);
    });
});
