// SPDX-License-Identifier: MIT
'use strict';
// Crash-safe file helpers for Core's state dir (ADR-0005). Node 8: no recursive mkdir, no fs.rm.
//
//   mkdirPrivate(dir)                        creates dir and missing parents with mode 0700
//   writeFileAtomicSync(file, data, opts)    <file>.tmp-<pid>-<rand> (mode 0600, 'wx') -> write ->
//                                            fsync -> close -> rename over file -> fsync dir.
//                                            A crash leaves either the old or the new file, plus
//                                            at most a stale tmp file (removed by cleanTempFiles).
//   writeJsonAtomicSync(file, value, opts)   same with JSON.stringify(value) + "\n"
//   readJsonSync(file, {maxBytes})           parsed JSON; errors carry code ENOENT | ETOOBIG |
//                                            EBADJSON | ENOTFILE
//   cleanTempFiles(file)                     removes "<basename>.tmp-*" next to file
//   ensurePrivate(file)                      chmod 0600 when group/other bits are set
//   fsyncDir(dir)                            best effort (some file systems refuse)
//   moveAside(file, {keep, fs})              chmod 0600, rename to "<file>.corrupt-<ms>-<hex>" (never
//                                            replaces an earlier copy), keep only the newest `keep`
//                                            (default 2) aside copies; returns the new name or null
//   purgeAside(file, fsImpl)                 removes every "<basename>.corrupt-*" next to file
//
// opts.fs replaces the fs module (tests inject failures to simulate crashes); opts.mode (0o600).

const realFs = require('fs'), path = require('path'), crypto = require('crypto');

function mkdirPrivate(dir, fsImpl) {
    const fs = fsImpl || realFs;
    try {
        if (fs.statSync(dir).isDirectory()) return;
        throw Object.assign(new Error('not a directory: ' + path.basename(dir)), { code: 'ENOTDIR' });
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
    mkdirPrivate(path.dirname(dir), fs);
    try { fs.mkdirSync(dir, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

function fsyncDir(dir, fsImpl) {
    const fs = fsImpl || realFs;
    let fd = null;
    try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); } catch (e) { /* EISDIR/EINVAL/EPERM on some FS */ }
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
}

function writeAll(fs, fd, buf) {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

function writeFileAtomicSync(file, data, opts) {
    opts = opts || {};
    const fs = opts.fs || realFs;
    const mode = opts.mode === undefined ? 0o600 : opts.mode;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'wx', mode);
        writeAll(fs, fd, buf);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        fs.chmodSync(tmp, mode);     // umask may have removed bits; never adds any beyond mode
        fs.renameSync(tmp, file);
    } catch (e) {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e2) { /* ignore */ } }
        try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
        throw e;
    }
    fsyncDir(path.dirname(file), fs);
}

function writeJsonAtomicSync(file, value, opts) {
    writeFileAtomicSync(file, JSON.stringify(value) + '\n', opts);
}

function readJsonSync(file, opts) {
    opts = opts || {};
    const fs = opts.fs || realFs;
    const max = opts.maxBytes > 0 ? opts.maxBytes : 16 * 1024 * 1024;
    const st = fs.statSync(file);            // ENOENT propagates
    if (!st.isFile()) throw Object.assign(new Error(path.basename(file) + ' is not a file'), { code: 'ENOTFILE' });
    if (st.size > max) throw Object.assign(new Error(path.basename(file) + ' is larger than ' + max + ' bytes'), { code: 'ETOOBIG' });
    const text = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(text); } catch (e) {
        throw Object.assign(new Error(path.basename(file) + ' is not valid JSON'), { code: 'EBADJSON' });
    }
}

function cleanTempFiles(file, fsImpl) {
    const fs = fsImpl || realFs;
    const dir = path.dirname(file), prefix = path.basename(file) + '.tmp-';
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return 0; }
    let n = 0;
    names.forEach(name => {
        if (name.indexOf(prefix) !== 0) return;
        try { fs.unlinkSync(path.join(dir, name)); n++; } catch (e) { /* ignore */ }
    });
    return n;
}

function ensurePrivate(file, fsImpl) {
    const fs = fsImpl || realFs;
    try {
        const st = fs.statSync(file);
        if (st.mode & 0o077) fs.chmodSync(file, st.mode & 0o700);
    } catch (e) { /* missing file: nothing to do */ }
}

function asideNames(file, fs) {
    const dir = path.dirname(file), prefix = path.basename(file) + '.corrupt-';
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    return names.filter(n => n.indexOf(prefix) === 0).map(n => path.join(dir, n));
}

// Quarantine of an unreadable file (it may hold secrets): private mode first, a name that cannot
// collide (the wall clock steps backwards in cars), and a bounded number of copies.
function moveAside(file, opts) {
    opts = opts || {};
    const fs = opts.fs || realFs;
    const keep = opts.keep > 0 ? Math.floor(opts.keep) : 2;
    const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
    try { fs.chmodSync(file, 0o600); } catch (e) { /* missing or foreign file: the rename decides */ }
    let target = null;
    for (let i = 0; i < 8 && target === null; i++) {
        const cand = file + '.corrupt-' + clock() + '-' + crypto.randomBytes(4).toString('hex');
        let exists = true;
        try { fs.statSync(cand); } catch (e) { exists = e.code !== 'ENOENT'; }
        if (!exists) target = cand;
    }
    if (target === null) return null;
    try { fs.renameSync(file, target); } catch (e) { return null; }
    const others = asideNames(file, fs).filter(n => n !== target).map(n => {
        let t = 0;
        try { const st = fs.statSync(n); t = st.ctime.getTime(); } catch (e) { /* gone */ }
        return { n: n, t: t };
    }).sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1));
    others.slice(Math.max(0, keep - 1)).forEach(o => { try { fs.unlinkSync(o.n); } catch (e) { /* ignore */ } });
    return target;
}

function purgeAside(file, fsImpl) {
    const fs = fsImpl || realFs;
    let n = 0;
    asideNames(file, fs).forEach(f => { try { fs.unlinkSync(f); n++; } catch (e) { /* ignore */ } });
    return n;
}

module.exports = {
    moveAside: moveAside, purgeAside: purgeAside,
    mkdirPrivate: mkdirPrivate, fsyncDir: fsyncDir, writeFileAtomicSync: writeFileAtomicSync,
    writeJsonAtomicSync: writeJsonAtomicSync, readJsonSync: readJsonSync, cleanTempFiles: cleanTempFiles,
    ensurePrivate: ensurePrivate, writeAll: writeAll
};
