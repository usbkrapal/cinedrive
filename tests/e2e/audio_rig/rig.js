// SPDX-License-Identifier: MIT
'use strict';
// Audio rig: ONE case, inside the container (run.js starts it). REAL player binary, player client, audio
// bridge and MguMediaAudio from --code; FAKE car (fake_car.js), FAKE Core (session.open only), FAKE file server.
//   node rig.js --case seek/normal --code DIR --player BIN --film DIR --media-dir DIR --out FILE.json
//               [--long S] [--car k=v,...] [--player-args "..."] [--link MBIT] [--samples FILE]
const fs = require('fs'), http = require('http'), net = require('net'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const { createFakeCar, monoNow } = require('./fake_car');
const { measure } = require('./measure');
const { getCase, judge, isCarFreeze } = require('./cases');

const arg = {};
for (let i = 2; i < process.argv.length; i += 2) arg[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const C = getCase(arg.case);
const film = JSON.parse(fs.readFileSync(path.join(arg.film, 'film.json'), 'utf8'));
const code = p => require(path.join(path.resolve(arg.code), p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const T0 = monoNow(), WALL0 = Date.now();
const log = s => console.log('[' + ((monoNow() - T0) / 1000).toFixed(2) + '] ' + s);
const audioOnly = C.scenario.video === false;
if (film.audio2) film.audio = film.audio.concat(film.audio2);            // the car film: tracks 2 and 3 are film2's

/* ---- FAKE file server with a link speed ---- */
function serve(file, link, firstByteMs) {
    const size = fs.statSync(file).size, t0 = monoNow(), fd = fs.openSync(file, 'r');
    let sent = 0, budgetAt = monoNow(), budget = 0;
    const rate = () => (typeof link === 'function' ? link((monoNow() - t0) / 1000) : link) * 125;     // bytes per ms
    const srv = http.createServer((q, r) => {
        const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
        let o = m ? +m[1] : 0, dead = false, full = false;
        const end = m && m[2] ? Math.min(size, +m[2] + 1) : size;
        if (o >= size) { r.writeHead(416, { 'content-range': 'bytes */' + size }); r.end(); return; }
        r.writeHead(m ? 206 : 200, Object.assign({ 'content-length': end - o, 'accept-ranges': 'bytes', 'content-type': /mp4$/.test(file) ? 'video/mp4' : 'video/x-matroska' }, m ? { 'content-range': 'bytes ' + o + '-' + (end - 1) + '/' + size } : {}));
        if (q.method === 'HEAD') { r.end(); return; }
        const done = () => { dead = true; clearInterval(tm); };
        r.on('close', done); r.on('error', done); r.on('drain', () => { full = false; });
        const from = monoNow() + (firstByteMs || 0), tm = setInterval(() => {
            const now = monoNow();
            if (now < from) return;
            budget = Math.min(budget + (now - budgetAt) * rate(), rate() * 60 + 1); budgetAt = now;
            while (!dead && !full && budget > 0 && o < end) {
                const b = Buffer.alloc(Math.min(32768, Math.ceil(budget), end - o));
                fs.readSync(fd, b, 0, b.length, o);
                o += b.length; budget -= b.length; sent += b.length;
                full = !r.write(b);
            }
            if (!dead && o >= end) { done(); r.end(); }
        }, 10);
    });
    return new Promise(res => srv.listen(0, '127.0.0.1', () => res({ port: srv.address().port, sent: () => sent })));
}

/* ---- the picture really shown: frame number from the MGVF file ---- */
function pictureReader(file, bits) {
    let fd = null;
    const h = Buffer.alloc(64), h2 = Buffer.alloc(64);
    return () => {
        try {
            if (fd === null) fd = fs.openSync(file, 'r');
            if (fs.readSync(fd, h, 0, 64, 0) < 64 || h.readUInt32LE(0) !== 0x4656474d) return null;
            const w = h.readUInt32LE(8), hh = h.readUInt32LE(12), seq = h.readUInt32LE(16), slot = h.readUInt32LE(20);
            if (!seq || !w) return null;
            const row = Buffer.alloc(w);
            fs.readSync(fd, row, 0, w, 64 + slot * (w * hh * 3 / 2) + Math.round(16 * hh / 360) * w);
            fs.readSync(fd, h2, 0, 64, 0);
            if (h2.readUInt32LE(16) - seq > 1) return undefined;       // overwritten while reading
            const cell = i => row[Math.floor((i + 0.5) * w / (bits + 4))] > 125 ? 1 : 0;
            let n = 0, par = 0;
            for (let i = 0; i < bits; i++) { const b = cell(2 + i); n = n * 2 + b; par ^= b; }
            if (!cell(0) || cell(1) || cell(bits + 2) !== par || cell(bits + 3) === par) return null;   // black or not our film
            return n;
        } catch (e) { return null; }
    };
}
function treeBytes(d) {
    let n = 0;
    try { fs.readdirSync(d).forEach(x => { const p = path.join(d, x); try { const s = fs.lstatSync(p); n += s.isDirectory() ? treeBytes(p) : s.size; } catch (e) { /* gone */ } }); } catch (e) { /* gone */ }
    return n;
}

async function main() {
    const { createMguMediaAudio } = code('packages/platform/media_audio_mgu');
    const { bindAudioToPlayer } = code('packages/platform/media_audio_bridge');
    const { connectPlayer } = code('packages/player_client/player_client');
    const appJson = JSON.parse(fs.readFileSync(path.join(arg.code, 'apps/cinedrive/app.json'), 'utf8'));
    const result = { case: C.id, version: appJson.version, error: null, peak: { tmpfsMB: 0, playerMB: 0, nodeMB: 0 } };

    const d = fs.mkdtempSync('/tmp/rig-'), mgvf = '/dev/shm/mgu-video-rig' + process.pid;
    const pr = cp.spawn(arg.player, ['--socket', d + '/p.sock', '--ctl-socket', d + '/c.sock', '--mgvf', mgvf, '--media-dir', arg['media-dir'], '--hw', 'off']
        .concat((arg['player-args'] || '').split(/\s+/).filter(Boolean)), { stdio: ['ignore', 'ignore', fs.openSync(arg.out.replace(/\.json$/, '') + '.player.log', 'w')] });
    let playerExit = null;
    pr.on('exit', (c, s) => { playerExit = 'player exited: ' + (s || c); });
    pr.on('error', e => { playerExit = 'player: ' + e.message; });
    for (let i = 0; !(fs.existsSync(d + '/c.sock') && fs.existsSync(d + '/p.sock')); i++) { if (playerExit || i > 300) throw new Error(playerExit || 'the player made no sockets'); await sleep(50); }

    const link = arg.link ? +arg.link : C.variant.link !== undefined ? C.variant.link : 20;
    const servers = {};
    const serverOf = async name => servers[name] || (servers[name] = await serve(path.join(arg.film, name), link, C.variant.firstByteMs));
    let filmFile = C.scenario.file || (film.files ? 'film.mp4' : 'film.mkv');
    const srv = await serverOf(filmFile);
    const ctl = net.connect(d + '/c.sock');
    let ctlId = 1;
    ctl.on('data', () => {}); ctl.on('error', () => {});
    ctl.write(JSON.stringify({ id: ctlId++, cmd: 'hello', proto: 1, app: 'cinedrive-core' }) + '\n');
    // --audio-tag on: Core's tag for the car's media display (always built since 0.1.7), a FIXTURE title and a 30 KB FIXTURE "poster"
    const audioTag = arg['audio-tag'] === 'on' ? code('packages/core/car_media_tag.js').buildId3({ title: 'FIXTURE Фильм',
        jpeg: Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(30000, 0x46), Buffer.from([0xff, 0xd9])]) }).toString('base64') : null;
    /** What Core's playback.prepare does, without Core. */
    async function session() {
        const tok = crypto.randomBytes(16).toString('hex'), sv = await serverOf(filmFile);
        const so = { id: ctlId++, cmd: 'session.open', session: tok, url: 'http://127.0.0.1:' + sv.port + '/' + filmFile };
        if (audioTag) so.audioTag = audioTag;
        ctl.write(JSON.stringify(so) + '\n');
        await sleep(150);
        return tok;
    }

    const carConfig = Object.assign({}, C.variant.car);
    (arg.car || '').split(',').filter(Boolean).forEach(kv => { const i = kv.indexOf('='), v = kv.slice(i + 1); carConfig[kv.slice(0, i)] = v === 'true' ? true : v === 'false' ? false : isNaN(+v) ? v : +v; });
    const car = createFakeCar({ film: film, appJson: appJson, log: log }, carConfig);
    const say = l => m => log('app ' + l + ': ' + m);
    const audio = createMguMediaAudio({ signals: car.signals, log: { debug: say('debug'), info: say('info'), warn: say('warn'), error: say('error') }, mediaDir: arg['media-dir'].replace(/\/*$/, '/') });

    const client = await connectPlayer({ path: d + '/p.sock', version: appJson.version });
    const st = { state: 'Idle', pos: 0, posAt: monoNow(), info: null, want: false, track: 0, trackAt: 0, paused: false, errors: [], ui: 0, videoOff: false };
    client.on('state', e => { log('player ' + e.state + (e.reason ? ' (' + e.reason + ')' : '')); st.state = e.state; });
    client.on('time', e => { st.pos = st.ui = e.posMs; st.posAt = monoNow(); });
    client.on('info', e => { st.info = e; });
    client.on('audioFile', e => log('player audioFile ' + JSON.stringify(Object.assign({}, e, { path: String(e.path).split('/').pop() }))));
    client.on('playerError', e => { st.errors.push(e.code); log('player error ' + JSON.stringify(e)); });
    const bindNow = () => bindAudioToPlayer(audio, client, { log: { info: say('info'), warn: say('warn') }, onError: e => { st.errors.push(e.code); log('bridge error ' + JSON.stringify(e)); }, onRouteLost: r => log('bridge routeLost ' + r) });
    let bind = bindNow();

    /* ---- sampler ---- */
    const samples = [], actions = [], readPic = pictureReader(mgvf, film.codeBits || 16), frameMs = 1000 / film.fps;
    let shown = null, wrongTrack = 0, lastSound = null, lastT = null;
    const sampler = setInterval(() => {
        const t = monoNow(), h = car.heard();
        let pic = null, n = 0;
        if (st.videoOff) shown = null;
        if (audioOnly || st.videoOff) { pic = st.pos + (st.state === 'Playing' ? Math.min(300, t - st.posAt) : 0); n = st.pos; }
        else {
            const f = readPic();
            if (f === null) shown = null; else if (f !== undefined && (!shown || shown.n !== f)) shown = { n: f, t: t };
            if (shown) { pic = film.video0Ms + shown.n * frameMs + Math.min(frameMs, t - shown.t); n = shown.n; }
        }
        samples.push({ t: t, pic: pic, n: n, snd: h ? (h.filmMs === null ? NaN : h.filmMs) : null, open: h ? h.open : -1, pos: st.pos, want: st.want && st.state !== 'Ended' && !(film.files && pic > film.audio[st.track].endMs), paused: st.paused });
        if (h && h.filmMs !== null) { lastSound = h.filmMs; if (st.want && h.track !== st.track && lastT !== null && t - st.trackAt > 2000) wrongTrack += t - lastT; }
        lastT = t;
    }, 20);
    const gauge = setInterval(() => {
        const p = result.peak;
        p.tmpfsMB = Math.max(p.tmpfsMB, treeBytes(arg['media-dir']) / 1048576);
        try { p.playerMB = Math.max(p.playerMB, +/VmHWM:\s+(\d+)/.exec(fs.readFileSync('/proc/' + pr.pid + '/status', 'utf8'))[1] / 1024); } catch (e) { /* gone */ }
    }, 100);

    /* ---- the user ---- */
    const act = (kind, targetMs) => { const a = { t: monoNow(), kind: kind }; if (targetMs !== undefined) a.targetMs = targetMs; actions.push(a); log('--- ' + kind + (targetMs !== undefined ? ' to ' + Math.round(targetMs) : '')); };
    async function open(startMs, track) {
        const a = { session: await session(), startMs: startMs, autoplay: true };
        if (track !== undefined) a.audioTrack = track;
        await client.open(a);
        await client.video(!audioOnly && !st.videoOff);
    }
    let seekBase = null, seekBaseAt = 0, place = null;
    const facts = {}, scenarioFailures = [];
    // does this version's player screen send the shown place or only the step?
    const seekAbsolute = !/cmd\('seek', \{ deltaMs: sec \* 1000 \}\)/.test(fs.readFileSync(path.join(arg.code, 'apps/cinedrive/screen_player.js'), 'utf8'));
    const x = {
        longS: +(arg.long || 300), sleep: sleep,
        play: async s => { const e = monoNow() + s * 1000; while (monoNow() < e) { if (playerExit) throw new Error(playerExit); await sleep(100); } },
        // the target is what screen_player.js shows: quick presses add up, also while the player still seeks
        seek: async a => {
            const base = seekBase !== null && monoNow() - seekBaseAt < 1500 && st.state !== 'Playing' ? seekBase : st.pos;
            const target = Math.max(0, a.ms !== undefined ? a.ms : base + a.deltaMs);
            seekBase = target; seekBaseAt = monoNow();
            act('seek', target);
            await client.seek(a);
        },
        pause: async () => { log('--- pause'); st.want = false; st.paused = true; await client.pause(); },
        resume: async () => { act('resume', place ? place.ms : undefined); if (place) { actions[actions.length - 1].place = place; place = null; } st.want = true; st.paused = false; await client.play(); },
        // as screen_player.js nextAudio(): a new session from the current position, the same bridge. 0.1.3 sends
        // info.audio[n].index; since 0.1.4 (player capability audio_cut) it is the position in info.audio
        track: async n => {
            const l = (st.info && st.info.audio) || [];
            if (!l[n]) throw new Error('no audio track ' + n + ' in info');
            act('track ' + n, st.pos); st.track = n;
            if (film.files) actions[actions.length - 1].newFile = true;
            st.trackAt = monoNow();
            const caps = (client.hello && client.hello.caps) || [];
            await open(Math.round(st.pos), caps.indexOf('audio_cut') >= 0 ? n : l[n].index);
        },
        // the car takes the sound; when it is back the user presses play if the app paused the film
        routeLoss: async s => {
            log('--- route loss ' + s + ' s'); st.want = false;
            car.routeLoss(s * 1000);
            await sleep(s * 1000 + 1000);
            act('route back'); st.want = true;
            if (st.state === 'Paused' || st.state === 'Suspended') await client.play();
        },
        /* ---- the car film (carcases.js) ---- */
        durationMs: film.durationMs, car: car, now: monoNow, state: () => st.state, pos: () => st.pos, errors: () => st.errors,
        picture: () => (samples.length ? samples[samples.length - 1].pic : null),
        pictureHidden: () => readPic() === null, frame: () => readPic(),
        fact: (k, v) => { facts[k] = v; log('FACT ' + k + ': ' + v); },
        expect: (ok, text) => { if (!ok) { scenarioFailures.push(text); log('NOT OK ' + text); } },
        /** the film should not play from here on (the car or the drive gate stops it) */
        idle: () => { st.want = false; },
        /** the next resume must go on at this place */
        expectPlace: (ms, tol, what) => { place = { ms: ms, tol: tol, what: what }; },
        jump: async (deltaMs, ms) => {
            const target = ms !== undefined ? ms : st.pos + deltaMs;
            act('seek', target);
            await client.seek(ms !== undefined ? { ms: Math.round(ms) } : { deltaMs: deltaMs });
        },
        // as screen_player.js seek(): the shown time moves at once, the player gets the same step
        press: async (sec, times, gapMs) => {
            const from = st.ui, sent = [];
            for (let i = 1; i <= times; i++) {
                st.ui = Math.max(0, st.ui + sec * 1000);
                act('seek', from + i * sec * 1000);
                sent.push(client.seek(seekAbsolute ? { ms: Math.round(st.ui) } : { deltaMs: sec * 1000 }).catch(e => { scenarioFailures.push('seek refused: ' + e.code); }));
                if (i < times) await sleep(gapMs);
            }
            await Promise.all(sent);
        },
        waitState: async (states, maxMs, t0) => { while (monoNow() - t0 < maxMs) { if (states.indexOf(st.state) >= 0) return Math.round(monoNow() - t0); await sleep(10); } return null; },
        waitSound: async (maxMs, t0) => { while (monoNow() - t0 < maxMs) { const h = car.heard(); if (h && h.filmMs !== null) return Math.round(monoNow() - t0); await sleep(10); } return null; },
        /** silence since t0, ms (also where the picture is being waited for) */
        silence: t0 => samples.reduce((n, s, i) => n + (i && s.t >= t0 && s.snd === null ? s.t - samples[i - 1].t : 0), 0),
        nextPlayFile: async maxMs => {
            const n = car.stats.playFile, t0 = monoNow();
            while (car.stats.playFile === n) { if (monoNow() - t0 > maxMs) throw new Error('no file change'); await sleep(2); }
            await sleep(40);
            return 40;
        },
        // leaving the player screen and opening another film: the same process, player connection and car audio
        otherFilm: async (name, startMs) => {
            st.want = false;
            client.video(false).catch(() => {}); client.stop().catch(() => {});
            bind.unbind();
            await sleep(1500);
            x.expect(car.heard() === null, 'the old film still sounds 1.5 s after leaving it');
            const second = film.files[name].firstFrame > 0;
            filmFile = name; st.track = second ? 2 : 0; st.trackAt = monoNow();
            act('start', startMs + (second ? film.film2AtMs : 0)); st.want = true;
            bind = bindNow();
            await open(startMs);
        },
        // screen_player.js applyGate() with the drive lock's own decision
        gate: async (mode, moving) => {
            const d = code('packages/platform/drive_lock').decide({ mode: mode, consentOk: true, armed: true, vim: 'unknown' }, moving);
            log('--- ' + (moving ? 'moving' : 'parked') + ' (' + mode + '): ' + JSON.stringify(d));
            if (st.videoOff && d.video && st.want) act('picture back');
            st.videoOff = !d.video;
            await client.video(d.video);
            if (d.audio === 'pause') { st.paused = true; await client.pause(); }
        },
        end: async maxS => {
            const e = monoNow() + maxS * 1000;
            while (st.state !== 'Ended' && monoNow() < e && !playerExit) await sleep(20);
            result.ended = { reached: st.state === 'Ended', soundLeftMs: lastSound === null ? null : Math.round(film.audio[st.track].endMs - lastSound) };
            await sleep(1500);
        }
    };
    const startMs = C.scenario.startMs ? (C.scenario.startMs < 0 ? film.durationMs + C.scenario.startMs : C.scenario.startMs) : 0;
    try { act('start', startMs); st.want = true; await open(startMs); await C.scenario.run(x); } catch (e) { result.error = (e.code ? e.code + ' ' : '') + e.message; log('RUN ERROR ' + (e.stack || e)); }
    if (playerExit && !result.error) result.error = playerExit;
    clearInterval(sampler); clearInterval(gauge);

    result.measure = measure(samples, actions, car.opens, { audioOnly: audioOnly });
    result.facts = facts;
    result.measure.actions.forEach((m, i) => { const p = actions[i].place; if (p && !(Math.abs(m.landErrMs) <= p.tol)) scenarioFailures.push(p.what + ': went on ' + m.landErrMs + ' ms away'); });
    result.scenarioFailures = scenarioFailures;
    result.wrongTrackS = Math.round(wrongTrack / 100) / 10;
    result.peak.nodeMB = process.memoryUsage().rss / 1048576;
    Object.keys(result.peak).forEach(k => { result.peak[k] = Math.round(result.peak[k] * 10) / 10; });
    result.car = Object.assign({}, car.stats);
    result.carConfig = car.config;
    result.appErrors = st.errors.filter((e, i) => st.errors.indexOf(e) === i);
    result.wallClockStepMs = Math.round(Date.now() - WALL0 - (monoNow() - T0));
    result.downloadedMB = Math.round(Object.keys(servers).reduce((n, k) => n + servers[k].sent(), 0) / 104857.6) / 10;
    result.failures = judge(C, result);
    result.carFreeze = isCarFreeze(result);
    if (arg.samples) fs.writeFileSync(arg.samples, samples.map(s => [Math.round(s.t - T0), s.pic === null ? '' : Math.round(s.pic), s.snd === null ? '' : Math.round(s.snd), s.pos, s.want ? 1 : 0, s.open].join(',')).join('\n') + '\n');
    fs.writeFileSync(arg.out, JSON.stringify(result, null, 1) + '\n');
    bind.unbind(); car.stop(); client.close(); ctl.destroy(); pr.kill('SIGKILL');
    try { fs.unlinkSync(mgvf); } catch (e) { /* gone */ }
    process.exit(0);
}
process.on('unhandledRejection', e => log('UNHANDLED ' + (e && e.stack || e)));
main().catch(e => { console.error('rig: ' + (e.stack || e)); process.exit(2); });
