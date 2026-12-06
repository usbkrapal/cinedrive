// SPDX-License-Identifier: MIT
'use strict';
// Store "activate" hook (root), component.json `activate`. Adapted from mgu-lampa runtime/activate.js
// (MIT, ours; derived from pllanaio/mgu-browser, MIT): one unit, names from identity.json.
//
// recmgr whitelists tool services only from the next boot (VERIFIED, MGU_COMPATIBILITY §6), so the
// first install asks for one head-unit restart. After an update the Store may leave an already
// failed ordinary service stopped; recover it only when recmgr already knew the unit at this boot.
// Never edits a firmware boot list; runs only fixed `systemctl` commands on our own unit.
const fs = require('fs'), path = require('path'), cp = require('child_process');
const identity = require('./identity');

const FILES = { list: '/etc/recmgr-restartlist.conf', atBoot: '/var/opt/mgu-deploy/recmgr-at-boot.json',
    boot: '/proc/sys/kernel/random/boot_id', stat: '/proc/stat' };

function units() { return [identity().unit]; }

/** Reads a root-owned, not group/other-writable file below root-owned directories. */
function rootFile(file, max, io) {
    io = io || fs;
    const parent = io.realpathSync(path.dirname(file));
    let cursor = '/';
    for (const part of parent.split('/').filter(Boolean)) {
        cursor = path.join(cursor, part);
        const st = io.lstatSync(cursor);
        if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== 0 || (st.mode & 0o022)) throw new Error('Untrusted input directory');
    }
    const fd = io.openSync(path.join(parent, path.basename(file)), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const st = io.fstatSync(fd);
        if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o022) || st.size > max) throw new Error('Untrusted input file');
        const text = io.readFileSync(fd, 'utf8');
        if (Buffer.byteLength(text) > max) throw new Error('Oversized input');
        return { text: text, mtimeMs: st.mtime.getTime() };
    } finally { io.closeSync(fd); }
}

/** True when every unit is in both [Whitelist] and [WhitelistExitSuccess]. */
function listsAll(text, names) {
    names = names || units();
    const sections = {};
    let section = '';
    String(text).split('\n').forEach(line => {
        const value = line.split('#')[0].trim(), match = /^\[(.*)\]$/.exec(value);
        if (match) { section = match[1]; if (!sections[section]) sections[section] = []; }
        else if (section && value) sections[section].push(value);
    });
    return names.every(unit => ['Whitelist', 'WhitelistExitSuccess'].every(name => (sections[name] || []).indexOf(unit.replace(/\.service$/, '')) >= 0));
}

function loadedThisBoot(io) {
    io = io || fs;
    try {
        const current = rootFile(FILES.list, 262144, io);
        if (!listsAll(current.text)) return false;
        const boot = rootFile(FILES.boot, 128, io).text.trim();
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(boot)) return false;
        let saved = null;
        try {
            saved = JSON.parse(rootFile(FILES.atBoot, 524288, io).text);
            if (!saved || typeof saved !== 'object' || Array.isArray(saved) || typeof saved.boot !== 'string' || typeof saved.text !== 'string') return false;
        } catch (e) { if (e.code !== 'ENOENT') return false; }
        // The Store's current-boot copy wins even if the clock moved.
        if (saved && saved.boot === boot) return listsAll(saved.text);
        const match = /^btime (\d+)$/m.exec(rootFile(FILES.stat, 1048576, io).text);
        return !!match && Number(match[1]) > 0 && Math.floor(current.mtimeMs / 1000) < Number(match[1]);
    } catch (e) { return false; }
}

function recover(options) {
    options = options || {};
    const io = options.fs || fs;
    const execute = options.execute || (args => cp.spawnSync('systemctl', args, { encoding: 'utf8', timeout: 15000, maxBuffer: 65536 }));
    if (!loadedThisBoot(io)) return { status: 'CINEDRIVE service waits for the head-unit restart required by recmgr', reboot: 'The service whitelist is loaded at the next head-unit start' };
    const started = [];
    for (const unit of units()) {
        const state = execute(['show', '-p', 'ActiveState', unit]);
        if (state.error || state.status !== 0) throw new Error('Cannot inspect ' + unit);
        const match = /^ActiveState=([a-z-]+)$/m.exec(state.stdout || '');
        if (!match) throw new Error('Unknown service state for ' + unit);
        if (['active', 'reloading'].indexOf(match[1]) >= 0) continue;
        if (['failed', 'inactive', 'activating'].indexOf(match[1]) < 0) throw new Error('Service is not ready for recovery: ' + unit);
        if (!loadedThisBoot(io)) throw new Error('recmgr boot proof changed during activation');
        const commands = match[1] === 'failed' ? [['reset-failed', unit], ['start', unit]] : [['start', unit]];
        for (const args of commands) {
            const result = execute(args);
            if (result.error || result.status !== 0) throw new Error('Service recovery failed: ' + args[0] + ' ' + unit);
        }
        started.push(unit);
    }
    return { status: started.length ? 'Recovered stopped service: ' + started.join(', ') : 'Service is already running' };
}

module.exports = { rootFile, listsAll, loadedThisBoot, recover, units, FILES };
if (require.main === module) {
    if (process.getuid() !== 0) throw new Error('Root activation required');
    try { console.log(JSON.stringify(recover())); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
