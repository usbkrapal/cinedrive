// SPDX-License-Identifier: MIT
'use strict';
// services/supervisor/supervisor.js with a fake "/", fake uids, fake children and manual timers.
// Real children, real root: native/launcher/test/run_docker.sh.
const fs = require('fs'), assert = require('assert');
const { describe, it, afterEach } = require('../../../test/run');
const { createSupervisor, readVersion } = require('../supervisor');
const { fakeRoot, fakeTimers, fakeSpawner } = require('./fake_root');

const APP = 12345;
const quiet = { info() {}, warn() {}, error() {} };
let roots = [];
function tick() { return new Promise(r => setImmediate(r)); }

function make(opts) {
    opts = opts || {};
    const r = fakeRoot({ app: opts.app === undefined ? APP : opts.app, group: opts.group });
    roots.push(r);
    const timers = fakeTimers(), spawn = fakeSpawner(), statuses = [];
    const sup = createSupervisor(Object.assign({
        ctx: r.ctx, version: '0.1.0', launcher: '/fixture/bin/cinedrive-launch', spawn: spawn, timers: timers, now: timers.now,
        writeStatus: s => statuses.push(JSON.parse(JSON.stringify(s))), log: quiet
    }, opts.sup || {}));
    return { r: r, timers: timers, spawn: spawn, statuses: statuses, sup: sup, last: () => statuses[statuses.length - 1] };
}

describe('supervisor: lifecycle', () => {
    afterEach(() => { roots.forEach(x => x.cleanup()); roots = []; });

    it('waits for the app without starting children, then starts core and player', () => {
        const t = make({ app: null });
        t.sup.start();
        assert.strictEqual(t.last().state, 'waiting_for_app');
        assert.strictEqual(t.spawn.calls.length, 0);
        t.timers.advance(5000);
        assert.strictEqual(t.spawn.calls.length, 0);
        t.r.writeUids(APP + '=cinedrive\n');
        t.timers.advance(5000);
        assert.strictEqual(t.last().state, 'running');
        assert.deepStrictEqual(t.spawn.calls.map(c => [c.cmd].concat(c.args)), [
            ['/fixture/bin/cinedrive-launch', 'core', '--app-uid', '12345', '--version', '0.1.0'],
            ['/fixture/bin/cinedrive-launch', 'player', '--app-uid', '12345']]);
        assert.deepStrictEqual(t.spawn.calls[0].options.env, { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' }, 'nothing inherited');
        assert.strictEqual(t.r.owner(t.r.id.mgvfFile), '12345:3942 660');
    });

    it('restarts a crashing child with exponential backoff, capped, and never stops', () => {
        const t = make();
        t.sup.start();
        const delays = [];
        for (let i = 0; i < 9; i++) {
            const core = t.spawn.live('core')[0];
            core.exit(1);
            const s = t.last();
            assert.strictEqual(s.state, 'running');
            assert.strictEqual(s.children.core.state, 'backoff');
            delays.push(s.children.core.nextStartInMs);
            t.timers.advance(s.children.core.nextStartInMs);
            assert.strictEqual(t.spawn.live('core').length, 1, 'restarted');
        }
        assert.deepStrictEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
        assert.strictEqual(t.last().children.core.restarts, 9);
        assert.deepStrictEqual(t.last().children.core.lastExit, { code: 1, signal: null, afterMs: 0 });
        assert.strictEqual(t.spawn.live('player').length, 1, 'player untouched');
    });

    it('resets the backoff after a stable run', () => {
        const t = make();
        t.sup.start();
        t.spawn.live('player')[0].exit(null, 'SIGSEGV');
        t.timers.advance(1000);
        t.spawn.live('player')[0].exit(2);
        assert.strictEqual(t.last().children.player.nextStartInMs, 2000);
        t.timers.advance(2000);
        t.timers.advance(61000);
        t.spawn.live('player')[0].exit(2);
        assert.strictEqual(t.last().children.player.nextStartInMs, 1000);
    });

    it('a spawn error is a child failure, not a supervisor failure', () => {
        const t = make();
        t.spawn.throwNext = Object.assign(new Error('FIXTURE spawn failure'), { code: 'ENOENT' });
        t.sup.start();
        const s = t.last();
        assert.strictEqual(s.children.core.state, 'backoff');
        assert.strictEqual(s.children.core.lastExit.error, 'ENOENT');
        assert.strictEqual(s.children.player.state, 'running');
        t.timers.advance(1000);
        assert.strictEqual(t.spawn.live('core').length, 1);
        const p = t.spawn.live('player')[0];
        p.emit('error', Object.assign(new Error('x'), { code: 'EACCES' }));
        assert.strictEqual(t.last().children.player.state, 'backoff');
    });

    it('setup failures and uid conflicts are retried, never fatal', () => {
        let fail = 'setup';
        const t = make({ sup: { prepare: () => {
            if (fail === 'setup') throw new Error('FIXTURE disk full');
            if (fail === 'uid') throw Object.assign(new Error('FIXTURE uid taken'), { code: 'uid_conflict' });
            return { ready: true, appUid: APP, mediaTmpfs: true };
        } } });
        t.sup.start();
        assert.strictEqual(t.last().state, 'setup_failed');
        assert.strictEqual(t.last().error, 'FIXTURE disk full');
        fail = 'uid';
        t.timers.advance(30000);
        assert.strictEqual(t.last().state, 'uid_conflict');
        fail = null;
        t.timers.advance(30000);
        assert.strictEqual(t.last().state, 'running');
        assert.strictEqual(t.spawn.live('core').length, 1);
    });

    it('restarts children when the app is reinstalled with another uid', async () => {
        const t = make();
        t.sup.start();
        const old = t.spawn.calls.slice();
        t.r.writeUids('12346=cinedrive\n');
        t.timers.advance(15000);
        assert.strictEqual(t.spawn.calls.filter(c => c.exited).length, 0, 'first read of a new uid only arms the confirmation');
        t.timers.advance(2000);
        await tick(); await tick();
        assert.ok(old.every(c => c.exited && c.signals[0] === 'SIGTERM'));
        assert.strictEqual(t.last().appUid, 12346);
        assert.deepStrictEqual(t.spawn.live('core')[0].args, ['core', '--app-uid', '12346', '--version', '0.1.0']);
        assert.strictEqual(t.r.owner(t.r.id.coreDir), '3941:12346 2750');
        assert.strictEqual(t.last().children.core.restarts, 0, 'a planned restart is no failure');
    });

    it('waits again when the app is uninstalled', async () => {
        const t = make();
        t.sup.start();
        fs.unlinkSync(t.r.map(t.r.id.uidsTxt));
        t.timers.advance(15000);
        t.timers.advance(2000);
        await tick(); await tick();
        assert.strictEqual(t.last().state, 'waiting_for_app');
        assert.strictEqual(t.spawn.live('core').length + t.spawn.live('player').length, 0);
    });

    it('one torn uids.txt read (no line for the app) restarts nothing', async () => {
        const t = make();
        t.sup.start();
        const kids = t.spawn.calls.slice();
        t.r.writeUids('');
        t.timers.advance(15000);
        t.r.writeUids(APP + '=cinedrive\n');
        t.timers.advance(2000);
        await tick(); await tick();
        assert.ok(kids.every(k => !k.exited && k.signals.length === 0), 'children untouched');
        assert.strictEqual(t.last().state, 'running');
        t.r.writeUids('');            // a different single bad read later is again only one read
        t.timers.advance(15000);
        t.r.writeUids(APP + '=cinedrive\n');
        t.timers.advance(2000);
        await tick(); await tick();
        assert.strictEqual(t.spawn.calls.length, 2);
    });

    it('heartbeat: status.json stays fresh for the Store check while nothing changes', () => {
        const check = require('../check');
        const t = make();
        t.sup.start();
        t.timers.advance(10 * 60 * 1000);            // ten quiet minutes
        const s = t.last();
        assert.ok(t.timers.now() - Date.parse(s.at) <= 30000, 'rewritten at least every 30 s');
        const text = JSON.stringify(Object.assign({}, s, { pid: 4242 }));   // the test runner may be pid 1 in a container
        const io = { lstatSync: p => p === t.r.id.statusFile ? { isFile: () => true, size: text.length }
            : { isSocket: () => true, uid: t.r.id.coreUid, gid: APP, mode: 0o140660 }, readFileSync: () => text };
        assert.strictEqual(check.inspect({ id: t.r.id, fs: io, version: '0.1.0', now: t.timers.now, alive: () => true }), '');
    });

    it('stop() terminates the children, kills them after the grace time, and starts nothing more', async () => {
        const t = make();
        t.sup.start();
        t.spawn.killExits = false;
        const kids = t.spawn.calls.slice();
        const stopped = t.sup.stop();
        assert.deepStrictEqual(kids.map(k => k.signals), [['SIGTERM'], ['SIGTERM']]);
        t.timers.advance(5000);
        assert.deepStrictEqual(kids.map(k => k.signals), [['SIGTERM', 'SIGKILL'], ['SIGTERM', 'SIGKILL']]);
        kids.forEach(k => k.exit(null, 'SIGKILL'));
        await stopped;
        assert.strictEqual(t.last().state, 'stopped');
        const written = t.statuses.length;
        t.timers.advance(120000);
        assert.strictEqual(t.spawn.calls.length, 2);
        assert.strictEqual(t.statuses.length, written, 'no heartbeat after stop');
    });

    it('status: schema, no secrets, no URLs; children states', () => {
        const t = make();
        t.sup.start();
        const s = t.last();
        assert.deepStrictEqual(Object.keys(s).sort(), ['appUid', 'at', 'audio', 'children', 'mediaTmpfs', 'pid', 'schema', 'state', 'tool', 'version']);
        assert.strictEqual(s.tool, 'cinedrive-d');
        assert.ok(!/https?:|password|apikey|token|secret/i.test(JSON.stringify(s)));
        assert.strictEqual(s.children.core.state, 'running');
        assert.ok(Number.isInteger(s.children.core.pid));
    });

    it('status.audio: the player audio group; a missing group is a warning only', () => {
        const warns = [], infos = [];
        let t = make({ group: 'video:x:44:\nmgu_alsa:x:2023:\nent_alsa:x:2024:\n', sup: { log: { info: m => infos.push(m), warn: m => { if (/audio/.test(m)) warns.push(m); }, error() {} } } });
        t.sup.start();
        assert.strictEqual(t.last().state, 'running');
        assert.deepStrictEqual(t.last().audio, { group: 'mgu_alsa', gid: 2023, smartxPlugin: false });
        assert.deepStrictEqual(t.spawn.live('player')[0].args, ['player', '--app-uid', '12345'], 'the launcher reads the group itself');
        assert.deepStrictEqual(warns, ['audio group mgu_alsa gid 2023; SmartX ALSA plugin not found']);
        warns.length = 0;
        t = make({ sup: { log: { info() {}, warn: m => { if (/audio/.test(m)) warns.push(m); }, error() {} } } });
        t.sup.start();
        assert.strictEqual(t.last().state, 'running', 'no group: still running');
        assert.strictEqual(t.spawn.live('player').length, 1, 'and the player is started');
        assert.deepStrictEqual(t.last().audio, { group: 'mgu_alsa', gid: null, smartxPlugin: false, reason: 'missing' });
        assert.deepStrictEqual(warns, ['warning: no usable audio group mgu_alsa (missing); film sound will be silent; SmartX ALSA plugin not found']);
        t.spawn.live('player')[0].exit(1);
        t.timers.advance(1000);
        assert.strictEqual(warns.length, 1, 'the same warning is not repeated on every player restart');
    });

    it('a bad version string is not passed to the launcher', () => {
        const t = make({ sup: { version: '1.0.0; rm -rf' } });
        t.sup.start();
        assert.deepStrictEqual(t.spawn.live('core')[0].args.slice(-1), ['0.0.0']);
    });

    it('readVersion uses build-provenance.json, then package.json', () => {
        assert.ok(/^\d+\.\d+\.\d+$/.test(readVersion(require('path').resolve(__dirname, '../../..'))));
        assert.strictEqual(readVersion('/nonexistent-fixture-dir'), '0.0.0');
    });
});
