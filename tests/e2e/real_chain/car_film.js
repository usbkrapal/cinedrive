#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// DESK TEST ONLY, never a car (README.md, phase car). Inside the `app` container of run_car_film.sh: a 75-minute
// film over a bad mobile link. REAL Core, UI, audio code, player, TorrServer (https) and torrent; the car is the
// strict FAKE of tests/e2e/audio_rig. The shown frame comes from the film's bar code, the heard moment from its
// AAC frames, the message from the UI's scene. The app's clock runs in real time here.
// 0.1.7: MediaPlayer rig, kept. The app's film sound is now the player's PCM (ADR-0004 rev 5): the route is patched
// to createMguPcmRoute on the FAKE car's signals, but this rig has no PCM sink (no libasound in the player container,
// so hello.pcm says ok:false and the film plays silent with the «Нет звука» notice). Its picture, stall and message
// measurements still hold; its sound columns stay empty and the sound limits fail. Not in the default real-chain run
// (phase car is optional); the 0.1.7 sound is measured by tests/e2e/e2e_stack.js with fake_asound.
const fs = require('fs'), path = require('path'), cp = require('child_process'), https = require('https');
const { connectCore } = require('../../../packages/core_api/core_client');
const { createMguPcmRoute } = require('../../../packages/platform/pcm_route_mgu');
const { createFakeCar, monoNow } = require('../audio_rig/fake_car');
const { startUi, fakeGate } = require('../run');
const { startServers, KEYS } = require('../fake_e2e_servers');
const { startMock } = require('../../contract/mock_servers');
const { waitSocket } = require('../e2e_stack');
const { parserResults } = require('./run_real');
const { analyse, stutter } = require('./car_film_measure');

const ROOT = path.resolve(__dirname, '..', '..', '..'), OUT = '/out', RUN = '/run/cd', TS = process.env.TS_URL;
const wait = ms => new Promise(r => setTimeout(r, ms));
const T0 = monoNow();
const log = s => console.log('[' + ((monoNow() - T0) / 1000).toFixed(1) + '] ' + s);
const MIN = 60000;

/* ---------- the link: a side container per network runs these scripts ---------- */
async function sh(name, script) {
    const f = path.join(RUN, 'link', name);
    try { fs.unlinkSync(f + '.done'); } catch (e) { /* none */ }
    fs.writeFileSync(f + '.new', script + '\n'); fs.renameSync(f + '.new', f + '.cmd');
    for (let i = 0; i < 500; i++) {
        if (fs.existsSync(f + '.done')) {
            const rc = fs.readFileSync(f + '.done', 'utf8').trim();
            if (rc !== '0') throw new Error('link ' + name + ': ' + fs.readFileSync(f + '.log', 'utf8'));
            return;
        }
        await wait(20);
    }
    throw new Error('link ' + name + ': no answer');
}
/** Seeder and TorrServer -> car both send at `mbit`; the round trip car <-> TorrServer gets `rtt` ms more. */
async function link(mbit, rtt) {
    const q = (delay, rate) => 'tc qdisc replace dev eth0 root netem delay ' + delay + 'ms' + (rate ? ' rate ' + Math.round(rate * 1000) + 'kbit limit ' + Math.ceil(rate * (300 + delay) / 12 + 30) : '');
    await sh('seeder', q(1, mbit)); await sh('ts', q(rtt / 2, mbit)); await sh('car', q(rtt / 2, 0));
    log('--- link ' + mbit + ' Mbit/s, round trip +' + rtt + ' ms');
}
const rtt = { 20: 100, 6: 120, 4: 100, 2.5: 250, 2: 60, 1.9: 60, 1.8: 60 };
/** ADR-0034: Core's fsync delay (slow_fsync.c, LD_PRELOAD on Core only): "MIN MAX" ms or "0". */
const FSYNC_FILE = RUN + '/link/fsync_ms';
const setFsync = spec => { fs.writeFileSync(FSYNC_FILE + '.new', spec + '\n'); fs.renameSync(FSYNC_FILE + '.new', FSYNC_FILE); log('--- Core fsync delay: ' + spec + ' ms'); };
const PLAY_S = Number(process.env.PLAY_S) > 0 ? Number(process.env.PLAY_S) : 300;
/** the relay process of Core 0.1.6 (ADR-0034), found by its command line; 0 when there is none */
function relayPid() {
    for (const d of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(d)) continue;
        try { if (/relay_main\.js/.test(fs.readFileSync('/proc/' + d + '/cmdline', 'utf8'))) return Number(d); } catch (e) { /* gone */ }
    }
    return 0;
}
/** A tunnel: every packet of the car is lost, both ways, no error is returned; then the same link again. */
const tunnelOn = () => sh('car', 'tc qdisc add dev eth0 ingress\ntc filter add dev eth0 parent ffff: matchall action drop\ntc qdisc replace dev eth0 root netem delay 30ms loss 100%');
const tunnelOff = d => sh('car', 'tc qdisc del dev eth0 ingress\ntc qdisc replace dev eth0 root netem delay ' + d + 'ms');

/* ---------- cases. limits: seconds, chosen before the first run ---------- */
const JUMP_S = { 20: 10, 6: 20, 4: 30, 2.5: 40 };
const jumps = (file, mbit, how) => ({ file: file, mbit: mbit, run: async x => {
    await x.play(60);
    for (const m of [15, 30, -15, -30]) { await x.jump(m, how, JUMP_S[mbit]); await x.play(20); }
} });
const tunnel = (s, afterJump) => ({ file: 'film.mp4', mbit: 20, run: async x => {
    await x.play(30);
    if (afterJump) { await x.jump(15, 'direct', 0); await wait(300); }
    x.mark('link drops for ' + s + ' s'); await tunnelOn(); await x.play(s);
    await tunnelOff(50); x.mark('link is back', { recoverS: 30 });
    await x.settled(150); await x.play(30);
} });
const slowMinute = afterJump => ({ file: 'film.mp4', mbit: 6, run: async x => {
    await x.play(40);
    if (afterJump) { await x.jump(15, 'direct', 0); await wait(300); }
    x.mark('speed falls to 0.8 Mbit/s for 60 s'); await link(0.8, 250); await x.play(60);
    await link(6, 120); x.mark('speed is back', { recoverS: 30 }); await x.settled(150); await x.play(30);
} });
const restart = (what, jump) => ({ file: 'film.mp4', mbit: 20, run: async x => {
    await x.play(40);
    x.mark(what + ' killed, starts again after ' + (what === 'Core' ? 1 : 8) + ' s', { recoverS: jump ? 0 : 45 });
    if (what === 'Core') await x.restartCore(); else await sh('ts', 'killall -9 torrserver');
    if (jump) { await x.play(3); await x.jump(15, 'direct', 45); } else await x.play(240);
    await x.settled(200); await x.play(30);
} });
/** ADR-0034: a film over https at about 1.3x its bitrate (film.mp4: 1.57 Mbit/s, link 2 Mbit/s) for PLAY_S
 *  seconds; Core's fsync slowed to 0.5-3 s (or not), JPEG decodes on Core's loop (or not). */
const STUTTER_MBIT = Number(process.env.STUTTER_MBIT) > 0 ? Number(process.env.STUTTER_MBIT) : 2;
const stutterCase = (fsyncSpec, jpeg) => ({ file: 'film.mp4', mbit: STUTTER_MBIT, fsync: fsyncSpec, jpeg: !!jpeg, run: async x => {
    x.mark('measure ' + PLAY_S + ' s', { measure: true });
    await x.play(PLAY_S);
} });
const CASES = {
    'stutter-plain': stutterCase('0'), 'stutter-fsync': stutterCase('500 3000'), 'stutter-fsync-jpeg': stutterCase('500 3000', true),
    'stutter-jpeg': stutterCase('0', true),
    // the relay process dies while a film plays: the player reconnects to the same URL (same port, same token)
    'relay-restart': { file: 'film.mp4', mbit: 20, fsync: '0', run: async x => {
        await x.play(40);
        const pid = relayPid();
        if (!pid) throw new Error('no relay process (Core 0.1.5 or the fallback)');
        x.mark('relay process killed', { recoverS: 30 });
        process.kill(pid, 'SIGKILL');
        await x.play(5);
        x.relayAfter = relayPid();
        await x.settled(150); await x.play(30);
    } },
    'jumps-20': jumps('film.mp4', 20, 'direct'), 'jumps-6': jumps('film.mp4', 6, 'direct'), 'jumps-2.5': jumps('film.mp4', 2.5, 'direct'),
    'jumps-4': jumps('film.mp4', 4, 'direct'), 'jumps-1080-4': jumps('film1080.mp4', 4, 'direct'),
    'presses-20': { file: 'film.mp4', mbit: 20, run: async x => { await x.play(20); for (const m of [15, 30, -15, -30]) { await x.jump(m, 'press', 10); await x.play(15); } } },
    'jumps-mkv-6': jumps('film.mkv', 6, 'direct'), 'jumps-1080-20': jumps('film1080.mp4', 20, 'direct'), 'jumps-1080-6': jumps('film1080.mp4', 6, 'direct'),
    'tunnel-5': tunnel(5), 'tunnel-20': tunnel(20), 'tunnel-90': tunnel(90),
    'jump-tunnel-5': tunnel(5, true), 'jump-tunnel-20': tunnel(20, true), 'jump-tunnel-90': tunnel(90, true),
    'slow-minute': slowMinute(false), 'jump-slow-minute': slowMinute(true),
    // the player holds a minute or more of film: a restart shows only when that is used up, or at a jump
    'torrserver-restart': restart('TorrServer', false), 'torrserver-restart-jump': restart('TorrServer', true),
    'core-restart': restart('Core', false), 'core-restart-jump': restart('Core', true)
};

/* ---------- the picture really shown ---------- */
function pictureReader(file, film) {
    let fd = null;
    const h = Buffer.alloc(64), h2 = Buffer.alloc(64), cells = film.codeBits + 4;
    return () => {
        try {
            if (fd === null) fd = fs.openSync(file, 'r');
            if (fs.readSync(fd, h, 0, 64, 0) < 64 || h.readUInt32LE(0) !== 0x4656474d) return null;
            const w = h.readUInt32LE(8), hh = h.readUInt32LE(12), seq = h.readUInt32LE(16), slot = h.readUInt32LE(20);
            if (!seq || !w) return null;
            const row = Buffer.alloc(w);
            fs.readSync(fd, row, 0, w, 64 + slot * (w * hh * 3 / 2) + Math.round(16 * hh / 360) * w);
            fs.readSync(fd, h2, 0, 64, 0);
            if (h2.readUInt32LE(16) - seq > 1) return undefined;
            const cell = i => (row[Math.floor((i + 0.5) * w / cells)] > 125 ? 1 : 0);
            let n = 0, par = 0;
            for (let i = 0; i < film.codeBits; i++) { const b = cell(2 + i); n = n * 2 + b; par ^= b; }
            return !cell(0) || cell(1) || cell(cells - 2) !== par || cell(cells - 1) === par ? null : n;
        } catch (e) { return null; }
    };
}

async function main() {
    const manifest = JSON.parse(fs.readFileSync('/work/manifest.json', 'utf8')), film = JSON.parse(fs.readFileSync('/work/film.json', 'utf8'));
    film.audio.length = 1;
    const re = new RegExp(process.env.CASES || '.'), names = Object.keys(CASES).filter(n => re.test(n) && manifest.releases.some(r => r.id === CASES[n].file));
    const dir = '/tmp/car'; fs.mkdirSync(dir); fs.mkdirSync(dir + '/state');
    for (const n of ['car', 'ts', 'seeder']) for (let i = 0; !fs.existsSync(RUN + '/link/' + n + '.ready'); i++) { if (i > 300) throw new Error('no link agent ' + n); await wait(100); }
    const servers = await startServers({ dir: dir, mediaFile: '/work/manifest.json', certDir: '/work/cert' });
    const results = parserResults(manifest);
    const parser = await startMock('jackett', { apiKey: KEYS.jackett, host: '127.0.0.1', extra: (req, res, ctx) => {
        if (!/^\/api\/v2\.0\/indexers\/[^/]+\/results$/.test(ctx.path)) return false;
        setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ Results: results, Indexers: [] })); }, 1200);
        return true;
    } });
    const ts = (method, p, body) => new Promise((resolve, reject) => {
        const q = https.request(Object.assign(require('url').parse(TS + p), { method: method, rejectUnauthorized: false, agent: false, headers: body ? { 'content-type': 'application/json' } : {} }), r => { let s = ''; r.on('data', c => { s += c; }); r.on('end', () => resolve(s)); });
        q.on('error', reject); q.setTimeout(5000, () => q.abort()); q.end(body ? JSON.stringify(body) : undefined);
    });
    const tsUp = async () => { for (let i = 0; i < 90; i++) { try { return await ts('GET', '/echo'); } catch (e) { await wait(1000); } } throw new Error('TorrServer not reachable'); };
    try { log('car tcp_rmem ' + fs.readFileSync('/proc/sys/net/ipv4/tcp_rmem', 'utf8').trim()); } catch (e) { /* not Linux */ }
    log('TorrServer ' + await tsUp());
    await waitSocket(RUN + '/player.sock', 60000); await waitSocket(RUN + '/player-ctl.sock', 60000);

    const ca = dir + '/ca.pem', sock = dir + '/core.sock';
    fs.writeFileSync(ca, fs.readFileSync(servers.certFile, 'utf8') + '\n' + fs.readFileSync('/work/cert/fake_ts_cert.pem', 'utf8'));
    let core = null;
    const startCore = () => {
        const o = fs.openSync(OUT + '/core.log', 'a');
        const extra = {};
        if (fs.existsSync('/work/slow_fsync.so')) { extra.LD_PRELOAD = '/work/slow_fsync.so'; extra.SLOW_FSYNC_FILE = FSYNC_FILE; }
        if (process.env.CORE_RELAY === '0') extra.CINEDRIVE_RELAY_PROCESS = '0';
        core = cp.spawn(process.execPath, ['-r', path.join(ROOT, 'dev/tmdb_mock_preload.js'), path.join(ROOT, 'services/cinedrive-core/main.js')], { stdio: ['ignore', o, o], env: Object.assign({}, process.env, { CINEDRIVE_PLATFORM: 'emu',
            CINEDRIVE_STATE_DIR: dir + '/state', CINEDRIVE_CORE_SOCK: sock, CINEDRIVE_PLAYER_CTL_SOCK: RUN + '/player-ctl.sock', CINEDRIVE_LOG_LEVEL: 'DEBUG', NODE_EXTRA_CA_CERTS: ca, CINEDRIVE_TMDB_KEY: KEYS.tmdb, CINEDRIVE_DEV_TMDB_MOCK: servers.tmdbOrigin }, extra) });
        fs.closeSync(o);
    };
    setFsync('0');
    startCore();
    await waitSocket(sock, 30000);
    const admin = await connectCore({ path: sock, version: 'car-film' });
    await admin.call('settings.set', { values: { 'ui.language': 'ru',
        parsers: [{ entryId: 'p-fixture-jackett', type: 'jackett', name: 'FIXTURE Jackett', url: parser.origin, apiKey: KEYS.jackett, enabled: true, priority: 0 }],
        torrservers: [{ entryId: 'ts-real', name: 'TorrServer MatriX.152 (desk)', url: TS, primary: true }] } });
    admin.close();

    /* ---- REAL UI on a real-time clock, REAL audio adapter on the FAKE car ---- */
    const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/cinedrive/app.json'), 'utf8'));
    const u = startUi({ CINEDRIVE_CORE_SOCK: sock, CINEDRIVE_PLAYER_SOCK: RUN + '/player.sock' }, fakeGate());
    const advance = u.clk.advance;
    let at = monoNow(), inside = false;
    u.clk.advance = () => { if (inside) return; const n = monoNow(), d = Math.floor(n - at); at += d; inside = true; try { advance(d); } finally { inside = false; } };
    setInterval(() => u.clk.advance(), 40);
    const car = createFakeCar({ film: film, appJson: appJson, log: log }, {});
    const say = l => m => log('app ' + l + ': ' + m);
    u.a.platform.createPcmRoute = () => createMguPcmRoute({ signals: car.signals, log: { debug() {}, info: say('info'), warn: say('warn'), error: say('error') }, mediaDir: RUN + '/media/' });
    await u.until(() => u.top() && u.top().id === 'home', 20000, 'home');

    /* ---- sampler ---- */
    const readPic = pictureReader(RUN + '/shm/mgu-video-cinedrive', film);
    let S = null, v0 = 0, aShift = 0, pl = null, lastState = '', shown = null;
    const visible = n => { for (let x = n; x; x = x.parent) if (x.props && x.props.visible === false) return false; return !!n; };
    const textOf = k => { const n = u.find(k); return n && visible(n) ? String(n.props.text || '').trim() : ''; };
    function message() {
        const top = u.top(), toast = u.host._toast ? u.host._toast.text : '';
        if (top.id !== 'player') return '[' + top.id + '] ' + [textOf('src:prep:text'), top.model && top.model.note, toast].filter(Boolean).join(' | ');
        return [textOf('pl:status'), toast].filter(Boolean).join(' | ');
    }
    setInterval(() => {
        if (!S) return;
        const t = monoNow(), f = readPic(), h = car.heard(), m = pl ? pl.model : {};
        if (f === null) shown = null; else if (f !== undefined && (!shown || shown.n !== f)) shown = { n: f, t: t };
        S.push({ t: t, n: shown ? shown.n : null, pic: shown ? v0 + (shown.n) * 1000 / film.fps : null, snd: h && h.filmMs !== null ? h.filmMs + aShift : null, pos: m.posMs, state: m.state, msg: message(), retry: !!u.find('pl:retry') });
        if (m.state !== lastState) { lastState = m.state; log('player ' + m.state + (m.error ? ' ' + JSON.stringify(m.error) : '') + ' pos ' + m.posMs); }
    }, 40);
    const moving = ms => { const a = S[S.length - 1], b = S.filter(s => s.t <= a.t - ms).pop(); return !!b && a.pic !== null && b.pic !== null && a.pic - b.pic > ms * 0.7 && a.pic - b.pic < ms * 1.5; };

    /* ADR-0034: JPEG decodes on Core's loop while a film plays: image.get of ever new poster paths (the
       TMDB mock answers every /fixturePoster*.jpg with the FIXTURE 300x450 JPEG), two at a time */
    const jpegLoad = (() => {
        let on = false, n = 0, ok = 0, failed = 0, client = null;
        const one = async () => {
            while (on) {
                const k = n++;
                try { await client.call('image.get', { path: '/fixturePoster' + k + '.jpg', size: 'w342', w: 300, h: 450 }); ok++; } catch (e) { failed++; await wait(50); }
            }
        };
        return {
            start: () => { on = true; n = 0; ok = 0; failed = 0; connectCore({ path: sock, version: 'car-film-jpeg' }).then(c => { client = c; one(); one(); }, e => log('jpeg load: ' + e.message)); log('--- JPEG decodes on Core start'); },
            stop: () => { on = false; if (client) client.close(); client = null; log('--- JPEG decodes: ' + ok + ' done, ' + failed + ' failed'); return { decoded: ok, failed: failed }; }
        };
    })();
    const report = [];
    for (const name of names) {
        const C = CASES[name], rel = manifest.releases.filter(r => r.id === C.file)[0], marks = [];
        const r = { case: name, file: C.file, mbit: C.mbit, rttMs: rtt[C.mbit], error: null };
        log('=== ' + name + ' (' + C.file + ', ' + C.mbit + ' Mbit/s, +' + rtt[C.mbit] + ' ms)');
        const mark = (what, o) => { marks.push(Object.assign({ t: monoNow(), what: what }, o || {})); log('--- ' + what); };
        const x = {
            mark: mark, play: s => wait(s * 1000),
            /** +-minutes: as a viewer today, by presses of the 30 s button; 'direct': one touch of the progress line. */
            jump: async (m, how, limitS) => {
                pl = u.top();
                if (!pl.model || pl.id !== 'player') throw new Error('no player screen for the jump');
                const from = pl.model.posMs, n = Math.abs(m) * 2;
                const label = (m > 0 ? '+' : '−') + Math.abs(m) + ' min ';
                if (how === 'press') {
                    log('--- ' + n + ' presses for ' + label);
                    for (let i = 0; i < n; i++) { if (!u.find('pl:fwd2')) throw new Error('no seek button after ' + i + ' presses: ' + message()); u.press(m > 0 ? 'pl:fwd2' : 'pl:rew2'); await wait(180); }
                } else {
                    // a finger on the progress line (0.1.4): down on the target, up; through the screen's own drag handler
                    pl.osd.show(); await wait(120);
                    const bar = u.find('pl:prog'), line = u.find('pl:seek');
                    if (!bar || !line) throw new Error('no progress line for the jump: ' + message());
                    const g = bar.frame, px = g.x + g.h / 2 + (g.w - g.h) * Math.max(0, from + m * MIN) / pl.model.durationMs, ev = ph => ({ phase: ph, x: px, y: g.y + g.h / 2 });
                    if (!line.props.onDrag(ev('down')) || !line.props.onDrag(ev('up'))) throw new Error('the progress line refused the touch: ' + message());
                }
                mark(label + '(' + how + ')', { jump: true, targetMs: Math.max(0, from + m * MIN), limitS: limitS });
                if (limitS) await x.settled(200);
            },
            /** Until picture and sound run again, or maxS; then, if a viewer is asked to, «Повторить» once. */
            settled: async maxS => {
                const ok = () => { pl = u.top().id === 'player' ? u.top() : pl; const s = S[S.length - 1], m0 = marks[marks.length - 1]; return s.t > m0.t + 1200 && moving(1000) && s.snd !== null && Math.abs(s.snd - s.pic) < 1500 && (!m0.jump || Math.abs(s.pic - m0.targetMs) < 60000); };
                const go = async sec => {
                    const e = monoNow() + sec * 1000;
                    let wrong = 0;
                    while (monoNow() < e) {
                        if (ok()) return true;
                        wrong = marks[marks.length - 1].jump && moving(1000) ? wrong + 1 : 0;
                        if (wrong > 100) { log('plays on at another place: picture ' + S[S.length - 1].pic); return false; }
                        if (pl.model.error && u.top() === pl) { await wait(3000); if (pl.model.error) return false; }
                        await wait(100);
                    }
                    return false;
                };
                if (await go(maxS)) return true;
                r.notByItself = { afterMark: marks[marks.length - 1].what, state: pl.model.state, error: pl.model.error, message: message(), screen: u.top().id };
                log('NOT BY ITSELF ' + JSON.stringify(r.notByItself));
                if (!u.find('pl:retry')) throw new Error('did not recover, no «Повторить» on screen');
                mark('viewer presses «Повторить»', { retry: true }); u.press('pl:retry');
                await wait(500);
                if (!await go(120)) throw new Error('«Повторить» did not help: ' + message());
                return true;
            },
            restartCore: async () => { core.kill('SIGKILL'); await wait(1000); startCore(); }
        };
        try {
            await link(20, 20);
            for (let i = 0; i < 6 && u.top().id !== 'home'; i++) { u.host.back('e2e'); await wait(300); }
            await tsUp();
            for (const q of manifest.releases) await ts('POST', '/torrents', { action: 'drop', hash: q.infohash });       // empty cache
            await wait(1500);
            u.a.open('details', { tmdbType: 'movie', tmdbId: 900001 });
            await u.until(() => u.find('det:watch'), 20000, 'details');
            u.press('det:watch');
            await u.until(() => u.top().id === 'sources', 20000, 'sources');
            await u.until(() => u.top().model.status === 'done' && u.keys(/^src:\d+$/).length > 0, 30000, 'rows');
            await link(C.mbit, rtt[C.mbit]);
            if (C.fsync) setFsync(C.fsync);
            if (C.jpeg) jpegLoad.start();
            const F = film.files[C.file];
            v0 = F.video0Ms; aShift = F.audioShiftMs; pl = u.top(); shown = null; S = [];
            const top = u.top();
            mark('start', { start: true, targetMs: 0 });
            top.play(Array.from(top.model.byId.values()).filter(s => s.title === rel.title)[0]);
            await u.until(() => u.top().id === 'player' || u.top().model.note, 150000, 'the player screen');
            if (u.top().id !== 'player') throw new Error('not started: ' + message());
            pl = u.top(); r.playerScreenS = Math.round((monoNow() - marks[0].t) / 100) / 10;
            await x.settled(150);
            await C.run(x);
        } catch (e) { r.error = String(e && e.message || e); log('CASE ERROR ' + (e && e.stack || e)); try { await tunnelOff(30); } catch (x2) { /* no tunnel */ } }
        if (C.jpeg) r.jpeg = jpegLoad.stop();
        // ADR-0034: Core's own view (0.1.6: relay process, RSS, loop stalls, slow saves, TLS of the last relay)
        try { const dc = await connectCore({ path: sock, version: 'car-film-diag' }); const d = await dc.call('diag.status', {}); dc.close(); if (d.relay) { r.relayDiag = d.relay; log('RELAY ' + name + ' ' + JSON.stringify(d.relay)); } } catch (e) { log('diag.status: ' + e.message); }
        if (C.fsync) { r.fsync = C.fsync; setFsync('0'); }
        if (x.relayAfter !== undefined) r.relayRestarted = x.relayAfter > 0;
        const samples = S || []; S = null;
        Object.assign(r, analyse(samples, marks, r));
        const mm = marks.filter(k => k.measure)[0];
        if (mm) { r.stutter = stutter(samples, mm.t); log('STUTTER ' + name + ' ' + JSON.stringify(r.stutter)); }
        report.push(r);
        fs.writeFileSync(OUT + '/' + name + '.csv', 'ms,pic,snd,pos,state,retry,msg\n' + samples.filter((s, i) => i % 5 === 0).map(s => [Math.round(s.t - T0), s.pic === null ? '' : Math.round(s.pic), s.snd === null ? '' : Math.round(s.snd), s.pos, s.state, s.retry ? 1 : 0, JSON.stringify(s.msg)].join(',')).join('\n') + '\n');
        fs.writeFileSync(OUT + '/report.json', JSON.stringify({ version: appJson.version, cases: report, car: car.stats, uiErrors: u.warns.filter(w => /^ERROR/.test(w)) }, null, 1) + '\n');
        log('RESULT ' + name + (r.failures.length ? ' FAIL ' + r.failures.join('; ') : ' ok'));
        r.steps.forEach(s => log('  ' + JSON.stringify(s)));
    }
    const bad = report.filter(r => r.failures.length).length, ui = u.warns.filter(w => /^ERROR/.test(w));
    log('phase car: ' + (report.length - bad) + ' ok, ' + bad + ' failed; UI errors ' + ui.length + '; car rule violations ' + JSON.stringify(car.stats.violations));
    core.kill('SIGTERM');
    setTimeout(() => process.exit(bad || ui.length || !report.length ? 1 : 0), 500);
}
process.on('unhandledRejection', e => log('UNHANDLED ' + (e && e.stack || e)));
main().catch(e => { console.error(e); process.exit(2); });
