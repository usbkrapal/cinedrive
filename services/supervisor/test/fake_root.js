// SPDX-License-Identifier: MIT
'use strict';
// Test helpers for the supervisor without root: a temp dir standing in for "/", an fs wrapper that
// records chown/chmod in a FAKE owner table (real files, fake uid/gid/mode bits), fake timers and
// fake child processes. The real-root behaviour is tested in Docker (native/launcher/test/).
const fs = require('fs'), path = require('path'), EventEmitter = require('events');
const { mkdtemp, mkdirp, rmrf } = require('../../../test/lib/tmp');
const identityModule = require('../identity');

const S_IFMT = 0o170000;

/** fs-like object; owner/mode changes are kept in a table keyed by real path. */
function fakeOwnerFs() {
    const meta = new Map(), fds = new Map();
    function decorate(st, p) {
        const m = meta.get(p);
        if (!m) return st;
        const out = Object.create(st);
        if (m.uid !== undefined) out.uid = m.uid;
        if (m.gid !== undefined) out.gid = m.gid;
        if (m.perm !== undefined) out.mode = (st.mode & S_IFMT) | m.perm;
        return out;
    }
    function set(p, values) { meta.set(p, Object.assign({}, meta.get(p) || {}, values)); }
    const api = Object.create(fs);
    Object.assign(api, {
        openSync(p, flags, mode) { const fd = fs.openSync(p, flags, mode); fds.set(fd, p); return fd; },
        closeSync(fd) { fds.delete(fd); return fs.closeSync(fd); },
        fstatSync(fd) { return decorate(fs.fstatSync(fd), fds.get(fd)); },
        lstatSync(p) { return decorate(fs.lstatSync(p), p); },
        statSync(p) { return decorate(fs.statSync(p), p); },
        fchownSync(fd, uid, gid) { set(fds.get(fd), { uid: uid, gid: gid }); },
        chownSync(p, uid, gid) { set(p, { uid: uid, gid: gid }); },
        fchmodSync(fd, mode) { set(fds.get(fd), { perm: mode & 0o7777 }); },
        chmodSync(p, mode) { set(p, { perm: mode & 0o7777 }); },
        unlinkSync(p) { meta.delete(p); return fs.unlinkSync(p); },
        renameSync(a, b) { const m = meta.get(a); meta.delete(a); if (m) meta.set(b, m); else meta.delete(b); return fs.renameSync(a, b); },
        mkdirSync(p, mode) { fs.mkdirSync(p, mode); set(p, { perm: (mode === undefined ? 0o755 : mode) & 0o7777 }); }
    });
    api.fake = { set: set, meta: meta };
    return api;
}

/**
 * A fake "/" with /var/opt, /run, /dev/shm, /etc/passwd and (optionally) a FIXTURE uids.txt and
 * a FIXTURE /etc/group (opts.group).
 * Returns {dir, ctx, fs, id, map, owner(p), writeUids(text, meta), cleanup()}.
 */
function fakeRoot(opts) {
    opts = opts || {};
    const dir = mkdtemp('cd-sup-');
    const id = identityModule();
    const io = fakeOwnerFs();
    const me = process.getuid();
    const map = p => path.join(dir, p);
    ['/var/opt', '/run', '/dev/shm', '/etc', path.dirname(id.uidsTxt), id.uplinkUidsDir].forEach(p => mkdirp(map(p)));
    fs.chmodSync(map('/var'), 0o755); fs.chmodSync(map('/var/opt'), 0o755); fs.chmodSync(map('/run'), 0o755);
    fs.writeFileSync(map('/etc/passwd'), opts.passwd || 'root:x:0:0:root:/root:/bin/sh\nfixture_user:x:1000:1000::/home/fixture:/bin/sh\n', { mode: 0o644 });
    // FIXTURE /etc/group only when asked: without it the audio group is reported 'missing'.
    if (opts.group !== undefined) fs.writeFileSync(map('/etc/group'), opts.group, { mode: 0o644 });
    const mounts = [];
    const ctx = {
        id: id, fs: io, map: map, rootUid: me,
        mount: (d, o) => { mounts.push({ dir: d, options: o }); return opts.mountOk ? { ok: true } : { ok: false, error: 'FIXTURE mount refused' }; },
        mounted: () => false
    };
    function writeUids(text, m) {
        const p = map(id.uidsTxt);
        fs.writeFileSync(p, text, { mode: 0o644 });
        io.fake.set(p, Object.assign({ uid: me, gid: me, perm: 0o644 }, m || {}));
    }
    if (opts.app !== undefined && opts.app !== null) writeUids('12290=fixture_other_app\n' + opts.app + '=' + id.appId + '\n');
    function owner(p) {
        const st = io.lstatSync(map(p));
        return st.uid + ':' + st.gid + ' ' + (st.mode & 0o7777).toString(8);
    }
    return { dir: dir, ctx: ctx, fs: io, id: id, map: map, owner: owner, writeUids: writeUids, mounts: mounts, cleanup: () => rmrf(dir) };
}

/** Manual timers: {setTimeout, clearTimeout, now, advance(ms)} */
function fakeTimers(start) {
    let now = start || 1000000, seq = 0;
    const list = [];
    const t = {
        now: () => now,
        setTimeout(fn, ms) { const item = { id: ++seq, at: now + ms, fn: fn }; list.push(item); return item; },
        clearTimeout(item) { const i = list.indexOf(item); if (i >= 0) list.splice(i, 1); },
        pending: () => list.slice(),
        advance(ms) {
            const end = now + ms;
            for (;;) {
                list.sort((a, b) => a.at - b.at || a.id - b.id);
                if (!list.length || list[0].at > end) break;
                const item = list.shift();
                now = item.at;
                item.fn();
            }
            now = end;
        }
    };
    return t;
}

/** spawn() replacement: records calls; children exit when told. */
function fakeSpawner() {
    const calls = [];
    let pid = 100;
    function spawn(cmd, args, options) {
        if (spawn.throwNext) { const e = spawn.throwNext; spawn.throwNext = null; throw e; }
        const child = new EventEmitter();
        child.pid = ++pid;
        child.cmd = cmd; child.args = args; child.options = options;
        child.signals = [];
        child.exited = false;
        child.exit = (code, signal) => { if (child.exited) return; child.exited = true; child.emit('exit', code === undefined ? null : code, signal || null); };
        child.kill = sig => { child.signals.push(sig); if (spawn.killExits !== false) setImmediate(() => child.exit(null, sig)); return true; };
        calls.push(child);
        return child;
    }
    spawn.calls = calls;
    spawn.live = role => calls.filter(c => c.args[0] === role && !c.exited);
    return spawn;
}

module.exports = { fakeOwnerFs, fakeRoot, fakeTimers, fakeSpawner };
