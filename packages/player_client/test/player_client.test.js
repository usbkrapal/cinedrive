// SPDX-License-Identifier: MIT
'use strict';
// packages/player_client against the FAKE player (dev/fake_player.js): session hand-off over
// player-ctl, open {session} on player.sock, state/time/video events, park-gated MGVF frames.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createFakePlayer, parseArgs } = require('../../../dev/fake_player');
const { createFakeServer, fakeError } = require('../../../dev/lib/fake_jsonl_server');
const { connectPlayer, PlayerClient } = require('../player_client');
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
    it('quiet switch (cap audio_quiet): the arguments and the reply are checked', async () => {
        assert.ok(P.validateCommand(P.COMMANDS, 'audioCut', { aheadMs: 500, minMs: 7500, quietFromMs: 1000, quietToMs: 9000, holeMs: 500 }).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'audioCut', { quietFromMs: -1 }).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'audioCut', { holeMs: 60001 }).ok);
        const base = { fileId: 3, path: '/run/cinedrive-media/s1-1/a-3.aac', startMs: 8500, untilMs: 90000, dueMonoMs: 5500, posMs: 0, bytes: 9, final: false };
        const EventEmitter = require('events');
        const replies = [];
        const ipc = new EventEmitter();
        ipc.hello = { caps: ['audio_quiet'] };
        ipc.request = () => Promise.resolve(replies.shift());
        const c = new PlayerClient(ipc, {});
        const quiet = Object.assign({ switchMs: 8000, switchDueMonoMs: 5000, quietDb: -31 }, base);
        replies.push(quiet);
        assert.deepStrictEqual(await c.audioCut({ quietFromMs: 1000, quietToMs: 9000, holeMs: 500 }), quiet);
        replies.push(Object.assign({ quietWhy: 'range', capped: true }, base));
        assert.strictEqual((await c.audioCut({ quietFromMs: 1000, quietToMs: 9000, holeMs: 500 })).quietWhy, 'range');
        for (const bad of [{ switchMs: 8000 }, { switchDueMonoMs: 5000 }, { switchMs: 8600, switchDueMonoMs: 5000 }, { switchMs: 8000, switchDueMonoMs: 5600 }, { switchMs: 8000, switchDueMonoMs: 5000, quietDb: -121 }]) {
            replies.push(Object.assign({}, base, bad));
            await rejectsWith(c.audioCut({ quietFromMs: 1000, quietToMs: 9000, holeMs: 500 }), 'bad_reply');
        }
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

describe('player_client: 0.1.7 PCM film sound (docs/PLAYER_CLIENT.md §2.0)', () => {
    it('schemas: audioRoute pcm is accepted (it was refused before 0.1.7), anything else is not; missing stays mediaplayer', () => {
        const s = 'a'.repeat(32);
        assert.strictEqual(P.validateCommand(P.COMMANDS, 'open', { session: s, audioRoute: 'pcm' }).value.audioRoute, 'pcm');
        assert.ok(P.validateCommand(P.COMMANDS, 'open', { session: s, audioRoute: 'mediaplayer' }).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'open', { session: s, audioRoute: 'alsa' }).ok);
        assert.strictEqual(P.validateCommand(P.COMMANDS, 'open', { session: s }).value.audioRoute, undefined);
    });
    it('schemas: audioOut takes only the route enum and needs it with on:true; carCard takes fromMs', () => {
        assert.deepStrictEqual(P.PCM_ROUTES, ['media_sink', 'carlife']);
        assert.ok(P.validateCommand(P.COMMANDS, 'audioOut', { on: true, route: 'media_sink' }).ok);
        assert.ok(P.validateCommand(P.COMMANDS, 'audioOut', { on: true, route: 'carlife' }).ok);
        assert.deepStrictEqual(P.validateCommand(P.COMMANDS, 'audioOut', { on: true }), { ok: false, field: 'route', reason: 'required with on:true' });
        assert.ok(!P.validateCommand(P.COMMANDS, 'audioOut', { on: true, route: 'plug:smartx:CarLifeMedia_CF_48_STEREO' }).ok, 'never an ALSA string');
        assert.deepStrictEqual(P.validateCommand(P.COMMANDS, 'audioOut', { on: false, route: 'carlife' }).value, { on: false });
        assert.ok(P.validateCommand(P.COMMANDS, 'carCard', { fromMs: 0 }).ok);
        assert.ok(!P.validateCommand(P.COMMANDS, 'carCard', {}).ok);
    });
    it('schemas: the audioOut event, every state of the contract; replies and status.pcm', () => {
        P.AUDIO_OUT_STATES.forEach(st => assert.ok(P.validateEvent('audioOut', { ev: 'audioOut', state: st, route: 'media_sink', device: 'smartx:X' }).ok, st));
        assert.deepStrictEqual(P.AUDIO_OUT_STATES, ['opening', 'ready', 'playing', 'paused', 'failed', 'lost', 'ended', 'off', 'none']);
        const f = P.validateEvent('audioOut', { ev: 'audioOut', state: 'failed', route: 'carlife', device: 'plug:smartx:Y', reason: 'smartx_lock', err: -13, lock: { state: 'missing', uid: 0, gid: 2023, mode: '0640', detail: 'gid' } });
        assert.ok(f.ok);
        assert.strictEqual(f.value.lock.detail, 'gid');
        assert.ok(!P.validateEvent('audioOut', { ev: 'audioOut', state: 'pcm' }).ok);
        assert.ok(P.validateReply('audioOut', { state: 'off', writtenMs: 1200, xruns: 0 }).ok);
        assert.ok(P.validateReply('carCard', { path: '/run/cinedrive-media/s1/card-1.aac', lenMs: 60000, bytes: 39382, tagBytes: 0, capped: false }).ok);
        assert.ok(!P.validateReply('carCard', { path: '', lenMs: 60000, bytes: 1 }).ok);
        const st = P.validateReply('status', { state: 'Playing', route: 'pcm', pcm: { on: true, route: 'media_sink', state: 'playing', clock: 'pcm', writtenFrames: 480000, delayMs: 162.5, driftMs: -3, lock: { state: 'ok', gid: 2023, mode: '0660' } } });
        assert.ok(st.ok);
        assert.strictEqual(st.value.pcm.writtenFrames, 480000);
        assert.ok(P.validateReply('status', { route: 'mediaplayer', pcm: null }).ok);
    });
    it('the one table of failure reasons: action and string key', () => {
        const k = (r, e) => { const f = P.pcmFailure(r, e); return f.action + ' ' + f.key; };
        assert.deepStrictEqual(['alsa_load', 'alsa_symbols', 'env'].map(r => k(r)), ['stop soundNoLib', 'stop soundNoLib', 'stop soundNoLib']);
        assert.strictEqual(k('smartx_lock'), 'next soundNoAccess');
        assert.strictEqual(k('device_open', -16), 'next soundBusy');
        assert.strictEqual(k('device_open', -2), 'next soundNoDevice');
        assert.strictEqual(k('params'), 'next soundNoDevice');
        assert.deepStrictEqual([k('open_timeout'), k('alsa_stuck')], ['stop soundStuck', 'stop soundStuck']);
        assert.strictEqual(k('alsa_write'), 'retry soundRestoring');
        assert.strictEqual(k('stalled'), 'lost null');
        assert.strictEqual(k('something_new'), 'next null');
    });
    it('hello.pcm and the caps', () => {
        assert.deepStrictEqual(P.helloPcm({ caps: ['pcm_out'], pcm: { ok: true, reason: null, routes: ['media_sink', 'carlife'], smartxGid: 2023 } }), { ok: true, routes: ['media_sink', 'carlife'], smartxGid: 2023 });
        assert.strictEqual(P.helloPcm({ caps: [] }), null);
        assert.strictEqual(P.helloPcm({ pcm: { ok: 'yes' } }), null);
        assert.ok(P.hasCap({ caps: ['pcm_out'] }, 'pcm_out') && !P.hasCap({}, 'pcm_out'));
    });

    async function withPlayer(more, fn) {
        const dir = tmp.mkdtemp('cd-pc-');
        const player = createFakePlayer(Object.assign({ sockPath: path.join(dir, 'p.sock'), ctlPath: path.join(dir, 'pc.sock'), shmDir: path.join(dir, 'shm'), w: 64, h: 48, fps: 20, stepMs: 2, durationMs: 120000, audio: 'one', mediaDir: path.join(dir, 'media') }, more || {}));
        await player.start();
        const ctl = await connectPlayerCtl({ path: path.join(dir, 'pc.sock') }), p = await connectPlayer({ path: path.join(dir, 'p.sock') });
        const evs = [];
        p.on('audioOut', e => evs.push(e.state + (e.reason ? ':' + e.reason + (e.err !== undefined ? '/' + e.err : '') : '')));
        const open = async a => { const s = newSessionToken(); await ctl.openSession({ session: s, url: 'http://fake-torrserver.invalid/stream/fake?index=1&play', ttlMs: 60000 }); await p.open(Object.assign({ session: s }, a || {})); };
        try { await fn({ p: p, player: player, evs: evs, open: open, dir: dir }); } finally { p.close(); ctl.close(); await player.stop(); tmp.rmrf(dir); }
    }
    it('the FAKE player: caps, hello.pcm; audioOut on -> opening, ready, playing; status.pcm grows; off', () => withPlayer({}, async t => {
        assert.ok(t.p.hello.caps.indexOf('pcm_out') >= 0 && t.p.hello.caps.indexOf('car_card') >= 0);
        assert.strictEqual(P.helloPcm(t.p.hello).ok, true);
        await t.open({ audioRoute: 'pcm' });
        await waitFor(() => t.p.snapshot().state === 'Playing');
        assert.deepStrictEqual(await t.p.audioOut(true, 'media_sink'), { state: 'opening' });
        await waitFor(() => t.evs.indexOf('playing') >= 0);
        assert.deepStrictEqual(t.evs, ['opening', 'ready', 'playing']);
        assert.strictEqual(t.p.snapshot().audioOut.state, 'playing');
        await wait(200);
        const st = await t.p.status();
        assert.strictEqual(st.route, 'pcm');
        assert.ok(st.pcm.writtenFrames > 0 && st.pcm.clock === 'pcm', JSON.stringify(st.pcm));
        await t.p.pause(); await waitFor(() => t.evs.indexOf('paused') >= 0);
        const off = await t.p.audioOut(false);
        assert.strictEqual(off.state, 'off');
        await waitFor(() => t.evs[t.evs.length - 1] === 'off');
        await rejectsWith(t.p.audioOut(true), 'bad_args');
        await rejectsWith(t.p.audioCut({}), 'bad_state');
        assert.deepStrictEqual(await t.p.clock(500, 1000), { applied: false, why: 'route' }, 'pcm: clock gives why route');
    }));
    it('the FAKE player: a mediaplayer session refuses audioOut (bad_state route); a failure knob per route', () => withPlayer({ pcmFail: { media_sink: { reason: 'device_open', err: -2 } } }, async t => {
        await t.open();
        const e = await rejectsWith(t.p.audioOut(true, 'carlife'), 'bad_state');
        assert.strictEqual(e.detail, 'route');
        assert.strictEqual((await t.p.clock(500, 1000)).why, 'file', 'a mediaplayer session keeps the old answer');
        await t.open({ audioRoute: 'pcm' });
        await t.p.audioOut(true, 'media_sink');
        await waitFor(() => t.evs.indexOf('failed:device_open/-2') >= 0);
        await t.p.audioOut(true, 'carlife');
        await waitFor(() => t.evs.indexOf('ready') >= 0 || t.evs.indexOf('playing') >= 0);
    }));
    it('the FAKE player: carCard writes a real silent ADTS card, a new one replaces the old, stop truncates and removes it', () => withPlayer({}, async t => {
        await t.open({ audioRoute: 'pcm' });
        await waitFor(() => t.p.snapshot().state === 'Playing');
        const c = await t.p.carCard(30000);
        assert.ok(c.path.indexOf(path.join(t.dir, 'media')) === 0 && /card-1\.aac$/.test(c.path));
        assert.strictEqual(c.lenMs, 90000);
        const b = fs.readFileSync(c.path);
        assert.strictEqual(b.length, c.bytes);
        assert.strictEqual(require('../../platform/emu_media_player').adtsMs(b) >= 90000, true, 'whole ADTS frames, as long as said');
        assert.strictEqual((fs.statSync(c.path).mode & 0o777).toString(8), '644');
        const c2 = await t.p.carCard(0);
        assert.ok(!fs.existsSync(c.path) && fs.existsSync(c2.path), 'replaced');
        await t.p.stop();
        assert.ok(!fs.existsSync(c2.path), 'removed at stop');
    }));
    it('the FAKE player: no sound track -> none; --no-pcm is a 0.1.6 player; the --pcm-fail syntax', () => withPlayer({ audio: 'none' }, async t => {
        await t.open({ audioRoute: 'pcm' });
        await waitFor(() => t.p.snapshot().state === 'Playing');
        assert.deepStrictEqual(await t.p.audioOut(true, 'media_sink'), { state: 'none' });
        await waitFor(() => t.evs.indexOf('none') >= 0);
        const F = require('../../../dev/fake_player');
        assert.deepStrictEqual(F.parsePcmFail('media_sink=device_open:-2,carlife=smartx_lock:gid'), { media_sink: { reason: 'device_open', err: -2 }, carlife: { reason: 'smartx_lock', lock: { state: 'missing', detail: 'gid' } } });
        assert.deepStrictEqual(F.parsePcmFail('alsa_load'), { media_sink: { reason: 'alsa_load' }, carlife: { reason: 'alsa_load' } });
        assert.deepStrictEqual(F.parsePcmFail('media_sink=silent'), { media_sink: 'silent' });
        assert.throws(() => F.parsePcmFail('media_sink=device_open:-2;rm'));
        assert.deepStrictEqual(parseArgs(['--pcm-fail', 'carlife=params', '--no-pcm', '--media-dir', '/tmp/x'], {}).pcmFail, { carlife: { reason: 'params' } });
        assert.strictEqual(parseArgs([], { CINEDRIVE_FAKE_PCM_FAIL: 'alsa_load' }).pcmFail.carlife.reason, 'alsa_load');
    }));
    it('the FAKE player --no-pcm: no caps, no hello.pcm, open refuses audioRoute pcm, audioOut is unknown', () => withPlayer({ noPcm: true }, async t => {
        assert.ok(t.p.hello.caps.indexOf('pcm_out') < 0 && !t.p.hello.pcm);
        await rejectsWith(t.open({ audioRoute: 'pcm' }), 'bad_request');
    }));
});

// The frozen contract (docs/PLAYER_CLIENT.md §2.0) read from the real player's C source: the names it prints must be
// the names this schema checks, and lines shaped exactly as it prints them must pass (a failing event is dropped).
describe('player_schemas against the real player source (native/player/src)', () => {
    const SRC = path.join(__dirname, '../../../native/player/src');
    const read = f => fs.readFileSync(path.join(SRC, f), 'utf8');
    const player = read('player.c'), main = read('main.c'), pcm = read('pcm.c');
    it('audioOut states, routes and caps are the same lists', () => {
        const m = /PS_NAMES\[\]\s*=\s*\{([^}]*)\}/.exec(player);
        assert.ok(m, 'PS_NAMES in player.c');
        const names = m[1].match(/"[a-z_]+"/g).map(s => s.slice(1, -1));
        assert.deepStrictEqual(names.slice().sort(), P.AUDIO_OUT_STATES.slice().sort());
        const routes = [];
        pcm.replace(/^\s*\{\s*"([a-z_]+)",\s*"[^"]+"/mg, (x, n) => { routes.push(n); return x; });
        assert.deepStrictEqual(routes, P.PCM_ROUTES);
        assert.ok(main.indexOf('\\"routes\\":[\\"media_sink\\",\\"carlife\\"]') >= 0, 'hello.pcm.routes');
        ['pcm_out', 'car_card'].forEach(c => assert.ok(main.indexOf('",\\"' + c + '\\""') >= 0, 'cap ' + c));
        ['"audioOut"', '"carCard"'].forEach(c => assert.ok(main.indexOf('strcmp(cmd, ' + c + ')') >= 0, 'command ' + c));
        assert.ok(main.indexOf('strcmp(s, "pcm")') >= 0 && main.indexOf('strcmp(s, "mediaplayer")') >= 0, 'open audioRoute');
    });
    it('every failure reason the player can print is in the one table', () => {
        const seen = {};
        const add = s => { seen[s] = true; };
        (player.match(/PS_(?:FAILED|LOST), "([a-z_]+)"/g) || []).forEach(s => add(/"([a-z_]+)"/.exec(s)[1]));
        (player.match(/\? "open_timeout"\s*:\s*"alsa_stuck"/g) || []).forEach(() => { add('open_timeout'); add('alsa_stuck'); });
        (pcm.match(/(?:A\.why|\*reason) = "([a-z_]+)"/g) || []).forEach(s => add(/"([a-z_]+)"/.exec(s)[1]));
        (main.match(/cd_pcm_disable\("([a-z_]+)"\)/g) || []).forEach(s => add(/"([a-z_]+)"/.exec(s)[1]));
        const got = Object.keys(seen).sort();
        assert.deepStrictEqual(got, ['alsa_load', 'alsa_stuck', 'alsa_symbols', 'alsa_write', 'device_open', 'env', 'open_timeout', 'params', 'smartx_lock', 'stalled']);
        got.forEach(r => assert.ok(Object.prototype.hasOwnProperty.call(P.PCM_FAILURES, r), r));
        Object.keys(P.PCM_FAILURES).forEach(r => assert.ok(seen[r], 'table reason the player never prints: ' + r));
    });
    it('lock.mode is printed as an octal string, and such lines pass the schema', () => {
        assert.ok(player.indexOf('\\"mode\\":\\"%04o\\"') >= 0, 'player prints mode "%04o"');
        // as pcm_emit_r_locked prints them: ready with a lock, failed smartx_lock without a lock file, no route
        const ready = JSON.parse('{"ev":"audioOut","state":"ready","route":"media_sink","device":"smartx:X","bufferMs":160,"periodMs":40,"lock":{"state":"made","uid":0,"gid":2023,"mode":"0660"}}');
        const v = P.validateEvent('audioOut', ready);
        assert.ok(v.ok, JSON.stringify(v));
        assert.strictEqual(v.value.lock.mode, '0660');
        const miss = P.validateEvent('audioOut', JSON.parse('{"ev":"audioOut","state":"failed","route":"carlife","device":"plug:smartx:Y","reason":"smartx_lock","lock":{"state":"missing","uid":null,"gid":null,"mode":null,"detail":"missing_gid"}}'));
        assert.ok(miss.ok, JSON.stringify(miss));
        assert.ok(P.validateEvent('audioOut', JSON.parse('{"ev":"audioOut","state":"off","route":null,"device":null}')).ok);
        assert.ok(!P.validateEvent('audioOut', { ev: 'audioOut', state: 'ready', lock: { mode: 432 } }).ok, 'a number is not the contract');
        // status.pcm as cd_player_status prints it (lock without uid), and hello.pcm when libasound is missing
        const st = P.validateReply('status', JSON.parse('{"route":"pcm","pcm":{"on":true,"route":"media_sink","device":"smartx:X","state":"playing","reason":null,"err":0,"clock":"pcm","opens":1,"writtenFrames":48000,"silenceFrames":0,"lateFrames":0,"delayMs":160,"bufferMs":160,"periodMs":40,"ringMs":640,"xruns":0,"recoverFails":0,"starves":0,"starveMs":0,"stalls":0,"snaps":0,"driftMs":-2,"lock":{"state":"ok","gid":2023,"mode":"0660"}}}'));
        assert.ok(st.ok, JSON.stringify(st));
        assert.strictEqual(st.value.pcm.writtenFrames, 48000);
        assert.deepStrictEqual(P.helloPcm({ pcm: JSON.parse('{"ok":false,"reason":"alsa_load","routes":["media_sink","carlife"],"smartxGid":null}') }), { ok: false, reason: 'alsa_load', routes: ['media_sink', 'carlife'] });
    });
});
