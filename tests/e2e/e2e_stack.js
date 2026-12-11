// SPDX-License-Identifier: MIT
'use strict';
// E2E only: starts the REAL Core (services/cinedrive-core/main.js, CINEDRIVE_PLATFORM=emu) and a player
// (the REAL cinedrive-playerd binary when `playerBin` is given, else the FAKE dev/fake_player.js) as child
// processes with sockets in `dir`. Core trusts the run's self-signed TMDB mock certificate through
// NODE_EXTRA_CA_CERTS (a Node option; Core's code is unchanged). Core asks TMDB only at its official hosts
// (ADR-0031), so Core starts with dev/tmdb_mock_preload.js, which sends those requests to the mock. Logs go to <dir>/core.log, player.log.
const cp = require('child_process'), fs = require('fs'), path = require('path'), net = require('net');

const ROOT = path.resolve(__dirname, '..', '..');

function mkdir(d) { try { fs.mkdirSync(d, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; } }

/** Resolves when a Unix socket accepts a connection (or rejects after `ms`). */
function waitSocket(p, ms) {
    const until = Date.now() + (ms || 15000);
    return new Promise((resolve, reject) => {
        const tryOnce = () => {
            const s = net.connect(p);
            s.once('connect', () => { s.destroy(); resolve(); });
            s.once('error', () => { s.destroy(); if (Date.now() > until) reject(new Error('socket not ready: ' + path.basename(p))); else setTimeout(tryOnce, 100); });
        };
        tryOnce();
    });
}

/**
 * @param {{dir: string, certFile: string, tmdbOrigin: string, playerBin?: string, nodeBin?: string, hw?: string, shmDir?: string, tmdbKey?: string, fakeAsound?: string}} o
 *   tmdbKey: the FIXTURE TMDB key handed to Core as CINEDRIVE_TMDB_KEY (stands in for the built-in key, ADR-0026)
 *   fakeAsound: the test-only FAKE libasound.so.2 (native/player/test/fake_asound.c, built by release/build.sh): the REAL
 *     player starts with --pcm-test --pcm-lib FILE --smartx-gid <our egid>; the fake records what its device consumed in
 *     <dir>/asound.raw (S16LE stereo), its events in <dir>/asound.jsonl, makes the SmartX locks in <dir>/smartx and reads
 *     new open faults from <dir>/asound_knobs.txt at every open (paths.asound*)
 *   shmDir: where the FAKE player writes its MGVF file (the emulator reads <repo>/.dev/shm); default <dir>/shm
 * @returns {Promise<{paths: object, env: object, startCore: Function, stopCore: Function, stop: Function, kind: string}>}
 */
async function startStack(o) {
    const dir = o.dir;
    const p = {
        state: path.join(dir, 'state'), core: path.join(dir, 'core.sock'), player: path.join(dir, 'player.sock'),
        ctl: path.join(dir, 'player-ctl.sock'), shm: o.shmDir || path.join(dir, 'shm'), media: path.join(dir, 'media'),
        coreLog: path.join(dir, 'core.log'), playerLog: path.join(dir, 'player.log'),
        asoundOut: path.join(dir, 'asound.raw'), asoundLog: path.join(dir, 'asound.jsonl'),
        asoundKnobs: path.join(dir, 'asound_knobs.txt'), smartxDir: path.join(dir, 'smartx')
    };
    [p.state, p.media].forEach(mkdir);
    if (!o.shmDir) mkdir(p.shm);
    const node = o.nodeBin || process.execPath;
    const kids = { core: null, player: null };
    const spawnLogged = (bin, args, env, logFile) => {
        const out = fs.openSync(logFile, 'a');
        const ch = cp.spawn(bin, args, { env: env, stdio: ['ignore', out, out] });
        fs.closeSync(out);
        return ch;
    };

    let player;
    if (o.playerBin) {
        const mgvf = path.join(p.shm, 'mgu-video-cinedrive');
        const args = ['--socket', p.player, '--ctl-socket', p.ctl, '--mgvf', mgvf, '--media-dir', p.media, '--hw', o.hw || 'off'];
        let env = process.env;
        if (o.fakeAsound) {
            // test seam only (docs/PLAYER.md §4.3b): the FAKE device; our egid stands in for mgu_alsa (the ADOPT/STRICT lock rule)
            mkdir(p.smartxDir);
            fs.writeFileSync(p.asoundKnobs, '');
            args.push('--pcm-test', '--pcm-lib', o.fakeAsound, '--smartx-gid', String(process.getegid()));
            env = Object.assign({}, process.env, { FAKE_ASOUND_OUT: p.asoundOut, FAKE_ASOUND_LOG: p.asoundLog,
                FAKE_ASOUND_LOCKDIR: p.smartxDir, FAKE_ASOUND_KNOBS: p.asoundKnobs });
        }
        player = spawnLogged(o.playerBin, args, env, p.playerLog);
    } else {
        player = spawnLogged(node, [path.join(ROOT, 'dev', 'fake_player.js'), '--sock', p.player, '--ctl', p.ctl, '--shm-dir', p.shm, '--quiet'], process.env, p.playerLog);
    }
    kids.player = player;
    await waitSocket(p.player); await waitSocket(p.ctl);

    const coreEnv = Object.assign({}, process.env, {
        CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_STATE_DIR: p.state, CINEDRIVE_CORE_SOCK: p.core,
        CINEDRIVE_PLAYER_CTL_SOCK: p.ctl, CINEDRIVE_LOG_LEVEL: 'DEBUG', NODE_EXTRA_CA_CERTS: o.certFile,
        CINEDRIVE_TMDB_KEY: o.tmdbKey || '', CINEDRIVE_DEV_TMDB_MOCK: o.tmdbOrigin
    });
    async function startCore() {
        try { if (fs.lstatSync(p.core).isSocket()) fs.unlinkSync(p.core); } catch (e) { /* none */ }
        kids.core = spawnLogged(node, ['-r', path.join(ROOT, 'dev', 'tmdb_mock_preload.js'), path.join(ROOT, 'services', 'cinedrive-core', 'main.js')], coreEnv, p.coreLog);
        await waitSocket(p.core);
    }
    function stopCore() {
        const ch = kids.core;
        if (!ch || ch.exitCode !== null || ch.signalCode !== null) return Promise.resolve(ch ? ch.exitCode : null);
        return new Promise(resolve => { ch.once('exit', code => resolve(code)); ch.kill('SIGTERM'); });
    }
    await startCore();
    return {
        kind: o.playerBin ? 'real' : 'fake',
        fakeAsound: !!(o.playerBin && o.fakeAsound),
        paths: p,
        env: { CINEDRIVE_CORE_SOCK: p.core, CINEDRIVE_PLAYER_SOCK: p.player },
        kids: kids,
        startCore: startCore,
        stopCore: stopCore,
        async stop() {
            await stopCore();
            const pl = kids.player;
            if (pl && pl.exitCode === null && pl.signalCode === null) await new Promise(r => { pl.once('exit', r); pl.kill('SIGTERM'); setTimeout(() => { try { pl.kill('SIGKILL'); } catch (e) { /* gone */ } }, 3000).unref(); });
        }
    };
}

module.exports = { startStack: startStack, waitSocket: waitSocket };
