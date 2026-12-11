// SPDX-License-Identifier: MIT
'use strict';
// Store hooks: check.js (post-install check) and activate.js (recmgr-gated recovery).
const fs = require('fs'), net = require('net'), path = require('path'), assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const check = require('../check');
const activate = require('../activate');
const { fakeRoot } = require('./fake_root');

describe('check.js inspect', () => {
    let r, server;
    const NOW = Date.parse('2026-12-06T10:00:00Z');
    function status(s) {
        fs.writeFileSync(r.map(r.id.statusFile), JSON.stringify(Object.assign({ schema: 1, tool: 'cinedrive-d', version: '0.1.0', state: 'running',
            at: new Date(NOW - 1000).toISOString(), pid: 4242, appUid: 12345, children: { core: { state: 'running' }, player: { state: 'backoff' } } }, s)));
    }
    const inspect = extra => check.inspect(Object.assign({ id: r.id, map: r.map, fs: r.fs, version: '0.1.0', now: () => NOW, alive: () => true }, extra || {}));
    before(done => {
        r = fakeRoot({ app: 12345 });
        require('../setup').prepare(r.ctx);
        server = net.createServer().listen(r.map(r.id.coreSock), () => done());
    });
    after(() => { server.close(); r.cleanup(); });

    it('ready: running, Core up, socket C:A 0660 (the player may still be in backoff)', () => {
        status();
        r.fs.fake.set(r.map(r.id.coreSock), { uid: 3941, gid: 12345, perm: 0o660 });
        assert.strictEqual(inspect(), '');
    });
    it('audioNote: shows the audio group, never a failure', () => {
        const note = () => check.audioNote({ id: r.id, map: r.map, fs: r.fs });
        status({ audio: { group: 'mgu_alsa', gid: 2023, smartxPlugin: true } });
        assert.strictEqual(note(), 'cinedrive-d: film sound group mgu_alsa gid 2023');
        assert.strictEqual(inspect(), '', 'ready regardless');
        status({ audio: { group: 'mgu_alsa', gid: null, smartxPlugin: false, reason: 'forbidden_gid' } });
        assert.strictEqual(note(), 'cinedrive-d: warning: no usable mgu_alsa group (forbidden_gid): films will play without sound; SmartX ALSA plugin not found');
        assert.strictEqual(inspect(), '', 'a missing audio group does not fail the check');
        status();
        assert.strictEqual(note(), '');
    });
    it('reasons', () => {
        status({ version: '0.0.9' }); assert.strictEqual(inspect(), 'version-mismatch');
        status({ at: new Date(NOW - 120000).toISOString() }); assert.strictEqual(inspect(), 'status-stale');
        status(); assert.strictEqual(inspect({ alive: () => false }), 'supervisor-not-running');
        status({ state: 'waiting_for_app' }); assert.strictEqual(inspect(), 'waiting-for-app');
        status({ state: 'uid_conflict' }); assert.strictEqual(inspect(), 'supervisor-uid_conflict');
        status({ children: { core: { state: 'backoff' } } }); assert.strictEqual(inspect(), 'core-not-running');
        status({ appUid: 12346 }); assert.strictEqual(inspect(), 'core-socket-identity-mismatch');
        fs.unlinkSync(r.map(r.id.statusFile)); assert.strictEqual(inspect(), 'status-unavailable');
    });
    it('waitReady: passes while the app is not installed, times out otherwise', async () => {
        status({ state: 'waiting_for_app' });
        assert.deepStrictEqual(await check.waitReady({ id: r.id, map: r.map, fs: r.fs, version: '0.1.0', now: () => NOW, alive: () => true }), { ready: false, waitingForApp: true });
        status({ children: { core: { state: 'starting' } } });
        let clock = 0;
        let error = null;
        try {
            await check.waitReady({ id: r.id, map: r.map, fs: r.fs, version: '0.1.0', now: () => NOW, alive: () => true,
                timeout: 1000, clock: () => clock, sleep: ms => { clock += ms; return Promise.resolve(); } });
        } catch (e) { error = e; }
        assert.ok(error && /core-not-running/.test(error.message), String(error));   // (no assert.rejects on Node 8)
    });
    it('waitReady: passes at once when uids.txt has no CINEDRIVE app, even with no supervisor (first install)', async () => {
        const empty = fakeRoot({ app: null });
        try {
            assert.strictEqual(check.appRegistered({ ctx: empty.ctx }), false);
            assert.strictEqual(check.appRegistered({ ctx: r.ctx }), true);
            assert.deepStrictEqual(await check.waitReady({ ctx: empty.ctx, id: empty.id, map: empty.map, fs: empty.fs, version: '0.1.0',
                serviceLoaded: () => { throw new Error('not consulted'); }, timeout: 0 }), { ready: false, waitingForApp: true });
        } finally { empty.cleanup(); }
        assert.strictEqual(check.appRegistered({ ctx: { id: r.id, fs: { lstatSync() { throw new Error('FIXTURE unreadable'); } }, map: r.map } }), null,
            'unreadable uids.txt: the status decides');
    });
    it('waitReady: no status file and the unit not loaded by recmgr at this boot passes with a note; loaded, it waits', async () => {
        const base = { ctx: r.ctx, id: r.id, map: r.map, fs: r.fs, version: '0.1.0', now: () => NOW, alive: () => true };
        try { fs.unlinkSync(r.map(r.id.statusFile)); } catch (e) { /* already gone */ }
        assert.deepStrictEqual(await check.waitReady(Object.assign({ serviceLoaded: () => false }, base)), { ready: false, waitingForReboot: true });
        let clock = 0, error = null;
        try {
            await check.waitReady(Object.assign({ serviceLoaded: () => true, timeout: 1000, clock: () => clock,
                sleep: ms => { clock += ms; return Promise.resolve(); } }, base));
        } catch (e) { error = e; }
        assert.ok(error && /status-unavailable/.test(error.message), String(error));
        status({ children: { core: { state: 'starting' } } });
        clock = 0; error = null;
        try {
            await check.waitReady(Object.assign({ serviceLoaded: () => false, timeout: 1000, clock: () => clock,
                sleep: ms => { clock += ms; return Promise.resolve(); } }, base));
        } catch (e) { error = e; }
        assert.ok(error && /core-not-running/.test(error.message), 'a running supervisor is always waited for: ' + error);
    });
});

describe('activate.js', () => {
    it('listsAll needs the unit in both recmgr sections', () => {
        const both = '[Whitelist]\ncinedrive-d\n[WhitelistExitSuccess]\ncinedrive-d # ours\n';
        assert.strictEqual(activate.listsAll(both), true);
        assert.strictEqual(activate.listsAll('[Whitelist]\ncinedrive-d\n'), false);
        assert.strictEqual(activate.listsAll('[Whitelist]\n# cinedrive-d\n[WhitelistExitSuccess]\ncinedrive-d\n'), false);
        assert.deepStrictEqual(activate.units(), ['cinedrive-d.service']);
    });
    it('asks for the head-unit restart when the boot proof is missing, and runs no command', () => {
        const calls = [];
        const res = activate.recover({ fs: { realpathSync: () => { throw new Error('FIXTURE no recmgr'); } }, execute: a => { calls.push(a); return { status: 0 }; } });
        assert.ok(res.reboot);
        assert.deepStrictEqual(calls, []);
    });
    it('rootFile refuses files that are not root-owned', () => {
        const file = path.join(__dirname, 'hooks.test.js');
        if (process.getuid() === 0) return;
        assert.throws(() => activate.rootFile(file, 1 << 20), /Untrusted/);
    });
});
