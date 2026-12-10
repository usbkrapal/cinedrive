// SPDX-License-Identifier: MIT
'use strict';
// Simulator only: the container's main process (Node 20). simulator.sh pipes the code into /work (memory), then
// creates /work/ready. This starts the REAL release player (software decode), the REAL Core on Node 8.16.2 with
// the car's paths in /run, the servers of the synthetic test film, and the kit emulator with the REAL UI app.
// Nothing here knows a real address or key. The TMDB key comes through /work/key (memory) and goes only to Core.
//   CDSIM_MODE normal | demo (demo: MOCK TMDB + the test film set up, FIXTURE data, own state)   CDSIM_PORT
const fs = require('fs'), path = require('path'), cp = require('child_process');

const WORK = '/work', CODE = WORK + '/code', REL = WORK + '/release', DEV = WORK + '/dev', RUN = '/run/cinedrive', MEDIA = '/run/cinedrive-media';
const NODE8 = '/opt/node8/bin/node', FILM = '/opt/film/cinedrive_test_film.mkv', NET_FILE = '/run/cdsim-net';
const MODE = process.env.CDSIM_MODE === 'demo' ? 'demo' : 'normal', PORT = Number(process.env.CDSIM_PORT);
const STATE = '/state/' + MODE;
const FILM_PORTS = { torrserver: 18090, jacred: 19117, tmdb: 18443 };
const SLOW_BYTES = 250000;               // a second, as the 2 Mbit/s of sim_server.js
const kids = {};
let stopping = false;

const say = s => console.log('[sim] ' + s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mkdir = d => cp.execFileSync('mkdir', ['-p', '-m', '700', d]);

/** {key, from}; from: env | package | none | invalid */
function readKey() {
    let text;
    try { text = fs.readFileSync(WORK + '/key', 'utf8').trim(); fs.unlinkSync(WORK + '/key'); } catch (e) { return { key: '', from: 'none' }; }
    if (!text) return { key: '', from: 'none' };
    let key = text, from = 'env';
    if (text.charAt(0) === '{') { from = 'package'; try { key = String(JSON.parse(text).tmdbApiKey || '').trim(); } catch (e) { key = ''; } }
    return /^[A-Za-z0-9._~+\/=-]{8,512}$/.test(key) ? { key: key, from: from } : { key: '', from: 'invalid' };
}

/** A child that is started again when it exits, as the car's supervisor does. */
function keep(name, bin, args, env) {
    const ch = kids[name] = cp.spawn(bin, args, { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = s => String(s).split('\n').forEach(l => { if (l.trim()) console.log('[' + name + '] ' + l); });
    ch.stdout.on('data', out); ch.stderr.on('data', out);
    ch.on('error', e => say(name + ': ' + e.message));
    ch.on('exit', (code, sig) => {
        say(name + ' exited (' + (sig || code) + ')');
        if (!stopping) setTimeout(() => { if (!stopping) keep(name, bin, args, env); }, 1000);
    });
}

const net = () => { try { return fs.readFileSync(NET_FILE, 'utf8'); } catch (e) { return 'on'; } };

/** The test film with Range and the network switch: off = no bytes, slow = 2 Mbit/s. */
function film(req, res) {
    const size = fs.statSync(FILM).size, m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
    const start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); res.end(); return; }
    const h = { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1) };
    if (m) h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    res.writeHead(m ? 206 : 200, h);
    if (req.method === 'HEAD') { res.end(); return; }
    const fd = fs.openSync(FILM, 'r');
    let at = start, gone = false;
    res.on('close', () => { gone = true; fs.closeSync(fd); });
    const next = () => {
        if (gone) return;
        const mode = net();
        if (mode === 'off') { setTimeout(next, 250); return; }
        const b = Buffer.alloc(Math.min(mode === 'slow' ? SLOW_BYTES / 10 : 262144, end - at + 1));
        fs.readSync(fd, b, 0, b.length, at);
        at += b.length;
        if (at > end) { res.end(b); return; }
        if (mode === 'slow') { res.write(b); setTimeout(next, 100); } else if (res.write(b)) setImmediate(next); else res.once('drain', next);
    };
    next();
}

async function filmServers() {
    const { startMock, fixtureJson } = require(CODE + '/tests/contract/mock_servers.js'), size = fs.statSync(FILM).size;
    const off = fn => (req, res, ctx) => { if (net() === 'off') { req.socket.destroy(); return true; } return fn ? fn(req, res, ctx) : false; };
    const ts = await startMock('torrserver', { port: FILM_PORTS.torrserver, readyAfter: 1, extra: off((req, res, ctx) => {
        if (/^\/stream(\/|$)/.test(ctx.path) && ctx.query.play !== undefined) { film(req, res); return true; }
        const b = ctx.path === '/torrents' && /"get"/.test(ctx.body) ? JSON.parse(ctx.body) : null, e = b && ts.state.torrents[String(b.hash).toLowerCase()];
        if (!e) return false;
        res.writeHead(200, { 'Content-Type': 'application/json' });      // ready at once, one file
        res.end(JSON.stringify(Object.assign(fixtureJson('ts/torrents_get_ready.json'), e.status, { stat: 3, stat_string: 'Torrent working', torrent_size: size, file_stats: [{ id: 1, path: path.basename(FILM), length: size }] })));
        return true;
    }) });
    await startMock('jacred', { port: FILM_PORTS.jacred, extra: off((req, res, ctx) => {
        if (!/\/results$/.test(ctx.path)) return false;
        const list = fixtureJson('jacred/results_ok.json'), r = list.Results[0], q = ctx.query.title || ctx.query.query || ctx.query.q || '';
        // whatever is searched, the answer is the test film
        // the film (Dockerfile): Russian AC-3 5.1 by default (turned into AAC by the 0.1.6 player, ADR-0033), English AAC
        r.Title = q + ' / Тестовый фильм CINEDRIVE WEB-DL 720p H.264 AC3 5.1 + AAC'; r.Size = size; r.Tracker = 'FIXTURE';
        r.ffprobe = [{ index: 0, codec_name: 'h264', codec_type: 'video', width: 1280, height: 720 }, { index: 1, codec_name: 'ac3', codec_type: 'audio', channels: 6, tags: { language: 'rus' } },
            { index: 2, codec_name: 'aac', codec_type: 'audio', channels: 2, tags: { language: 'eng' } }];
        r.info.quality = 720; r.info.voices = []; r.info.name = r.info.originalname = q; r.info.sizeName = Math.round(size / 1048576) + ' MB';
        list.Results = [r];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(list));
        return true;
    }) });
    if (MODE !== 'demo') return null;
    const e2e = require(CODE + '/tests/e2e/fake_e2e_servers.js');
    const tls = e2e.makeCert(RUN, '127.0.0.1'), pics = path.join(CODE, 'fixtures', 'images');
    await startMock('tmdb', { port: FILM_PORTS.tmdb, apiKey: e2e.KEYS.tmdb, tls: tls, extra: off((req, res, ctx) => {
        const m = /^\/t\/p\/[a-z0-9]+\/(fixture[A-Za-z0-9]*)\.jpg$/.exec(ctx.path);
        if (!m) return false;
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(fs.readFileSync(path.join(pics, /Poster/.test(m[1]) ? 'fixture_poster_300x450.jpg' : 'fixture_small_97x61.jpg')));
        return true;
    }) });
    return { key: e2e.KEYS.tmdb, cert: tls.certFile };
}

async function waitFile(f, ms) { for (const t = Date.now(); Date.now() - t < ms;) { if (fs.existsSync(f)) return true; await sleep(100); } return false; }

async function main() {
    while (!fs.existsSync(WORK + '/ready')) { if (stopping) return; await sleep(100); }
    [RUN, MEDIA, RUN + '/img', STATE + '/core', STATE + '/app'].forEach(mkdir);
    fs.writeFileSync(NET_FILE, 'on');
    const own = readKey(), released = fs.existsSync(REL + '/files'), demo = await filmServers();
    const base = released ? REL + '/files' : CODE;
    const player = released ? REL + '/files/bin/cinedrive-playerd' : WORK + '/playerd';
    const version = JSON.parse(fs.readFileSync(released ? REL + '/app/package.json' : CODE + '/package.json', 'utf8')).version;
    const pv = cp.spawnSync(player, ['--version'], { encoding: 'utf8' });
    say('code ' + version + (released ? ' (release packages)' : '') + ', player: ' + String(pv.stdout || pv.stderr || pv.error).trim().split('\n')[0] + ', mode ' + MODE);

    const env = { PATH: process.env.PATH, HOME: '/root', TZ: process.env.TZ || 'UTC', CINEDRIVE_PLATFORM: 'emu' };
    keep('player', player, ['--socket', RUN + '/player.sock', '--ctl-socket', RUN + '/player-ctl.sock', '--mgvf', '/dev/shm/mgu-video-cinedrive', '--media-dir', MEDIA, '--hw', 'off'], env);
    const coreEnv = Object.assign({}, env, {
        CINEDRIVE_STATE_DIR: STATE + '/core', CINEDRIVE_CORE_SOCK: RUN + '/core.sock', CINEDRIVE_PLAYER_CTL_SOCK: RUN + '/player-ctl.sock',
        CINEDRIVE_IMG_DIR: RUN + '/img', CINEDRIVE_VERSION: version
    });
    // a key file inside the release packages is read by Core itself and wins
    const key = demo ? demo.key : own.key;
    if (key) coreEnv.CINEDRIVE_TMDB_KEY = key;
    if (demo) {
        coreEnv.NODE_EXTRA_CA_CERTS = demo.cert;
        coreEnv.CINEDRIVE_DEV_TMDB_MOCK = 'https://127.0.0.1:' + FILM_PORTS.tmdb;      // read by dev/tmdb_mock_preload.js only
        try { fs.unlinkSync(base + '/services/cinedrive-core/tmdb_builtin_key.json'); } catch (e) { /* none */ }
    }
    const from = demo ? 'demo' : released && fs.existsSync(base + '/services/cinedrive-core/tmdb_builtin_key.json') ? 'package' : own.from;
    say('TMDB key: ' + from);
    keep('core', NODE8, (demo ? ['-r', CODE + '/dev/tmdb_mock_preload.js'] : []).concat(base + '/services/cinedrive-core/main.js'), coreEnv);
    if (!await waitFile(RUN + '/core.sock', 20000)) say('Core did not open its socket: see [core] lines');
    if (demo) {
        const { connectCore } = require(CODE + '/packages/core_api/core_client.js');
        const c = await connectCore({ path: RUN + '/core.sock', version: 'simulator' });
        await c.call('settings.set', { values: {
            parsers: [{ entryId: 'p-fixture-film', type: 'jacred', name: 'FIXTURE JacRed', url: 'http://127.0.0.1:' + FILM_PORTS.jacred, enabled: true, priority: 0 }],
            torrservers: [{ entryId: 'ts-fixture-film', name: 'FIXTURE TorrServer', url: 'http://127.0.0.1:' + FILM_PORTS.torrserver, primary: true }]
        } }).catch(e => say('demo settings: ' + e.message));      // a release may answer another version's contract; the values are set
        c.close();
    }

    // the kit emulator: the tree's own staging and patches, then ours
    fs.writeFileSync(CODE + '/dev/emu_patches/90_simulator.js', "'use strict';\nmodule.exports = require('../simulator/sim_patch.js');\n");
    const emu = require(CODE + '/dev/emu.js');
    const o = emu.parseArgs(['--dev-dir', DEV, '--kit-dir', CODE + '/.kit']);
    emu.stage(o);
    mkdir(DEV + '/preview/emu');
    fs.symlinkSync(STATE + '/app', DEV + '/preview/emu/cinedrive');
    if (released) { mkdir(DEV + '/dist/cinedrive'); fs.symlinkSync(REL + '/app', DEV + '/dist/cinedrive/source'); }
    keep('emu', process.execPath, [DEV + '/kit/tools/emu.js', 'cinedrive', '--port', String(PORT)], Object.assign({}, env, {
        CINEDRIVE_CORE_SOCK: RUN + '/core.sock', CINEDRIVE_PLAYER_SOCK: RUN + '/player.sock', CINEDRIVE_MEDIA_DIR: MEDIA, CINEDRIVE_SHM_DIR: '/dev/shm',
        CDSIM_APP_NODE: NODE8, CDSIM_PRELOAD: CODE + '/dev/simulator/hu_preload.js', CDSIM_PREBUILT: released ? '1' : '', CDSIM_PORT: String(PORT),
        CDSIM_NET_FILE: NET_FILE, CDSIM_MODE: MODE, CDSIM_KEY: from, CDSIM_VERSION: version,
        CDSIM_FILM: '127.0.0.1:' + FILM_PORTS.jacred + ' / 127.0.0.1:' + FILM_PORTS.torrserver
    }));
}

function stop() {
    if (stopping) return;
    stopping = true;
    const alive = Object.keys(kids).map(k => kids[k]).filter(c => c.exitCode === null && c.signalCode === null);
    Promise.all(alive.map(c => new Promise(r => { c.once('exit', r); c.kill('SIGTERM'); }))).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 6000);
}
process.on('SIGTERM', stop); process.on('SIGINT', stop);
main().catch(e => { say('start failed: ' + (e && e.stack || e)); process.exit(1); });
