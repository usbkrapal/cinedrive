// SPDX-License-Identifier: MIT
'use strict';
// cinedrive-d root supervisor (units/cinedrive-d.service; ARCHITECTURE §3, ADR-0024).
//
//   /usr/bin/node /var/opt/cinedrive-d/current/services/supervisor/supervisor.js
//
// It prepares dirs, sockets dirs, the media tmpfs and the MGVF file (setup.js), waits until MainApp
// has given the app a uid (uids.txt), then starts two children through the C launcher
// bin/cinedrive-launch, which drops to the fixed service uids and execs:
//   core    /usr/bin/node services/cinedrive-core/main.js   (uid C, internet)
//   player  bin/cinedrive-playerd                            (uid P, internet, + groups video, mgu_alsa)
// A child that exits is started again with exponential backoff (1 s .. 60 s, reset after 60 s of
// uptime). The supervisor itself never exits because of a child, a missing app or a setup error:
// on this firmware "the lifecycle manager reboots the head unit when a service stops" (VERIFIED
// maintainer statement, MGU_COMPATIBILITY §6). It exits only on SIGTERM/SIGINT (systemd stop).
// State goes to /run/cinedrive/status.json (root 0644, no secrets, no URLs). It is rewritten on every
// change and at least every 30 s (heartbeat), because the Store check (check.js) treats a status older
// than 90 s as stale.
//
// It stays root (it must recreate dirs and the frame file between child restarts), runs no network
// code and parses no remote data (ARCHITECTURE §9.1). Child environments are rebuilt by the
// launcher from compiled-in values; the supervisor passes only validated numbers and the version.
const cp = require('child_process'), fs = require('fs'), path = require('path');
const setup = require('./setup');
const identityModule = require('./identity');

const DEFAULTS = {
    waitAppMs: 5000,      // poll uids.txt while the app is not installed
    retryMs: 30000,       // setup failed / uid conflict: try again
    watchMs: 15000,       // re-read the app uid while running (reinstall gives a new uid)
    confirmMs: 2000,      // a changed app uid must be read twice in a row, this far apart
    heartbeatMs: 30000,   // rewrite status.json at least this often (check.js: stale after 90 s)
    baseMs: 1000, maxMs: 60000, stableMs: 60000,   // child restart backoff
    killMs: 5000          // SIGTERM -> SIGKILL on stop
};
const ROLES = ['core', 'player'];

function shortError(e) {
    return String((e && e.message) || e).replace(/[\r\n]+/g, ' ').slice(0, 200);
}

/**
 * @param {object} opts
 *   ctx        setup context (see setup.js); default: real root context
 *   version    tool version (x.y.z), passed to Core
 *   launcher   absolute path of cinedrive-launch
 *   spawn      child_process.spawn compatible (tests: fake children)
 *   timers     {setTimeout, clearTimeout}; now() -> ms
 *   writeStatus(obj)  default: setup.writeRootFile(statusFile)
 *   log        {info, warn, error}
 *   + any key of DEFAULTS
 */
function createSupervisor(opts) {
    opts = opts || {};
    const ctx = setup.context(opts.ctx);
    const id = ctx.id;
    const cfg = {};
    Object.keys(DEFAULTS).forEach(k => { cfg[k] = opts[k] === undefined ? DEFAULTS[k] : opts[k]; });
    const spawn = opts.spawn || cp.spawn;
    const timers = opts.timers || { setTimeout: setTimeout, clearTimeout: clearTimeout };
    const now = opts.now || Date.now;
    const log = opts.log || { info: m => console.log('cinedrive-d: ' + m), warn: m => console.error('cinedrive-d: ' + m), error: m => console.error('cinedrive-d: ' + m) };
    const prepare = opts.prepare || (() => setup.prepare(ctx));
    const version = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(opts.version || '') ? opts.version : '0.0.0';
    const writeStatus = opts.writeStatus || (obj => setup.writeRootFile(ctx, id.statusFile, JSON.stringify(obj) + '\n', 0o644));

    const st = { state: 'init', appUid: null, mediaTmpfs: null, audio: null, audioLogged: '', error: null, stopping: false, generation: 0, timer: null, watch: null,
        heartbeat: null, pendingUid: undefined };
    const children = {};
    ROLES.forEach(r => { children[r] = { role: r, proc: null, state: 'stopped', pid: null, restarts: 0, failures: 0, startedAt: 0, lastExit: null, timer: null, nextAt: 0 }; });

    function snapshot() {
        const out = { schema: 1, tool: id.toolId, version: version, state: st.state, at: new Date(now()).toISOString(), pid: process.pid,
            appUid: st.appUid, mediaTmpfs: st.mediaTmpfs, children: {} };
        if (st.error) out.error = st.error;
        if (st.audio) out.audio = st.audio;
        ROLES.forEach(r => {
            const c = children[r];
            out.children[r] = { state: c.state, pid: c.pid, restarts: c.restarts, lastExit: c.lastExit };
            if (c.state === 'backoff') out.children[r].nextStartInMs = Math.max(0, c.nextAt - now());
        });
        return out;
    }
    function publish() {
        try { writeStatus(snapshot()); } catch (e) { log.warn('status file not written: ' + shortError(e)); }
    }
    let logged = '';
    function setState(state, error) {
        st.state = state;
        st.error = error || null;
        const line = state + (error ? ': ' + error : '');
        if (line !== logged) log.info(line);
        logged = line;
        publish();
    }
    function later(fn, ms) {
        const t = timers.setTimeout(() => { try { fn(); } catch (e) { log.error('internal: ' + shortError(e)); } }, ms);
        if (t && typeof t.unref === 'function' && opts.unrefTimers) t.unref();
        return t;
    }

    function heartbeat() {
        st.heartbeat = null;
        if (st.stopping) return;
        publish();
        st.heartbeat = later(heartbeat, cfg.heartbeatMs);
    }

    // The player's audio group (setup.audioIdentity; the launcher applies the same rule itself).
    // Missing or refused: a warning only, films then play silent and the screen names the reason.
    function setAudio(audio) {
        st.audio = audio || null;
        if (!st.audio) return;
        const line = st.audio.gid ? 'audio group ' + st.audio.group + ' gid ' + st.audio.gid
            : 'warning: no usable audio group ' + st.audio.group + ' (' + st.audio.reason + '); film sound will be silent';
        const full = line + (st.audio.smartxPlugin ? '' : '; SmartX ALSA plugin not found');
        if (full !== st.audioLogged) (st.audio.gid && st.audio.smartxPlugin ? log.info : log.warn)(full);
        st.audioLogged = full;
    }

    function argv(role) {
        const a = [role, '--app-uid', String(st.appUid)];
        if (role === 'core') a.push('--version', version);
        return a;
    }
    function beforeStart(role) {
        if (role === 'core') setup.clearSocket(ctx, id.coreSock);
        else {
            setup.clearSocket(ctx, id.playerSock);
            setup.clearSocket(ctx, id.playerCtlSock);
            setup.ensureMgvf(ctx, st.appUid);
            const media = setup.ensureMedia(ctx);
            st.mediaTmpfs = media.tmpfs;
            setAudio(setup.audioIdentity(ctx, st.appUid));
        }
    }

    function startChild(role) {
        const c = children[role], gen = st.generation;
        c.timer = null;
        if (st.stopping || st.state !== 'running' || c.proc) return;
        let proc;
        c.startedAt = 0;
        try {
            beforeStart(role);
            c.state = 'starting';
            proc = spawn(opts.launcher || path.join(id.root, 'current', id.launcher), argv(role), {
                stdio: ['ignore', 'inherit', 'inherit'], env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' }
            });
        } catch (e) {
            log.error(role + ' not started: ' + shortError(e));
            return childGone(role, gen, null, { code: null, signal: null, error: (e && e.code) || 'spawn' });
        }
        c.proc = proc;
        c.pid = proc.pid || null;
        c.startedAt = now();
        c.state = 'running';
        log.info(role + ' started (pid ' + c.pid + ')');
        publish();
        let done = false;
        const finish = info => { if (done) return; done = true; childGone(role, gen, proc, info); };
        proc.on('error', e => finish({ code: null, signal: null, error: (e && e.code) || 'spawn' }));
        proc.on('exit', (code, signal) => finish({ code: code, signal: signal }));
    }

    function childGone(role, gen, proc, info) {
        const c = children[role];
        if (proc && c.proc !== proc) return;
        const ran = c.startedAt ? now() - c.startedAt : 0;
        c.proc = null; c.pid = null;
        c.lastExit = { code: info.code, signal: info.signal, afterMs: ran };
        if (info.error) c.lastExit.error = info.error;
        if (st.stopping || gen !== st.generation || st.state !== 'running') { c.state = 'stopped'; publish(); return; }
        if (ran >= cfg.stableMs) c.failures = 0;
        c.failures++;
        c.restarts++;
        const delay = Math.min(cfg.maxMs, cfg.baseMs * Math.pow(2, Math.min(c.failures - 1, 20)));
        c.state = 'backoff';
        c.nextAt = now() + delay;
        log.warn(role + ' exited (code ' + info.code + ', signal ' + info.signal + (info.error ? ', ' + info.error : '') + '); restart in ' + delay + ' ms');
        c.timer = later(() => startChild(role), delay);
        publish();
    }

    function stopChildren() {
        st.generation++;
        const waits = ROLES.map(role => {
            const c = children[role];
            if (c.timer) { timers.clearTimeout(c.timer); c.timer = null; }
            c.failures = 0;
            if (!c.proc) { c.state = 'stopped'; return Promise.resolve(); }
            const proc = c.proc;
            return new Promise(resolve => {
                let killer = null;
                const gone = () => { if (killer) timers.clearTimeout(killer); resolve(); };
                proc.once('exit', gone);
                proc.once('error', gone);
                try { proc.kill('SIGTERM'); } catch (e) { /* already gone */ }
                killer = timers.setTimeout(() => { try { proc.kill('SIGKILL'); } catch (e) { /* gone */ } }, cfg.killMs);
            });
        });
        return Promise.all(waits);
    }

    function cycle() {
        st.timer = null;
        if (st.stopping) return;
        let r;
        st.state = 'preparing';
        try { r = prepare(); } catch (e) {
            setState(e && e.code === 'uid_conflict' ? 'uid_conflict' : 'setup_failed', shortError(e));
            st.timer = later(cycle, cfg.retryMs);
            return;
        }
        if (!r.ready) {
            st.appUid = null;
            setState('waiting_for_app');
            st.timer = later(cycle, cfg.waitAppMs);
            return;
        }
        st.appUid = r.appUid;
        st.mediaTmpfs = r.mediaTmpfs;
        setAudio(r.audio);
        if (!r.mediaTmpfs) log.warn('media dir is not a tmpfs (mount failed); the player bounds its own files');
        setState('running');
        ROLES.forEach(startChild);
        st.watch = later(watch, cfg.watchMs);
    }

    function watch() {
        st.watch = null;
        if (st.stopping || st.state !== 'running') return;
        let current;
        try { current = setup.readAppUid(ctx); } catch (e) {
            log.warn('uids.txt unreadable: ' + shortError(e));
            st.watch = later(watch, cfg.watchMs);
            return;
        }
        if (current === st.appUid) { st.pendingUid = undefined; st.watch = later(watch, cfg.watchMs); return; }
        // One read is not enough: a torn or in-progress rewrite of uids.txt by MainApp must not
        // restart both children. Act only when two reads in a row agree on the new value.
        if (st.pendingUid !== current) {
            st.pendingUid = current;
            st.watch = later(watch, cfg.confirmMs);
            return;
        }
        st.pendingUid = undefined;
        log.info('app uid changed (' + st.appUid + ' -> ' + current + '); restarting children');
        st.state = 'restarting';
        publish();
        stopChildren().then(() => { if (!st.stopping) cycle(); });
    }

    return {
        start() { cycle(); if (!st.heartbeat && !st.stopping) st.heartbeat = later(heartbeat, cfg.heartbeatMs); },
        stop() {
            st.stopping = true;
            if (st.timer) timers.clearTimeout(st.timer);
            if (st.watch) timers.clearTimeout(st.watch);
            if (st.heartbeat) { timers.clearTimeout(st.heartbeat); st.heartbeat = null; }
            return stopChildren().then(() => { st.state = 'stopped'; ROLES.forEach(r => { children[r].state = 'stopped'; }); publish(); });
        },
        status: snapshot,
        children: children
    };
}

function readVersion(root) {
    try {
        const p = JSON.parse(fs.readFileSync(path.join(root, 'build-provenance.json'), 'utf8'));
        if (/^\d+\.\d+\.\d+$/.test(p.version)) return p.version;
    } catch (e) { /* development tree */ }
    try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version; } catch (e) { return '0.0.0'; }
}

function main() {
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
        console.error('cinedrive-d: root service only');
        process.exitCode = 78;
        return;
    }
    process.umask(0o022);
    const id = identityModule();
    const toolRoot = path.resolve(__dirname, '..', '..');
    const sup = createSupervisor({ version: readVersion(toolRoot), launcher: path.join(toolRoot, id.launcher) });
    // Never die on a bug in a callback: a stopped service can reboot the head unit.
    process.on('uncaughtException', e => console.error('cinedrive-d: internal error: ' + shortError(e)));
    process.on('unhandledRejection', e => console.error('cinedrive-d: internal error: ' + shortError(e)));
    let stopping = false;
    ['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, () => {
        if (stopping) return;
        stopping = true;
        sup.stop().then(() => process.exit(0), () => process.exit(0));
    }));
    process.on('SIGHUP', () => { /* ignored */ });
    sup.start();
}

module.exports = { createSupervisor, readVersion, DEFAULTS, ROLES };
if (require.main === module) main();
