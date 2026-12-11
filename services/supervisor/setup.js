// SPDX-License-Identifier: MIT
'use strict';
// Root-side preparation for cinedrive-d (ARCHITECTURE §3, ADR-0024): app uid discovery from MainApp's
// uids.txt, collision checks of the fixed service uids, state/cache dirs, the run dir with one
// setgid directory per socket server, compatibility symlinks, the media tmpfs and the MGVF frame
// file owned by the app uid (renderer owner rule, U-V4), and the player's audio group as status
// (the launcher applies the same one group rule itself; ADR-0024).
//
// Every function takes a context `ctx` so the same code runs as root on the car and in tests with a
// fake owner table and a path prefix (services/supervisor/test/):
//   ctx.id        identity (identity.js)
//   ctx.fs        fs-like module (default: fs)
//   ctx.map(p)    maps an identity path to the real path (default: identity)
//   ctx.rootUid   owner expected for root-owned items (default 0)
//   ctx.mount(dir, options) -> {ok, error}  mounts the media tmpfs (default: /bin/mount)
//   ctx.mounted(dir) -> bool                  is dir a mount point (default: /proc/self/mountinfo)
// Nothing here talks to the network or parses remote data (ARCHITECTURE §9.1).
//
// uids.txt parsing, the passwd / mgu-uplink collision checks and readOwned/writeRoot are adapted from
// mgu-lampa runtime/setup.js (MIT, ours; derived from pllanaio/mgu-browser, MIT).
const fs = require('fs'), path = require('path'), cp = require('child_process');
const identityModule = require('./identity');

const APP_UID_MIN = 12203, APP_UID_MAX = 65535;
const MGVF_ATTEMPTS = 5;
const C = fs.constants;

function context(ctx) {
    ctx = ctx || {};
    return {
        id: ctx.id || identityModule(),
        fs: ctx.fs || fs,
        map: ctx.map || (p => p),
        rootUid: ctx.rootUid === undefined ? 0 : ctx.rootUid,
        mount: ctx.mount || defaultMount,
        mounted: ctx.mounted || defaultMounted
    };
}

/** uids.txt line "<uid>=<appId>" written by the OAP manager (oap_12201). null when not installed. */
function appUid(text, appId) {
    const re = new RegExp('^([0-9]+)=' + identityModule.escapeRegExp(appId) + '\\s*$');
    const ids = String(text).split('\n').map(l => re.exec(l.trim())).filter(Boolean).map(m => Number(m[1]));
    if (ids.length > 1 || ids.some(id => !Number.isInteger(id) || id < APP_UID_MIN || id > APP_UID_MAX)) throw new Error('Invalid or duplicate app identity in uids.txt');
    return ids.length ? ids[0] : null;
}

/** An /etc/passwd account (other than ownName) that uses uid. */
function passwdConflict(text, uid, ownName) {
    const rows = String(text).split('\n').filter(Boolean).map(l => l.split(':'));
    const hit = rows.filter(p => p.length >= 3 && /^[0-9]+$/.test(p[2]) && Number(p[2]) === uid && p[0] !== ownName);
    return hit.length ? hit[0][0] : null;
}

/** Numeric uids in one mgu-uplink uids.d drop-in ("#" comments, any whitespace or commas). */
function uplinkUids(text) {
    const out = [];
    String(text).split('\n').forEach(line => {
        line.split('#')[0].split(/[\s,]+/).forEach(token => { if (/^[0-9]{1,10}$/.test(token)) out.push(Number(token)); });
    });
    return out;
}

/** Name of another component's drop-in that registered uid. */
function uplinkConflict(files, uid, ownName) {
    for (const name of Object.keys(files).sort()) {
        if (name === ownName) continue;
        if (uplinkUids(files[name]).indexOf(uid) >= 0) return name;
    }
    return null;
}

/** /etc/group lines for `name`: like cinedrive_launch.c group_gid(), only lines that start with `name:`. */
function groupRows(text, name) { return String(text).split('\n').filter(l => l.slice(0, name.length + 1) === name + ':').map(l => l.replace(/\r$/, '').split(':')); }

/** /etc/group gid of `name`, or null. Same reading as cinedrive_launch.c group_gid(): exactly one
 *  line, four fields, decimal 1..65535 without leading zeros. */
function groupGid(text, name) {
    const rows = groupRows(text, name);
    if (rows.length !== 1 || rows[0].length < 4 || !/^[1-9][0-9]{0,4}$/.test(rows[0][2])) return null;
    const gid = Number(rows[0][2]);
    return gid <= 65535 ? gid : null;
}

/**
 * The one group rule (ADR-0024), the same as cinedrive_launch.c audio_gid(): the gid of
 * id.audio.group for the player, or null with a reason code: 'duplicate' (two lines), 'missing'
 * (no usable line), 'forbidden_duplicate', 'forbidden_gid' (same gid as id.audio.forbiddenGroups),
 * 'uid_clash' (equals a service uid or the app uid). `app` null: not compared.
 */
function audioGroupRule(text, id, app) {
    const name = id.audio.group, forbidden = id.audio.forbiddenGroups[0];
    if (groupRows(text, name).length > 1) return { gid: null, reason: 'duplicate' };
    const gid = groupGid(text, name);
    if (gid === null) return { gid: null, reason: 'missing' };
    if (groupRows(text, forbidden).length > 1) return { gid: null, reason: 'forbidden_duplicate' };
    if (groupGid(text, forbidden) === gid) return { gid: null, reason: 'forbidden_gid' };
    if (gid === id.coreUid || gid === id.playerUid || (app !== null && app !== undefined && gid === app)) return { gid: null, reason: 'uid_clash' };
    return { gid: gid, reason: null };
}

// Where the stock SmartX ALSA plugin is looked for (list from mgu-lampa runtime/setup.js
// audioIdentity, MIT, ours). Reported only: there is no plugin gate, because withholding the group
// would not stop the plugin from being loaded (plan 0.1.7 §4.1).
const SMARTX_PLUGINS = ['/usr/lib/alsa-lib/libasound_module_pcm_smartx.so', '/usr/lib64/alsa-lib/libasound_module_pcm_smartx.so',
    '/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_pcm_smartx.so'];

function smartxPlugin(ctx) {
    return SMARTX_PLUGINS.some(file => {
        try {
            const st = ctx.fs.lstatSync(ctx.map(file));
            return st.isFile() && !st.isSymbolicLink() && st.uid === ctx.rootUid && !(st.mode & 0o022);
        } catch (e) { return false; }
    });
}

/**
 * status.json `audio`: {group, gid, smartxPlugin[, reason]}. Never throws: a missing or refused
 * group means silent films (the screen names the reason), not a failed service.
 */
function audioIdentity(ctxIn, app) {
    const ctx = context(ctxIn);
    let rule;
    try { rule = audioGroupRule(readRootSafe(ctx, '/etc/group'), ctx.id, app); } catch (e) {
        rule = { gid: null, reason: e && e.code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
    const out = { group: ctx.id.audio.group, gid: rule.gid, smartxPlugin: smartxPlugin(ctx) };
    if (rule.reason) out.reason = rule.reason;
    return out;
}

/** /etc/group with exactly the launcher's trust check (cinedrive_launch.c group_gid() + root_safe()):
 *  no symlink, a regular file owned by root, not group/other writable. No link-count or size test,
 *  so status.json refuses exactly the files the launcher refuses. */
function readRootSafe(ctx, name) {
    const io = ctx.fs;
    const fd = io.openSync(ctx.map(name), C.O_RDONLY | C.O_NOFOLLOW);
    try {
        const s = io.fstatSync(fd);
        if (!s.isFile() || s.uid !== ctx.rootUid || (s.mode & 0o022)) throw new Error('Unsafe input file ' + name);
        return io.readFileSync(fd, 'utf8');
    } finally { io.closeSync(fd); }
}

/** Reads a small regular file owned by one of `owners`, not group/other writable (group write allowed
 *  when the file's group is trustedGroup). No symlinks, one link. */
function readOwned(ctx, name, owners, max, trustedGroup) {
    const io = ctx.fs;
    const fd = io.openSync(ctx.map(name), C.O_RDONLY | C.O_NOFOLLOW);
    try {
        const s = io.fstatSync(fd), forbidden = trustedGroup !== undefined && s.gid === trustedGroup ? 0o002 : 0o022;
        if (!s.isFile() || s.nlink !== 1 || owners.indexOf(s.uid) < 0 || (s.mode & forbidden) || s.size > max) throw new Error('Unsafe input file ' + name);
        return io.readFileSync(fd, 'utf8');
    } finally { io.closeSync(fd); }
}

function readUplinkDropIns(ctx) {
    const files = {};
    let names;
    try { names = ctx.fs.readdirSync(ctx.map(ctx.id.uplinkUidsDir)); } catch (e) { if (e.code === 'ENOENT') return files; throw e; }
    for (const name of names) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) continue;
        // Only root can write the folder, so an unreadable or unsafe drop-in cannot hide a conflict.
        try { files[name] = readOwned(ctx, ctx.id.uplinkUidsDir + '/' + name, [ctx.rootUid], 65536); } catch (e) { /* skipped */ }
    }
    return files;
}

/** Throws (code 'uid_conflict') when a service uid is taken by a system account or another tool. */
function checkUids(ctx) {
    const id = ctx.id;
    const passwd = readOwned(ctx, '/etc/passwd', [ctx.rootUid], 1048576);
    const dropIns = readUplinkDropIns(ctx);
    for (const uid of [id.coreUid, id.playerUid]) {
        const account = passwdConflict(passwd, uid, id.toolId);
        const other = account ? null : uplinkConflict(dropIns, uid, id.toolId);
        if (account || other) {
            const e = new Error('Service uid ' + uid + ' is ' + (account ? 'the system account ' + account : 'registered with mgu-uplink by ' + other));
            e.code = 'uid_conflict';
            throw e;
        }
    }
}

/** Reads the app uid; null while the app is not installed. */
function readAppUid(ctx) {
    let text;
    try { text = readOwned(ctx, ctx.id.uidsTxt, [ctx.rootUid, ctx.id.mainAppUid], 262144, ctx.id.mainAppUid); } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
    }
    const uid = appUid(text, ctx.id.appId);
    if (uid !== null && (uid === ctx.id.coreUid || uid === ctx.id.playerUid)) throw new Error('App uid equals a service uid');
    return uid;
}

/** An existing directory owned by root and not writable by group/other (no symlink). */
function requireRootDir(ctx, name) {
    const st = ctx.fs.lstatSync(ctx.map(name));
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== ctx.rootUid || (st.mode & 0o022)) throw new Error('Untrusted directory ' + name);
}

/**
 * Makes `name` a directory with exactly uid:gid and mode (incl. setgid). The parent must already be
 * trusted (root-owned): the directory is opened O_NOFOLLOW|O_DIRECTORY and fixed through the fd.
 */
function ensureDir(ctx, name, mode, uid, gid) {
    const io = ctx.fs, real = ctx.map(name);
    try { io.mkdirSync(real, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const fd = io.openSync(real, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    try {
        let st = io.fstatSync(fd);
        if (!st.isDirectory()) throw new Error('Not a directory: ' + name);
        if (st.uid !== uid || st.gid !== gid) io.fchownSync(fd, uid, gid);
        // chown clears set-id bits on some systems: set the mode after it.
        st = io.fstatSync(fd);
        if ((st.mode & 0o7777) !== mode) io.fchmodSync(fd, mode);
        st = io.fstatSync(fd);
        if (st.uid !== uid || st.gid !== gid || (st.mode & 0o7777) !== mode) throw new Error('Cannot set owner/mode of ' + name);
    } finally { io.closeSync(fd); }
}

/** Makes `link` a symlink to `target` (in a root-owned directory). */
function ensureSymlink(ctx, link, target) {
    const io = ctx.fs, real = ctx.map(link);
    try {
        const st = io.lstatSync(real);
        if (st.isSymbolicLink() && io.readlinkSync(real) === target) return;
        if (st.isDirectory()) throw new Error('Directory in place of ' + link);
        io.unlinkSync(real);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    io.symlinkSync(target, real);
}

/** Removes a stale socket file left by a crashed server (only sockets; anything else throws). */
function clearSocket(ctx, name) {
    const real = ctx.map(name);
    let st;
    try { st = ctx.fs.lstatSync(real); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
    if (!st.isSocket()) throw new Error('Not a socket: ' + name);
    ctx.fs.unlinkSync(real);
    return true;
}

/**
 * The MGVF frame file: regular, one link, owner app uid, group player gid, mode 0660 (ARCHITECTURE
 * §3, TASKS P-9). /dev/shm is world-writable and sticky, so anything else found there (another
 * owner, a symlink, a hard link, other bits) is removed and the file is created anew with O_EXCL.
 */
function ensureMgvf(ctx, app) {
    const io = ctx.fs, id = ctx.id, real = ctx.map(id.mgvfFile);
    let fd = -1;
    try { fd = io.openSync(real, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ELOOP') throw e; }
    if (fd >= 0) {
        let ok = false;
        try {
            const st = io.fstatSync(fd);
            ok = st.isFile() && st.nlink === 1 && st.uid === app && st.gid === id.playerUid && (st.mode & 0o7777) === 0o660;
        } finally { io.closeSync(fd); }
        if (ok) return 'kept';
    }
    // Another local uid can create the name between our unlink and the O_EXCL open (DoS only: no
    // symlink is followed). Retry a few times, then fail with a clear reason for status.json.
    for (let attempt = 1; ; attempt++) {
        try { io.unlinkSync(real); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        try { fd = io.openSync(real, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600); break; } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            if (attempt >= MGVF_ATTEMPTS) throw new Error('Frame file name taken by another process (' + attempt + ' attempts)');
        }
    }
    try {
        io.fchownSync(fd, app, id.playerUid);
        io.fchmodSync(fd, 0o660);
        const st = io.fstatSync(fd);
        if (!st.isFile() || st.uid !== app || st.gid !== id.playerUid || (st.mode & 0o7777) !== 0o660) throw new Error('Cannot set owner/mode of the frame file');
    } finally { io.closeSync(fd); }
    return 'created';
}

function defaultMounted(dir) {
    let text;
    try { text = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch (e) { return false; }
    return text.split('\n').some(l => l.split(' ')[4] === dir);
}
function defaultMount(dir, options) {
    const r = cp.spawnSync('/bin/mount', ['-t', 'tmpfs', '-o', options, 'cinedrive-media', dir], { encoding: 'utf8', timeout: 10000, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } });
    if (r.error || r.status !== 0) return { ok: false, error: r.error ? r.error.code : String(r.stderr || '').trim().slice(0, 200) };
    return { ok: true };
}

/**
 * Media dir for the player's ADTS files: a size-capped tmpfs (P:P 0711), so MediaPlayer can read
 * the files and a runaway writer cannot fill /run. When mounting fails it stays a plain directory in
 * /run (the player bounds its own files); the status file says so.
 */
function ensureMedia(ctx) {
    const id = ctx.id, real = ctx.map(id.mediaDir);
    ensureDir(ctx, id.mediaDir, 0o711, id.playerUid, id.playerUid);
    if (ctx.mounted(real)) return { tmpfs: true };
    const options = 'size=' + id.mediaTmpfsMB + 'm,mode=0711,uid=' + id.playerUid + ',gid=' + id.playerUid + ',nodev,nosuid,noexec';
    const r = ctx.mount(real, options);
    if (!r.ok) return { tmpfs: false, error: r.error || 'mount failed' };
    ensureDir(ctx, id.mediaDir, 0o711, id.playerUid, id.playerUid);
    return { tmpfs: true };
}

/** The run dir: root 0755, status file, socket dirs (setgid, ADR-0024) and compatibility symlinks. */
function prepareRun(ctx, app) {
    const id = ctx.id, root = ctx.rootUid;
    requireRootDir(ctx, path.posix.dirname(id.runDir));
    ensureDir(ctx, id.runDir, 0o755, root, root);
    if (app === null) return;
    ensureDir(ctx, id.coreDir, 0o2750, id.coreUid, app);
    ensureDir(ctx, id.imgDir, 0o2750, id.coreUid, app);
    ensureDir(ctx, id.playerDir, 0o2750, id.playerUid, app);
    ensureDir(ctx, id.playerCtlDir, 0o2750, id.playerUid, id.coreUid);
    ensureSymlink(ctx, id.coreSockLink, path.posix.relative(id.runDir, id.coreSock));
    ensureSymlink(ctx, id.playerSockLink, path.posix.relative(id.runDir, id.playerSock));
    ensureSymlink(ctx, id.playerCtlSockLink, path.posix.relative(id.runDir, id.playerCtlSock));
}

/**
 * Everything the children need. Returns {ready:false, appUid:null} while the app is not installed.
 * Throws on unsafe state (err.code 'uid_conflict' for a taken service uid).
 */
function prepare(ctxIn) {
    const ctx = context(ctxIn), id = ctx.id, root = ctx.rootUid;
    for (const p of ['/var', '/var/opt']) requireRootDir(ctx, p);
    ensureDir(ctx, id.root, 0o755, root, root);
    checkUids(ctx);
    ensureDir(ctx, id.stateDir, 0o700, id.coreUid, id.coreUid);
    ensureDir(ctx, id.cacheDir, 0o700, id.coreUid, id.coreUid);
    const app = readAppUid(ctx);
    prepareRun(ctx, app);
    if (app === null) return { ready: false, appUid: null };
    const media = ensureMedia(ctx);
    const mgvf = ensureMgvf(ctx, app);
    return { ready: true, appUid: app, coreUid: id.coreUid, playerUid: id.playerUid, mediaTmpfs: media.tmpfs, mgvf: mgvf, audio: audioIdentity(ctx, app) };
}

/** Writes a small root-owned file atomically (tmp + rename) with the given mode. */
function writeRootFile(ctxIn, name, text, mode) {
    const ctx = context(ctxIn), io = ctx.fs, real = ctx.map(name), tmp = real + '.tmp';
    try { io.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const fd = io.openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, mode);
    try { io.writeSync(fd, text); io.fchmodSync(fd, mode); } finally { io.closeSync(fd); }
    io.renameSync(tmp, real);
}

module.exports = {
    context, appUid, passwdConflict, uplinkUids, uplinkConflict, groupGid, audioGroupRule, audioIdentity, smartxPlugin, SMARTX_PLUGINS, readOwned, readUplinkDropIns, checkUids,
    readAppUid, requireRootDir, ensureDir, ensureSymlink, clearSocket, ensureMgvf, ensureMedia, prepareRun, prepare,
    writeRootFile, APP_UID_MIN, APP_UID_MAX
};
