#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// FAKE player: speaks the target player protocol (docs/PLAYER_CLIENT.md) on two sockets and
// "plays" by writing the synthetic MGVF test pattern (dev/mgvf: Pattern + Writer, the same logic as
// dev/mgvf/fake_writer.js). It never fetches the session URL. Development and tests only.
//
//   node dev/fake_player.js [--sock PATH] [--ctl PATH] [--shm-dir DIR] [--name cinedrive]
//                           [--size 1280x720] [--fps 30] [--duration-ms N] [--step-ms N] [--audio SET] [--legacy-audio] [--quiet]
//   sock     player.sock (UI);   default $CINEDRIVE_PLAYER_SOCK, else <os tmp>/cinedrive-fake/player.sock
//   ctl      player-ctl.sock (Core); default $CINEDRIVE_PLAYER_CTL_SOCK, else <os tmp>/cinedrive-fake/player-ctl.sock
//   shm-dir  where mgu-video-<name> is written; default $CINEDRIVE_SHM_DIR, else <repo>/.dev/shm (emulator mapping)
//   audio    the FIXTURE tracks `info` lists (AUDIO below; no sound is made): none (default), several, one, unplayable,
//            default-ac3, titles, ac3-only; also $CINEDRIVE_FAKE_AUDIO. Like the 0.1.6 player (ADR-0033, PLAYER.md
//            §4.3a) every track carries `playable` and `transcode`: AAC is copied, AC-3, E-AC-3, DTS, TrueHD, MP3, MP2,
//            Opus, Vorbis, FLAC and PCM are "turned into AAC", anything else (WMA in `unplayable`) is not playable.
//            Picked like the real player: the asked one, else in audioLangs' order the first playable one of that
//            language (AAC before a made one), else the first AAC one, else the first playable one; without one the
//            session fails with unsupported_audio_codec after `info`
//   legacy-audio  a 0.1.5 player: no `audio_transcode` cap, no playable/transcode fields, AAC only (also
//            $CINEDRIVE_FAKE_LEGACY_AUDIO=1)
//   duration-ms  length of every fake title (default 600000); step-ms  delay of each startup state (default 60)
//
// Implemented: hello, open {session}, play, pause, seek {ms|deltaMs}, stop, video {on}, clock, offset,
// audioCut (always no_audio/none), rebuffer (applied: false), suspend, resume, status, quit; events state (with from, flags), flags, info, video, time (4/s),
// error. No sound. selectAudio/audioPlayer/stats ->
// not_implemented, as in the PoC. Video frames are written only while video is on (park gate).

const os = require('os'), path = require('path');
const mgvf = require('./mgvf/mgvf');
const { Pattern } = require('./mgvf/pattern');
const P = require('../packages/player_client/player_schemas');
const { langCode } = require('../packages/providers/common/lang_codes');
const { createFakeServer, fakeError } = require('./lib/fake_jsonl_server');

const VERSION = '0.1.0-fake';
const track = (index, lang, codec, channels, def) => ({ index: index, codec: codec, channels: channels, default: def === true, lang: lang });
const AUDIO = {
    none: [],
    several: [track(1, 'rus', 'aac', 2, true), track(2, 'rus', 'ac3', 6), track(3, 'ukr', 'aac', 2), track(4, 'eng', 'aac', 6), track(5, 'eng', 'dts', 6)],
    one: [track(1, 'rus', 'aac', 2, true)],
    unplayable: [track(1, 'rus', 'wmav2', 2, true), track(2, 'eng', 'cook', 2)],
    'default-ac3': [track(1, 'rus', 'ac3', 6, true), track(2, 'eng', 'aac', 2)],
    titles: [track(1, 'eng', 'aac', 2, true), track(2, 'rus', 'ac3', 6), track(3, 'rus', 'aac', 2), track(4, 'rus', 'aac', 2)],
    'ac3-only': [track(1, 'rus', 'ac3', 6, true), track(2, 'eng', 'dts', 6), track(3, 'eng', 'eac3', 6)]
};
// what the 0.1.6 player turns into AAC (native/player/src/atrans.c cd_at_codec_ok; PCM by its prefix)
const MADE = ['ac3', 'eac3', 'dts', 'truehd', 'mp3', 'mp2', 'opus', 'vorbis', 'flac'];
const made = codec => MADE.indexOf(codec) >= 0 || /^pcm_/.test(codec);
['Original', 'Дубляж 5.1', 'Дубляж [FIXTURE]', 'Многоголосый закадровый перевод студии FIXTURE, полная версия'].forEach((t, i) => { AUDIO.titles[i].title = t; });

function mkdirp(dir) {
    const fs = require('fs');
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

function createFakePlayer(opts) {
    opts = opts || {};
    const log = opts.log || (() => {});
    const w = opts.w || 1280, h = opts.h || 720, fps = opts.fps || 30;
    const durationMs = opts.durationMs > 0 ? opts.durationMs : 600000;
    const stepMs = opts.stepMs >= 0 ? opts.stepMs : 60;
    const shmDir = opts.shmDir || mgvf.defaultShmDir(process.env);
    const name = opts.name || 'cinedrive', legacy = opts.legacyAudio === true;
    const audio = AUDIO[opts.audio || 'none'].map(x => (legacy ? x : Object.assign({}, x, { playable: x.codec === 'aac' || made(x.codec), transcode: made(x.codec) })));
    const ok = x => !!x && (legacy ? x.codec === 'aac' : x.playable);
    const sessions = new Map();          // token -> {expiresAt, used, title, hasAuth}
    let ui = null, uiSrv = null, ctlSrv = null, writer = null, pattern = null, frameBuf = null;
    let timer = null, timeTimer = null, pending = [];
    const st = { state: 'Idle', posAnchor: 0, monoAnchor: 0, intentPlay: true, videoOn: false, offsetMs: 0, frames: 0, sessionTitle: null, sawFirstFrame: false, lastFramePos: -1 };
    const flags = () => ({ videoGated: !st.videoOn, reconnecting: false, degraded: true });
    const now = () => Date.now();

    function emit(n, body) { if (ui && !ui.closed) ui.event(n, body); }
    function setState(to, reason) {
        const from = st.state;
        if (from === to) return;
        if (st.state === 'Playing') st.posAnchor = pos();
        st.state = to;
        st.monoAnchor = now();
        const b = { state: to, from: from, flags: flags() };
        if (reason) b.reason = reason;
        emit('state', b);
    }
    function pos() {
        const p = st.state === 'Playing' ? st.posAnchor + (now() - st.monoAnchor) : st.posAnchor;
        return Math.max(0, Math.min(durationMs, Math.floor(p)));
    }
    function later(fn, ms) { const t = setTimeout(() => { pending = pending.filter(x => x !== t); fn(); }, ms); pending.push(t); }
    function clearPending() { pending.forEach(clearTimeout); pending = []; }

    function writeFrame() {
        const p = pos();
        if (!writer) {
            mkdirp(shmDir);
            writer = new mgvf.Writer(path.join(shmDir, mgvf.FILE_PREFIX + name), { w: w, h: h, nslot: 3, matrix: 1, range: 0 });
            pattern = new Pattern(w, h, 1, 0);
            frameBuf = Buffer.alloc(writer.frameSize);
        }
        writer.write(pattern.frame(Math.floor(p * fps / 1000) >>> 0, frameBuf));
        st.frames++;
        st.lastFramePos = p;
    }
    function tick() {
        if (st.state === 'Idle' || st.state === 'Error') return;
        if (!st.sawFirstFrame && ['Ready', 'Playing', 'Paused'].indexOf(st.state) >= 0) {
            st.sawFirstFrame = true;
            emit('video', { w: w, h: h, path: '/dev/shm/' + mgvf.FILE_PREFIX + name, matrix: 'bt709', range: 'limited', fill: false });
        }
        if (st.videoOn && st.sawFirstFrame && (st.state === 'Playing' || st.lastFramePos !== pos())) writeFrame();
        if (st.state === 'Playing' && pos() >= durationMs) { st.posAnchor = durationMs; setState('Ended', 'eos'); emitTime(); }
    }
    function emitTime() { emit('time', { posMs: pos(), durationMs: durationMs, bufferedMs: Math.min(6000, durationMs - pos()) }); }
    function startLoops() {
        stopLoops();
        timer = setInterval(tick, Math.round(1000 / fps));
        timeTimer = setInterval(() => { if (st.state === 'Playing') emitTime(); }, 250);
    }
    function stopLoops() { if (timer) clearInterval(timer); if (timeTimer) clearInterval(timeTimer); timer = timeTimer = null; }
    function stopSession(reason) {
        clearPending();
        stopLoops();
        st.posAnchor = 0;
        st.sawFirstFrame = false;
        st.lastFramePos = -1;
        setState('Idle', reason);
    }
    function settle() { setState(st.intentPlay ? 'Playing' : 'Paused'); }

    const UI = {
        open(a) {
            const s = sessions.get(a.session);
            if (!s || s.used || s.expiresAt < now()) throw fakeError('bad_session', 'session');
            s.used = true;
            if (st.state !== 'Idle') stopSession('reopen');
            st.intentPlay = a.autoplay !== false;
            st.posAnchor = Math.min(durationMs, a.startMs || 0);
            st.sessionTitle = s.title;
            const inLang = l => x => ok(x) && langCode(x.lang) === langCode(l), aac = x => ok(x) && x.codec === 'aac';
            const places = a.audioTrack !== undefined ? [a.audioTrack] : [].concat.apply([], (a.audioLangs || []).map(l => [audio.findIndex(x => aac(x) && inLang(l)(x)), audio.findIndex(inLang(l))]))
                .concat(audio.findIndex(aac), audio.findIndex(ok)).filter(i => i >= 0);
            const at = places.length ? places[0] : -1;
            const deaf = audio.length > 0 && !ok(audio[at]);
            startLoops();
            setState('Resolving');
            later(() => { setState('Connecting'); later(() => {
                setState('Buffering');
                emit('info', { durationMs: durationMs, container: 'fake', video: { codec: 'h264', profile: 'FAKE', w: w, h: h, fps: fps, decoder: 'sw', pixfmt: 'yuv420p' }, audio: audio.map((x, i) => Object.assign({ selected: i === at }, x)), subs: [] });
                if (deaf) { emit('error', { code: 'unsupported_audio_codec', retriable: false, detail: (audio[at] || audio[0]).codec }); setState('Error', 'unsupported_audio_codec'); return; }
                later(() => setState(st.intentPlay ? 'Playing' : 'Ready'), stepMs);
            }, stepMs); }, stepMs);
            return {};
        },
        play() {
            if (['Resolving', 'Connecting', 'Buffering', 'Seeking', 'Reconnecting'].indexOf(st.state) >= 0) { st.intentPlay = true; return {}; }
            if (['Ready', 'Paused', 'Playing'].indexOf(st.state) < 0) throw fakeError('bad_state');
            st.intentPlay = true; setState('Playing'); return {};
        },
        pause() {
            if (['Resolving', 'Connecting', 'Seeking', 'Reconnecting'].indexOf(st.state) >= 0) { st.intentPlay = false; return {}; }
            if (['Ready', 'Paused', 'Playing', 'Buffering'].indexOf(st.state) < 0) throw fakeError('bad_state');
            st.intentPlay = false; setState('Paused'); return {};
        },
        seek(a) {
            if ((a.ms === undefined) === (a.deltaMs === undefined)) throw fakeError('bad_request', 'seek');
            if (['Buffering', 'Ready', 'Playing', 'Paused', 'Seeking', 'Reconnecting', 'Ended'].indexOf(st.state) < 0) throw fakeError('bad_state');
            const target = a.ms !== undefined ? a.ms : pos() + a.deltaMs;
            if (st.state !== 'Seeking') setState('Seeking');
            st.posAnchor = Math.max(0, Math.min(durationMs, target));
            clearPending();
            later(() => { setState('Buffering'); later(() => { settle(); emitTime(); }, stepMs); }, stepMs);
            return {};
        },
        stop() { stopSession('stop'); return {}; },
        suspend() {
            if (st.state === 'Suspended') return {};
            if (['Buffering', 'Ready', 'Playing', 'Paused'].indexOf(st.state) < 0) throw fakeError('bad_state');
            clearPending(); setState('Suspended'); return {};
        },
        resume() { if (st.state !== 'Suspended') throw fakeError('bad_state'); st.intentPlay = false; setState('Paused'); return {}; },
        video(a) {
            if (st.videoOn !== a.on) { st.videoOn = a.on; st.lastFramePos = -1; emit('flags', { flags: flags() }); }
            return {};
        },
        clock() { return { applied: false, why: 'file' }; },
        audioCut() { throw st.state === 'Playing' ? fakeError('no_audio', 'none') : fakeError('bad_state'); },
        rebuffer() { if (st.state !== 'Playing') throw fakeError('bad_state'); return { applied: false }; },
        offset(a) { st.offsetMs = a.ms; return {}; },
        status() {
            return { state: st.state, posMs: pos(), durationMs: st.state === 'Idle' ? 0 : durationMs, bufferedMs: 6000, videoOn: st.videoOn, flags: flags(), frames: { shown: st.frames }, offsetMs: st.offsetMs };
        },
        quit() { stopSession('quit'); if (opts.onQuit) setImmediate(opts.onQuit); return {}; },
        selectAudio() { throw fakeError('not_implemented'); },
        audioPlayer() { throw fakeError('not_implemented'); },
        stats() { throw fakeError('not_implemented'); }
    };
    const CTL = {
        'session.open'(a) {
            if (sessions.size > 64) sessions.forEach((s, k) => { if (s.used || s.expiresAt < now()) sessions.delete(k); });
            // the URL and the credentials are accepted and dropped: the fake never connects anywhere
            sessions.set(a.session, { expiresAt: now() + (a.ttlMs || 60000), used: false, title: a.title || null, hasAuth: !!a.auth });
            return { expiresInMs: a.ttlMs || 60000 };
        },
        'session.revoke'(a) { return { revoked: sessions.delete(a.session) }; },
        status() { return { state: st.state, sessions: sessions.size }; }
    };

    function dispatch(table, schema, cmd, args) {
        if (!Object.prototype.hasOwnProperty.call(table, cmd)) throw fakeError('unknown_cmd');
        if (Object.prototype.hasOwnProperty.call(schema, cmd)) {
            const v = P.validateCommand(schema, cmd, args);
            if (!v.ok) throw fakeError('bad_request', v.field);
            args = v.value;
        }
        return table[cmd](args);
    }

    async function start() {
        uiSrv = createFakeServer({
            path: opts.sockPath, proto: P.PROTO, version: VERSION, caps: ['sw', 'fake', 'audio_cut', 'audio_langs'].concat(legacy ? [] : ['audio_transcode']), helloMode: 'reply', maxClients: 1, log: log,
            handle: (cmd, args) => dispatch(UI, P.COMMANDS, cmd, args),
            onReady: conn => { ui = conn; },
            onClose: conn => { if (ui === conn) { ui = null; stopSession('client_gone'); } }
        });
        ctlSrv = createFakeServer({
            path: opts.ctlPath, proto: P.PROTO, version: VERSION, caps: ['sessions'].concat(legacy ? [] : ['audio_transcode']), helloMode: 'close', log: log,
            handle: (cmd, args) => dispatch(CTL, P.CTL_COMMANDS, cmd, args)
        });
        await uiSrv.listen();
        await ctlSrv.listen();
        log('fake player: listening');
    }
    async function stop() {
        stopSession('shutdown');
        if (uiSrv) await uiSrv.close();
        if (ctlSrv) await ctlSrv.close();
        uiSrv = ctlSrv = null;
        if (writer) { writer.close(); writer = null; }
    }
    return { start: start, stop: stop, get state() { return st.state; }, get frames() { return st.frames; }, get file() { return path.join(shmDir, mgvf.FILE_PREFIX + name); }, sessions: sessions };
}

function parseArgs(argv, env) {
    env = env || process.env;
    const base = path.join(os.tmpdir(), 'cinedrive-fake');
    const o = { sockPath: env.CINEDRIVE_PLAYER_SOCK || path.join(base, 'player.sock'), ctlPath: env.CINEDRIVE_PLAYER_CTL_SOCK || path.join(base, 'player-ctl.sock'), shmDir: mgvf.defaultShmDir(env), name: 'cinedrive', w: 1280, h: 720, fps: 30, durationMs: 600000, stepMs: 60, audio: env.CINEDRIVE_FAKE_AUDIO || 'none', legacyAudio: env.CINEDRIVE_FAKE_LEGACY_AUDIO === '1', quiet: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], v = () => { if (i + 1 >= argv.length) throw new Error(a + ' needs a value'); return argv[++i]; };
        if (a === '--sock') o.sockPath = path.resolve(v());
        else if (a === '--ctl') o.ctlPath = path.resolve(v());
        else if (a === '--shm-dir') o.shmDir = path.resolve(v());
        else if (a === '--name') o.name = v();
        else if (a === '--size') { const m = /^(\d+)x(\d+)$/.exec(v()); if (!m) throw new Error('--size WxH'); o.w = Number(m[1]); o.h = Number(m[2]); }
        else if (a === '--fps') o.fps = Number(v());
        else if (a === '--duration-ms') o.durationMs = Number(v());
        else if (a === '--step-ms') o.stepMs = Number(v());
        else if (a === '--audio') o.audio = v();
        else if (a === '--legacy-audio') o.legacyAudio = true;
        else if (a === '--quiet') o.quiet = true;
        else throw new Error('unknown option ' + a);
    }
    const ne = mgvf.nameError(o.name);
    if (ne) throw new Error('--name: ' + ne);
    if (!(o.w % 2 === 0 && o.h % 2 === 0 && o.w >= 16 && o.h >= 16 && o.w <= 2048 && o.h <= 2048)) throw new Error('--size: even, 16..2048');
    if (!Object.prototype.hasOwnProperty.call(AUDIO, o.audio)) throw new Error('--audio ' + Object.keys(AUDIO).join('|'));
    if (!(o.fps > 0 && o.fps <= 60)) throw new Error('--fps 1..60');
    if (!(o.durationMs >= 1000 && o.durationMs <= 864000000)) throw new Error('--duration-ms 1000..864000000');
    if (!(o.stepMs >= 0 && o.stepMs <= 10000)) throw new Error('--step-ms 0..10000');
    [o.sockPath, o.ctlPath].forEach(p => { if (Buffer.byteLength(p) > 100) throw new Error('socket path too long (> 100 bytes): ' + p); });
    return o;
}

module.exports = { createFakePlayer: createFakePlayer, parseArgs: parseArgs, VERSION: VERSION };

if (require.main === module) {
    let o;
    try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error('fake_player: ' + e.message); process.exit(2); }
    mkdirp(path.dirname(o.sockPath)); mkdirp(path.dirname(o.ctlPath)); mkdirp(o.shmDir);
    o.log = o.quiet ? null : s => console.log(s);
    let p;
    o.onQuit = () => p.stop().then(() => process.exit(0));
    p = createFakePlayer(o);
    p.start().then(() => { if (!o.quiet) console.log('fake player: ' + o.sockPath + ' ctl ' + o.ctlPath + ' frames ' + p.file); }, e => { console.error('fake_player: ' + e.message); process.exit(1); });
    const stop = () => p.stop().then(() => process.exit(0));
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
