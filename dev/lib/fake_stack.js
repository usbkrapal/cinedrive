// SPDX-License-Identifier: MIT
'use strict';
// Starts the FAKE Core and the FAKE player as child processes for `node dev/emu.js --fake-core`
// and returns the environment the app needs (docs/CORE_API.md §10). Development only.
//
//   const stack = startFakeStack({ port, profile, log });   stack.env  -> merge into the app's env
//   stack.stop()
// Sockets live in <os tmp>/cinedrive-emu-<port>/ (Unix socket paths must stay short: the repo path
// is too long on some machines). Frames go to the emulator's shm mapping (CINEDRIVE_SHM_DIR or
// <repo>/.dev/shm), as dev/mgvf expects. The player's silent cards go to <that dir>/media/, and the app's
// emulated PCM route is told the same folder (CINEDRIVE_MEDIA_DIR), so it accepts them.

const cp = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');

function mkdirp(dir) {
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

/** @returns {{dir: string, core: string, player: string, ctl: string, img: string, media: string}} */
function paths(port) {
    const dir = path.join(os.tmpdir(), 'cinedrive-emu-' + port);
    return { dir: dir, core: path.join(dir, 'core.sock'), player: path.join(dir, 'player.sock'), ctl: path.join(dir, 'player-ctl.sock'), img: path.join(dir, 'img'), media: path.join(dir, 'media') };
}

function startFakeStack(o) {
    const p = paths(o.port || 8077), log = o.log || (() => {});
    mkdirp(p.dir);
    mkdirp(p.media);
    // stale sockets from an earlier run would look "ready" before the children listen
    [p.core, p.player, p.ctl].forEach(f => { try { if (fs.lstatSync(f).isSocket()) fs.unlinkSync(f); } catch (e) { /* none */ } });
    const devDir = path.resolve(__dirname, '..');
    const kids = [];
    const spawn = (label, args) => {
        const ch = cp.spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const pipe = s => s.on('data', d => String(d).split('\n').filter(Boolean).forEach(l => log(label + ': ' + l)));
        pipe(ch.stdout); pipe(ch.stderr);
        ch.on('exit', (code, sig) => log(label + ' exited (' + (sig || code) + ')'));
        kids.push(ch);
        return ch;
    };
    spawn('fake-player', [path.join(devDir, 'fake_player.js'), '--sock', p.player, '--ctl', p.ctl, '--media-dir', p.media]);
    spawn('fake-core', [path.join(devDir, 'fake_core.js'), '--sock', p.core, '--img-dir', p.img, '--player-ctl', p.ctl,
        '--profile', o.profile || 'demo', '--latency-ms', String(o.latencyMs === undefined ? 120 : o.latencyMs)]);
    return {
        paths: p,
        env: { CINEDRIVE_CORE_SOCK: p.core, CINEDRIVE_PLAYER_SOCK: p.player, CINEDRIVE_FAKE_CORE: '1', CINEDRIVE_MEDIA_DIR: p.media },
        stop() { kids.forEach(k => { if (k.exitCode === null && k.signalCode === null) k.kill('SIGTERM'); }); }
    };
}

module.exports = { startFakeStack: startFakeStack, paths: paths };
