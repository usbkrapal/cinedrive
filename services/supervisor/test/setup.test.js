// SPDX-License-Identifier: MIT
'use strict';
// services/supervisor/setup.js with a fake "/" and a FAKE owner table (no root needed).
// The same code as real root: native/launcher/test/run_docker.sh.
const fs = require('fs'), assert = require('assert');
const { describe, it, afterEach } = require('../../../test/run');
const setup = require('../setup');
const identity = require('../identity');
const { fakeRoot } = require('./fake_root');

const APP = 12345;
let roots = [];
function root(opts) { const r = fakeRoot(opts); roots.push(r); return r; }

describe('supervisor setup: parsing', () => {
    it('reads the app uid from uids.txt', () => {
        assert.strictEqual(setup.appUid('12290=fixture_other\n12345=cinedrive\n', 'cinedrive'), 12345);
        assert.strictEqual(setup.appUid('12345=cinedrive2\n12346=xcinedrive\n', 'cinedrive'), null);
        assert.strictEqual(setup.appUid('', 'cinedrive'), null);
        assert.strictEqual(setup.appUid('  12345=cinedrive  \r\n', 'cinedrive'), 12345);
    });
    it('refuses duplicate or out-of-range app uids', () => {
        assert.throws(() => setup.appUid('12345=cinedrive\n12346=cinedrive\n', 'cinedrive'));
        assert.throws(() => setup.appUid('100=cinedrive\n', 'cinedrive'));
        assert.throws(() => setup.appUid('99999=cinedrive\n', 'cinedrive'));
    });
    it('finds passwd and mgu-uplink conflicts, ignoring our own entries', () => {
        assert.strictEqual(setup.passwdConflict('a:x:3941:3941::/:/bin/sh\n', 3941, 'cinedrive-d'), 'a');
        assert.strictEqual(setup.passwdConflict('cinedrive-d:x:3941:3941::/:/bin/sh\n', 3941, 'cinedrive-d'), null);
        assert.deepStrictEqual(setup.uplinkUids('# c 3941\n3917, 3918\n  4000 # x 5\n'), [3917, 3918, 4000]);
        assert.strictEqual(setup.uplinkConflict({ 'mgu-lampa': '3917\n', 'other': '3942\n', 'cinedrive-d': '3941 3942\n' }, 3942, 'cinedrive-d'), 'other');
        assert.strictEqual(setup.uplinkConflict({ 'cinedrive-d': '3941\n' }, 3941, 'cinedrive-d'), null);
        assert.strictEqual(setup.groupGid('audio:x:29:\nvideo:x:44:fixture\n', 'video'), 44);
        assert.strictEqual(setup.groupGid('video:x:abc:\n', 'video'), null);
        assert.strictEqual(setup.groupGid('video:x:44\n', 'video'), null, 'four fields, as the launcher reads it');
        assert.strictEqual(setup.groupGid('video:x:044:\n', 'video'), null, 'no leading zeros, as the launcher reads it');
        assert.strictEqual(setup.groupGid('video:x:0:\n', 'video'), null);
        assert.strictEqual(setup.groupGid('video:x:65536:\n', 'video'), null);
        assert.strictEqual(setup.groupGid('video:x:44:\nvideo:x:45:\n', 'video'), null, 'duplicated line');
    });
    it('the one group rule for the player audio group (same as the launcher)', () => {
        const id = identity.load(), rule = (text, app) => setup.audioGroupRule(text, id, app === undefined ? APP : app);
        assert.strictEqual(id.audio.group, 'mgu_alsa');
        assert.deepStrictEqual(id.audio.forbiddenGroups, ['ent_alsa']);
        assert.deepStrictEqual(rule('video:x:44:\nmgu_alsa:x:2023:\nent_alsa:x:2024:\n'), { gid: 2023, reason: null });
        assert.deepStrictEqual(rule('mgu_alsa:x:2023:fixture\n'), { gid: 2023, reason: null }, 'no ent_alsa line is fine');
        assert.deepStrictEqual(rule('mgu_alsa:x:2023:\nent_alsa:x:2023:\n'), { gid: null, reason: 'forbidden_gid' });
        assert.deepStrictEqual(rule('mgu_alsa:x:2023:\nmgu_alsa:x:2025:\n'), { gid: null, reason: 'duplicate' });
        assert.deepStrictEqual(rule('mgu_alsa:x:2023:\nmgu_alsa:x:2023:\n'), { gid: null, reason: 'duplicate' });
        assert.deepStrictEqual(rule('mgu_alsa:x:2023:\nent_alsa:x:2024:\nent_alsa:x:2025:\n'), { gid: null, reason: 'forbidden_duplicate' });
        assert.deepStrictEqual(rule('video:x:44:\n'), { gid: null, reason: 'missing' });
        assert.deepStrictEqual(rule('mgu_alsa:x:0:\n'), { gid: null, reason: 'missing' });
        assert.deepStrictEqual(rule('xmgu_alsa:x:2023:\nmgu_alsax:x:2024:\n'), { gid: null, reason: 'missing' }, 'exact name only');
        assert.deepStrictEqual(rule('mgu_alsa\nmgu_alsa:x:2023:\n'), { gid: 2023, reason: null }, 'a bare name without ":" is not a line for the group (launcher)');
        assert.deepStrictEqual(rule('mgu_alsa:x:2023:\nent_alsa\n'), { gid: 2023, reason: null }, 'nor for the forbidden group');
        assert.deepStrictEqual(rule('mgu_alsa:broken\nmgu_alsa:x:2023:\n'), { gid: null, reason: 'duplicate' }, 'a malformed second "mgu_alsa:" line still counts, as in the launcher');
        [id.coreUid, id.playerUid, APP].forEach(g => assert.deepStrictEqual(rule('mgu_alsa:x:' + g + ':\n'), { gid: null, reason: 'uid_clash' }, String(g)));
        assert.deepStrictEqual(rule('mgu_alsa:x:12345:\n', null), { gid: 12345, reason: null }, 'app uid not known: not compared');
    });
    it('identity.json is valid and refuses unsafe values', () => {
        const id = identity.load();
        assert.strictEqual(id.root, '/var/opt/' + id.toolId);
        const bad = [{ root: '/var/opt/other' }, { coreUid: 0 }, { playerUid: id.coreUid }, { coreSock: '/run/cinedrive/core.sock' },
            { mgvfFile: '/tmp/x' }, { stateDir: '/var/lib/x' }, { coreMain: '../x.js' }, { runDir: '/run/../etc' }, { statusFile: '/run/other/status.json' },
            { audio: undefined }, { audio: { group: 'mgu_alsa' } }, { audio: { group: 'Bad Group', forbiddenGroups: ['ent_alsa'] } },
            { audio: { group: 'mgu_alsa', forbiddenGroups: [] } }, { audio: { group: 'mgu_alsa', forbiddenGroups: ['ent_alsa', 'other'] } },
            { audio: { group: 'mgu_alsa', forbiddenGroups: ['mgu_alsa'] } }, { audio: { group: 'mgu_alsa', forbiddenGroups: ['ent_alsa'], plugin: '/x' } },
            { audio: { group: 'mgu_alsa', forbiddenGroups: ['ent:alsa'] } }];
        bad.forEach(b => assert.throws(() => identity.validate(Object.assign({}, id, b)), JSON.stringify(b)));
    });
});

describe('supervisor setup: prepare', () => {
    afterEach(() => { roots.forEach(r => r.cleanup()); roots = []; });

    it('waits for the app: state dirs and run dir only', () => {
        const r = root();
        const res = setup.prepare(r.ctx);
        assert.deepStrictEqual(res, { ready: false, appUid: null });
        assert.strictEqual(r.owner(r.id.stateDir), '3941:3941 700');
        assert.strictEqual(r.owner(r.id.cacheDir), '3941:3941 700');
        assert.strictEqual(r.owner(r.id.runDir), process.getuid() + ':' + process.getuid() + ' 755');
        assert.ok(!fs.existsSync(r.map(r.id.coreDir)));
        assert.ok(!fs.existsSync(r.map(r.id.mgvfFile)));
    });
    it('prepares socket dirs (setgid), symlinks, media dir and the MGVF file for the app uid', () => {
        const r = root({ app: APP });
        const res = setup.prepare(r.ctx);
        assert.strictEqual(res.ready, true);
        assert.strictEqual(res.appUid, APP);
        assert.strictEqual(res.mgvf, 'created');
        assert.strictEqual(res.mediaTmpfs, false, 'FIXTURE mount refused -> plain dir');
        assert.strictEqual(r.owner(r.id.coreDir), '3941:12345 2750');
        assert.strictEqual(r.owner(r.id.imgDir), '3941:12345 2750');
        assert.strictEqual(r.owner(r.id.playerDir), '3942:12345 2750');
        assert.strictEqual(r.owner(r.id.playerCtlDir), '3942:3941 2750');
        assert.strictEqual(r.owner(r.id.mediaDir), '3942:3942 711');
        assert.strictEqual(r.owner(r.id.mgvfFile), '12345:3942 660');
        assert.strictEqual(fs.readlinkSync(r.map(r.id.coreSockLink)), 'core/core.sock');
        assert.strictEqual(fs.readlinkSync(r.map(r.id.playerSockLink)), 'player/player.sock');
        assert.strictEqual(fs.readlinkSync(r.map(r.id.playerCtlSockLink)), 'player-ctl/player-ctl.sock');
        assert.deepStrictEqual(r.mounts, [{ dir: r.map(r.id.mediaDir), options: 'size=64m,mode=0711,uid=3942,gid=3942,nodev,nosuid,noexec' }]);
    });
    it('audio group: recorded for status.json, a missing group or plugin is no error', () => {
        let r = root({ app: APP });
        assert.deepStrictEqual(setup.prepare(r.ctx).audio, { group: 'mgu_alsa', gid: null, smartxPlugin: false, reason: 'missing' }, 'no /etc/group at all');
        r = root({ app: APP, group: 'root:x:0:\nvideo:x:44:\nmgu_alsa:x:2023:\nent_alsa:x:2024:\n' });
        assert.deepStrictEqual(setup.prepare(r.ctx).audio, { group: 'mgu_alsa', gid: 2023, smartxPlugin: false });
        const plugin = r.map(setup.SMARTX_PLUGINS[1]);
        require('../../../test/lib/tmp').mkdirp(require('path').dirname(plugin));
        fs.writeFileSync(plugin, 'FIXTURE plugin', { mode: 0o644 });
        assert.deepStrictEqual(setup.audioIdentity(r.ctx, APP), { group: 'mgu_alsa', gid: 2023, smartxPlugin: true });
        r.fs.fake.set(plugin, { perm: 0o666 });
        assert.strictEqual(setup.audioIdentity(r.ctx, APP).smartxPlugin, false, 'a writable plugin file does not count');
        r.fs.fake.set(plugin, { perm: 0o644, uid: 1000 });
        assert.strictEqual(setup.audioIdentity(r.ctx, APP).smartxPlugin, false, 'nor one not owned by root');
        r.fs.fake.set(r.map('/etc/group'), { perm: 0o666 });
        assert.deepStrictEqual(setup.audioIdentity(r.ctx, APP), { group: 'mgu_alsa', gid: null, smartxPlugin: false, reason: 'unreadable' }, 'unsafe /etc/group');
        r = root({ app: APP, group: 'mgu_alsa:x:2023:\nent_alsa:x:2023:\n' });
        assert.deepStrictEqual(setup.prepare(r.ctx).audio, { group: 'mgu_alsa', gid: null, smartxPlugin: false, reason: 'forbidden_gid' });
        // The launcher's trust check exactly (root_safe): a hard-linked /etc/group is still read.
        r = root({ app: APP, group: 'mgu_alsa:x:2023:\n' });
        fs.linkSync(r.map('/etc/group'), r.map('/etc/group.fixture-link'));
        assert.deepStrictEqual(setup.audioIdentity(r.ctx, APP), { group: 'mgu_alsa', gid: 2023, smartxPlugin: false }, 'nlink 2 is accepted, as by the launcher');
        r.fs.fake.set(r.map('/etc/group'), { uid: 1000 });
        assert.strictEqual(setup.audioIdentity(r.ctx, APP).reason, 'unreadable', 'not owned by root');
        r.fs.fake.set(r.map('/etc/group'), { uid: process.getuid(), perm: 0o664 });
        assert.strictEqual(setup.audioIdentity(r.ctx, APP).reason, 'unreadable', 'group-writable');
    });
    it('is idempotent and keeps a correct MGVF file', () => {
        const r = root({ app: APP });
        setup.prepare(r.ctx);
        fs.writeFileSync(r.map(r.id.mgvfFile), 'FIXTURE frame bytes');
        const res = setup.prepare(r.ctx);
        assert.strictEqual(res.mgvf, 'kept');
        assert.strictEqual(fs.readFileSync(r.map(r.id.mgvfFile), 'utf8'), 'FIXTURE frame bytes');
    });
    it('MGVF: retries when another process recreates the name between unlink and create', () => {
        const r = root({ app: APP });
        const p = r.map(r.id.mgvfFile), open = r.fs.openSync;
        let races = 2;
        const io = Object.create(r.fs);
        io.openSync = (f, flags, mode) => {
            if (f === p && (flags & fs.constants.O_EXCL) && races > 0) { races--; fs.writeFileSync(p, 'FIXTURE planted by a racer'); }
            return open.call(r.fs, f, flags, mode);
        };
        const ctx = Object.assign({}, r.ctx, { fs: io });
        assert.strictEqual(setup.ensureMgvf(ctx, APP), 'created');
        assert.strictEqual(r.owner(r.id.mgvfFile), '12345:3942 660');
        races = 100;
        assert.throws(() => setup.ensureMgvf(Object.assign({}, ctx, { fs: Object.assign(Object.create(io), { openSync: (f, flags, mode) => {
            if (f === p && !(flags & fs.constants.O_EXCL)) { const e = new Error('FIXTURE'); e.code = 'ENOENT'; throw e; }
            return io.openSync(f, flags, mode);
        } }) }), APP), /Frame file name taken by another process \(5 attempts\)/);
    });
    it('replaces a planted MGVF file (other owner, symlink, extra bits, hard link)', () => {
        const r = root({ app: APP });
        const p = r.map(r.id.mgvfFile);
        fs.writeFileSync(p, 'planted');
        r.fs.fake.set(p, { uid: 1000, gid: 1000, perm: 0o666 });
        assert.strictEqual(setup.ensureMgvf(r.ctx, APP), 'created');
        assert.strictEqual(r.owner(r.id.mgvfFile), '12345:3942 660');
        assert.strictEqual(fs.readFileSync(p, 'utf8'), '');
        fs.unlinkSync(p);
        fs.writeFileSync(r.map('/etc/fixture_target'), 'x');
        fs.symlinkSync(r.map('/etc/fixture_target'), p);
        assert.strictEqual(setup.ensureMgvf(r.ctx, APP), 'created');
        assert.ok(!fs.lstatSync(p).isSymbolicLink());
        assert.strictEqual(fs.readFileSync(r.map('/etc/fixture_target'), 'utf8'), 'x', 'symlink target untouched');
        r.fs.fake.set(p, { perm: 0o4660 });
        assert.strictEqual(setup.ensureMgvf(r.ctx, APP), 'created');
        fs.linkSync(p, r.map('/dev/shm/fixture_link'));
        assert.strictEqual(setup.ensureMgvf(r.ctx, APP), 'created');
        assert.strictEqual(fs.lstatSync(p).nlink, 1);
        assert.strictEqual(setup.ensureMgvf(r.ctx, 12346), 'created', 'a new app uid gets a new file');
        assert.strictEqual(r.owner(r.id.mgvfFile), '12346:3942 660');
    });
    it('fixes the owner of socket dirs after the app uid changes', () => {
        const r = root({ app: APP });
        setup.prepare(r.ctx);
        r.writeUids('12346=cinedrive\n');
        assert.strictEqual(setup.prepare(r.ctx).appUid, 12346);
        assert.strictEqual(r.owner(r.id.coreDir), '3941:12346 2750');
        assert.strictEqual(r.owner(r.id.playerDir), '3942:12346 2750');
    });
    it('mounted media tmpfs is reported', () => {
        const r = root({ app: APP, mountOk: true });
        assert.strictEqual(setup.prepare(r.ctx).mediaTmpfs, true);
    });
    it('uid conflict with a system account or another tool (code uid_conflict)', () => {
        let r = root({ app: APP, passwd: 'root:x:0:0::/:/bin/sh\nsomeone:x:3942:3942::/:/bin/sh\n' });
        assert.throws(() => setup.prepare(r.ctx), e => e.code === 'uid_conflict' && /someone/.test(e.message));
        r = root({ app: APP });
        fs.writeFileSync(r.map(r.id.uplinkUidsDir + '/fixture-tool'), '# FIXTURE\n3941\n', { mode: 0o644 });
        assert.throws(() => setup.prepare(r.ctx), e => e.code === 'uid_conflict' && /fixture-tool/.test(e.message));
        fs.writeFileSync(r.map(r.id.uplinkUidsDir + '/fixture-tool'), '3941\n', { mode: 0o644 });
        fs.renameSync(r.map(r.id.uplinkUidsDir + '/fixture-tool'), r.map(r.id.uplinkUidsDir + '/cinedrive-d'));
        assert.strictEqual(setup.prepare(r.ctx).ready, true, 'our own drop-in is no conflict');
    });
    it('refuses an untrusted uids.txt or a writable /var/opt', () => {
        let r = root();
        r.writeUids(APP + '=cinedrive\n', { uid: 1000 });
        assert.throws(() => setup.prepare(r.ctx), /Unsafe input/);
        r.writeUids(APP + '=cinedrive\n', { gid: 4000, perm: 0o664 });
        assert.throws(() => setup.prepare(r.ctx), /Unsafe input/);
        r.writeUids(APP + '=cinedrive\n', { uid: 12201, gid: 12201, perm: 0o664 });
        assert.strictEqual(setup.prepare(r.ctx).appUid, APP, 'MainApp-owned, group 12201 writable is fine');
        r = root({ app: APP });
        r.fs.fake.set(r.map('/var/opt'), { perm: 0o777 });
        assert.throws(() => setup.prepare(r.ctx), /Untrusted directory/);
    });
    it('clearSocket removes only sockets', () => {
        const r = root({ app: APP });
        setup.prepare(r.ctx);
        assert.strictEqual(setup.clearSocket(r.ctx, r.id.coreSock), false);
        fs.writeFileSync(r.map(r.id.coreSock), 'not a socket');
        assert.throws(() => setup.clearSocket(r.ctx, r.id.coreSock), /Not a socket/);
    });
    it('writes the status file atomically with the given mode', () => {
        const r = root();
        setup.prepare(r.ctx);
        setup.writeRootFile(r.ctx, r.id.statusFile, '{"a":1}\n', 0o644);
        assert.strictEqual(fs.readFileSync(r.map(r.id.statusFile), 'utf8'), '{"a":1}\n');
        assert.ok(!fs.existsSync(r.map(r.id.statusFile) + '.tmp'));
    });
});
