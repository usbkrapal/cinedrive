// SPDX-License-Identifier: MIT
'use strict';
// Store post-install check (root), run by check.sh (component.json `check`). Adapted from mgu-lampa
// runtime/check.js (MIT, ours). Waits up to 20 s for a fresh status file of this version with the
// supervisor running, Core running and core.sock owned C:A 0660. The player is reported, not
// required: until the player supports sessions (PLAYER_CLIENT.md) it may be in backoff, and
// browsing still works. The player's audio group (status.json `audio`) is shown, never required.
//
// It passes with a note, without waiting, in two cases where the service cannot be serving yet and
// that is expected (mgu-lampa runtime/check.js passed the first one too):
//   - the CINEDRIVE app has no uid in MainApp's uids.txt (tool installed before the app);
//   - there is no status file at all (the supervisor has not run since boot) and recmgr has not
//     loaded our unit at this boot (activate.loadedThisBoot): recmgr whitelists tool services only
//     from the next boot, so on a first install the unit may not be started before this hook.
// UNVERIFIED ON CAR: the order in which mgu-deploy switches `current`, starts the unit and runs this
// hook (MGU_COMPATIBILITY §10.4 is INFERRED). This check therefore reads nothing below `current`.
const fs = require('fs'), path = require('path');
const identity = require('./identity');
const setup = require('./setup');

function monotonic() { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

/** '' when ready, else a reason code. options: {id, version, fs, now, alive, map} */
function inspect(options) {
    const io = options.fs || fs, id = options.id || identity(), map = options.map || (p => p);
    let status;
    try {
        const st = io.lstatSync(map(id.statusFile));
        if (!st.isFile() || st.size > 16384) return 'status-unavailable';
        status = JSON.parse(io.readFileSync(map(id.statusFile), 'utf8'));
    } catch (e) { return 'status-unavailable'; }
    if (!status || status.version !== options.version) return 'version-mismatch';
    const age = (options.now || Date.now)() - Date.parse(status.at);
    if (!Number.isFinite(age) || age < -5000 || age > 90000) return 'status-stale';
    if (!Number.isInteger(status.pid) || status.pid < 2 || !(options.alive || alive)(status.pid)) return 'supervisor-not-running';
    if (status.state === 'waiting_for_app') return 'waiting-for-app';
    if (status.state !== 'running') return 'supervisor-' + String(status.state).replace(/[^a-z_]/g, '');
    const core = status.children && status.children.core;
    if (!core || core.state !== 'running') return 'core-not-running';
    try {
        const s = io.lstatSync(map(id.coreSock));
        if (!s.isSocket() || s.uid !== id.coreUid || s.gid !== status.appUid || (s.mode & 0o777) !== 0o660) return 'core-socket-identity-mismatch';
    } catch (e) { return 'core-socket-unavailable'; }
    return '';
}

/**
 * One informational line about the player's audio group from status.json `audio` (setup.js
 * audioIdentity), or '' when the status has none. Never a failure: without the group films play
 * silent and the screen names the reason (plan 0.1.7 §4.1). options: {id, fs, map}
 */
function audioNote(options) {
    const io = options.fs || fs, id = options.id || identity(), map = options.map || (p => p);
    let a;
    try {
        const st = io.lstatSync(map(id.statusFile));
        if (!st.isFile() || st.size > 16384) return '';
        a = JSON.parse(io.readFileSync(map(id.statusFile), 'utf8')).audio;
    } catch (e) { return ''; }
    if (!a || typeof a !== 'object') return '';
    const group = /^[a-z_][a-z0-9_-]{0,31}$/.test(a.group) ? a.group : 'audio';
    const plugin = a.smartxPlugin === true ? '' : '; SmartX ALSA plugin not found';
    if (Number.isInteger(a.gid) && a.gid > 0) return 'cinedrive-d: film sound group ' + group + ' gid ' + a.gid + plugin;
    const reason = typeof a.reason === 'string' ? a.reason.replace(/[^a-z_]/g, '').slice(0, 32) : 'unknown';
    return 'cinedrive-d: warning: no usable ' + group + ' group (' + reason + '): films will play without sound' + plugin;
}

/** true / false when uids.txt could be read, null when it could not (then the status decides). */
function appRegistered(options) {
    if (options.appRegistered) return options.appRegistered();
    try {
        const ctx = setup.context(options.ctx || { id: options.id, fs: options.fs, map: options.map });
        return setup.readAppUid(ctx) !== null;
    } catch (e) { return null; }
}

async function waitReady(options) {
    if (appRegistered(options) === false) return { ready: false, waitingForApp: true };
    const loaded = options.serviceLoaded || (() => require('./activate').loadedThisBoot());
    if (inspect(options) === 'status-unavailable' && !loaded()) return { ready: false, waitingForReboot: true };
    const clock = options.clock || monotonic, sleep = options.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    const deadline = clock() + (options.timeout === undefined ? 20000 : options.timeout);
    for (;;) {
        const reason = inspect(options);
        if (!reason) return { ready: true };
        if (reason === 'waiting-for-app') return { ready: false, waitingForApp: true };
        if (clock() >= deadline) throw new Error('cinedrive-d readiness timed out: ' + reason);
        await sleep(250);
    }
}

module.exports = { inspect, waitReady, appRegistered, audioNote };
if (require.main === module) {
    (async () => {
        if (process.getuid() !== 0) throw new Error('Root check required');
        const prov = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'build-provenance.json'), 'utf8'));
        if (!/^\d+\.\d+\.\d+$/.test(prov.version)) throw new Error('Invalid build version');
        const r = await waitReady({ version: prov.version });
        console.log(r.ready ? 'cinedrive-d: Core is serving core.sock'
            : r.waitingForReboot ? 'cinedrive-d: the service starts after the head-unit restart required by recmgr'
                : 'cinedrive-d: waiting for the CINEDRIVE app to be installed');
        const note = r.ready ? audioNote({}) : '';
        if (note) console.log(note);
    })().catch(e => { console.error(e.message); process.exitCode = 1; });
}
