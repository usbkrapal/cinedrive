// SPDX-License-Identifier: MIT
'use strict';
// Audio rig: one command (README.md). Laptop + Docker only; says nothing about the car.
//   node tests/e2e/audio_rig/run.js [--player BIN] [--code DIR] [--only REGEX] [--jobs N] [--out DIR]
//        [--film DIR] [--film-seconds N] [--long S] [--car k=v,...] [--player-args "..."] [--link MBIT]
//        [--samples] [--expect-freeze] [--list] [--car-film DIR]
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const CASES = require('./cases');

const ROOT = path.resolve(__dirname, '../../..');
const FLAGS = ['samples', 'expect-freeze', 'list', 'help'], VALUES = ['player', 'code', 'only', 'jobs', 'out', 'film', 'film-seconds', 'long', 'car', 'player-args', 'link', 'car-film', 'audio-tag'];
const a = {};
for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i].replace(/^--/, '');
    if (FLAGS.indexOf(k) >= 0) a[k] = true;
    else if (VALUES.indexOf(k) >= 0 && i + 1 < process.argv.length) a[k] = process.argv[++i];
    else { console.error('unknown argument ' + process.argv[i] + ' (see the README)'); process.exit(2); }
}
if (a.help) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 7).join('\n')); process.exit(0); }
// --only: exact names separated by commas (also cases outside the default list), or a regex over the default list
let cases = a['car-film'] ? CASES.CAR_CASES : CASES.CASES;
if (a.only) {
    const names = a.only.split(',');
    cases = names.every(n => /^[a-z0-9-]+\/[a-z0-9-]+$/.test(n)) ? names.map(n => CASES.getCase(n).id) : cases.filter(c => new RegExp(a.only).test(c));
} else if (a['expect-freeze']) cases = ['play/normal', 'seek/normal', 'audioonly/normal'];
if (a.list) { console.log(cases.join('\n') + '\n\nvariants: ' + Object.keys(CASES.VARIANTS).join(' ') + '\nscenarios: ' + Object.keys(CASES.SCENARIOS).join(' ')); process.exit(0); }
if (!cases.length) { console.error('no case matches ' + a.only); process.exit(2); }

const player = path.resolve(a.player || path.join(ROOT, 'dist/cinedrive-playerd-x86_64')), codeDir = path.resolve(a.code || ROOT);
const out = path.resolve(a.out || fs.mkdtempSync(path.join(os.tmpdir(), 'cd-audio-rig-')));
const jobs = Math.max(1, +(a.jobs || 3)), secs = +(a['film-seconds'] || (a['car-film'] ? 4500 : 360)), longS = +(a.long || 300);
const NODE_IMAGE = process.env.CINEDRIVE_NODE8_IMAGE || 'node:8.16.2-slim', IMAGE = process.env.CINEDRIVE_E2E_IMAGE || 'ubuntu:18.04';
const FILM_IMAGE = process.env.CINEDRIVE_PLAYER_IMAGE || 'cinedrive-player-dev', P = ['--platform', 'linux/amd64'];
[player, path.join(codeDir, 'packages/platform/media_audio_bridge.js')].forEach(f => { if (!fs.existsSync(f)) { console.error('missing ' + f); process.exit(2); } });
if (longS > secs - 10) { console.error('--long needs a film at least 10 s longer (--film-seconds)'); process.exit(2); }
if (!fs.existsSync(out)) fs.mkdirSync(out);

const VOL = 'cd-audio-rig-' + process.pid, live = {};
function docker(args, opts) {
    const r = cp.spawnSync('docker', args, Object.assign({ encoding: 'utf8', maxBuffer: 64 << 20 }, opts || {}));
    if (r.error || r.status !== 0) throw new Error('docker ' + args.slice(0, 2).join(' ') + ': ' + (r.error || r.stderr || 'exit ' + r.status));
    return (r.stdout || '').trim();
}
function cleanup() {
    Object.keys(live).forEach(id => cp.spawnSync('docker', ['rm', '-f', id]));
    cp.spawnSync('docker', ['volume', 'rm', '-f', VOL]);
}
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

function makeFilm() {
    if (a['car-film']) { if (!fs.existsSync(path.join(a['car-film'], 'film.json'))) throw new Error('no film.json in ' + a['car-film'] + ' (carfilm.py makes it)'); return path.resolve(a['car-film']); }
    const dir = path.resolve(a.film || path.join(out, 'film')), idx = path.join(dir, 'film.json');
    if (fs.existsSync(idx)) {
        const f = JSON.parse(fs.readFileSync(idx, 'utf8'));
        if (f.durationMs !== secs * 1000) throw new Error(dir + ' holds a film of ' + f.durationMs / 1000 + ' s: pass --film-seconds ' + f.durationMs / 1000 + ' or another --film');
        return dir;
    }
    console.error('making the film (' + secs + ' s) ...');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    const id = docker(['create'].concat(P, [FILM_IMAGE, 'python3', '/film.py', '/tmp', String(secs)]));
    live[id] = 1;
    docker(['cp', path.join(__dirname, 'film.py'), id + ':/film.py']);
    console.error(docker(['start', '-a', id]));
    ['film.mkv', 'film.json'].forEach(f => docker(['cp', id + ':/tmp/' + f, path.join(dir, f)]));
    docker(['rm', '-f', id]); delete live[id];
    return dir;
}
/** Film, code, player, rig and Node 8 go into one volume that every case mounts read-only. */
function prepare(filmDir) {
    docker(['volume', 'create', VOL]);
    const nid = docker(['create'].concat(P, ['-v', VOL + ':/work', NODE_IMAGE, 'sh', '-c',
        'mkdir -p /work/code && cp /usr/local/bin/node /work/node8 && tar -xf /code.tar -C /work/code && chmod -R a+rX /work && chmod 755 /work/playerd']));
    live[nid] = 1;
    const tar = path.join(out, 'code.tar');
    const r = cp.spawnSync('tar', ['-cf', tar, '-C', codeDir, 'packages', 'apps/cinedrive/app.json', 'apps/cinedrive/screen_player.js'], { encoding: 'utf8', env: Object.assign({}, process.env, { COPYFILE_DISABLE: '1' }) });
    if (r.status !== 0) throw new Error('tar: ' + r.stderr);
    docker(['cp', tar, nid + ':/code.tar']);
    fs.unlinkSync(tar);
    docker(['cp', player, nid + ':/work/playerd']);
    if (a['car-film']) {          // gigabytes: only what these cases play
        const need = { 'film.json': 1 }, tarFilm = path.join(out, 'film.tar');
        cases.forEach(id => { const s = CASES.getCase(id).scenario; [s.file || 'film.mp4'].concat(s.files || []).forEach(f => { need[f] = 1; }); });
        const t = cp.spawnSync('tar', ['-cf', tarFilm, '-C', filmDir].concat(Object.keys(need)), { encoding: 'utf8', env: Object.assign({}, process.env, { COPYFILE_DISABLE: '1' }) });
        if (t.status !== 0) throw new Error('tar: ' + t.stderr);
        const fd = fs.openSync(tarFilm, 'r');
        const u = cp.spawnSync('docker', ['run', '--rm', '-i'].concat(P, ['-v', VOL + ':/work', NODE_IMAGE, 'sh', '-c', 'mkdir -p /work/film && tar -xf - -C /work/film']), { stdio: [fd, 'ignore', 'inherit'] });
        fs.closeSync(fd); fs.unlinkSync(tarFilm);
        if (u.status !== 0) throw new Error('film copy failed');
    } else docker(['cp', filmDir + '/.', nid + ':/work/film']);
    docker(['cp', __dirname + '/.', nid + ':/work/rig']);
    docker(['start', '-a', nid]);
    docker(['rm', '-f', nid]); delete live[nid];
}
function runCase(id) {
    const name = id.replace('/', '_'), opt = [];
    ['car', 'player-args', 'link', 'audio-tag'].forEach(k => { if (a[k]) opt.push('--' + k, a[k]); });
    if (a.samples) opt.push('--samples', '/out/' + name + '.csv');
    // the unit has the loader in /lib (docs/PLAYER.md); the media tmpfs is the supervisor's 64 MB one
    const sh = 'mkdir -p /out; [ -e /lib/ld-linux-x86-64.so.2 ] || ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2; exec /work/node8 /work/rig/rig.js "$@"';
    const args = ['create'].concat(P, ['--network', 'none', '--shm-size', '64m', '--tmpfs', '/run/cinedrive-media:size=64m,mode=0711', '-v', VOL + ':/work:ro', IMAGE, 'sh', '-c', sh, 'rig',
        '--case', id, '--code', '/work/code', '--player', '/work/playerd', '--film', '/work/film', '--media-dir', '/run/cinedrive-media', '--long', String(longS), '--out', '/out/' + name + '.json'], opt);
    return new Promise(resolve => {
        let cid;
        try { cid = docker(args); } catch (e) { resolve({ case: id, error: e.message }); return; }
        live[cid] = 1;
        const logFd = fs.openSync(path.join(out, name + '.log'), 'w');
        cp.spawn('docker', ['start', '-a', cid], { stdio: ['ignore', logFd, logFd] }).on('close', code => {
            fs.closeSync(logFd);
            cp.spawnSync('docker', ['cp', cid + ':/out/.', out]);
            cp.spawnSync('docker', ['rm', '-f', cid]); delete live[cid];
            let r = null;
            const f = path.join(out, name + '.json');
            if (code === 0 && fs.existsSync(f)) r = JSON.parse(fs.readFileSync(f, 'utf8'));
            resolve(r || { case: id, error: 'the rig stopped with ' + code + ', see ' + name + '.log' });
        });
    });
}

const COLS = [['case', 22], ['verdict', 8], ['speed', 6], ['pos', 6], ['back', 5], ['frozen', 7], ['sound%', 7], ['sync%', 6], ['gaps', 5], ['max ms', 7], ['opens', 6], ['A/V ms after open', 20], ['tmpfs', 6], ['RSS', 6]];
function row(v) { return v.map((x, i) => String(x === null || x === undefined ? '-' : x).padEnd(COLS[i][1])).join(' '); }
function line(r) {
    const m = r.measure;
    if (!m) return row([r.case, 'ERROR']) + (r.error || '');
    const offs = m.reopens.map(o => o.offsetMs).filter(x => x !== null && x !== undefined);
    return row([r.case, r.carFreeze ? 'FREEZE' : r.failures.length ? 'FAIL' : 'ok', m.pictureSpeed, m.positionSpeed, m.positionBack, m.frozenS, m.soundPct, m.inSyncPct, m.gaps, m.gapMaxMs, m.reopens.length,
        offs.length ? Math.min.apply(null, offs) + '..' + Math.max.apply(null, offs) : '-', r.peak.tmpfsMB, r.peak.playerMB]);
}

async function main() {
    const t0 = Date.now(), results = [], todo = cases.slice();
    prepare(makeFilm());
    console.log(row(COLS.map(c => c[0])));
    const worker = async () => { while (todo.length) { const r = await runCase(todo.shift()); results.push(r); console.log(line(r)); } };
    await Promise.all(Array.from({ length: Math.min(jobs, cases.length) }, worker));
    results.sort((x, y) => cases.indexOf(x.case) - cases.indexOf(y.case));
    const failed = results.filter(r => !r.measure || r.failures.length), frozen = results.filter(r => r.carFreeze);
    console.log('');
    failed.forEach(r => console.log(r.case + ': ' + (r.measure ? r.failures.slice(0, 8).join('; ') + (r.failures.length > 8 ? '; +' + (r.failures.length - 8) + ' more' : '') : r.error)));
    results.filter(r => r.measure && r.measure.samplerGapMaxMs > 400).forEach(r => console.log('WARNING ' + r.case + ': this computer was too busy (a ' + r.measure.samplerGapMaxMs + ' ms pause); run it again with a smaller --jobs'));
    results.filter(r => r.measure && Math.abs(r.wallClockStepMs) > 3000).forEach(r => console.log('WARNING ' + r.case + ': the wall clock of the Docker VM moved by ' + r.wallClockStepMs + ' ms (the rig uses the monotonic clock, code under test may not)'));
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ code: codeDir, player: player, cases: results }, null, 1) + '\n');
    console.log('audio rig: ' + (results.length - failed.length) + ' of ' + results.length + ' ok, ' + frozen.length + ' with the 0.1.3 freeze, ' + Math.round((Date.now() - t0) / 1000) + ' s; details: ' + out);
    cleanup();
    process.exit(a['expect-freeze'] ? (frozen.length === results.length ? 0 : 1) : failed.length ? 1 : 0);
}
main().catch(e => { console.error('audio rig: ' + (e.stack || e)); cleanup(); process.exit(2); });
