// SPDX-License-Identifier: MIT
'use strict';
// services/cinedrive-core/main.js as a real child process (emu platform) and its fail-closed
// configuration checks (mgu without the peer uid addon).
const assert = require('assert'), cp = require('child_process'), path = require('path'), fs = require('fs');
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { connectIpc } = require('../../../packages/ipc/ipc_client');

const MAIN = path.resolve(__dirname, '..', 'main.js');

function spawnCore(env) {
    const child = cp.spawn(process.execPath, [MAIN], { env: Object.assign({ PATH: process.env.PATH }, env), stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderrText = '';
    child.stderr.on('data', d => { child.stderrText += d; });
    child.exited = new Promise(r => child.on('exit', (code, sig) => r({ code: code, sig: sig })));
    return child;
}
async function waitFor(file, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) { if (fs.existsSync(file)) return true; await new Promise(r => setTimeout(r, 25)); }
    return false;
}

describe('services/cinedrive-core main.js', () => {
    let dir;
    beforeEach(() => { dir = tmp.mkdtemp('cd-main-'); });
    afterEach(() => tmp.rmrf(dir));

    it('emu: starts, serves health and settings over the socket, stops cleanly on SIGTERM', async function () {
        // the child has no test transport: nothing in this test asks it for network
        this.timeout(20000);
        const sock = path.join(dir, 'core.sock');
        const child = spawnCore({ CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_STATE_DIR: path.join(dir, 'state'), CINEDRIVE_CORE_SOCK: sock, CINEDRIVE_LOG_LEVEL: 'DEBUG' });
        try {
            assert.ok(await waitFor(sock, 10000), 'socket appeared; stderr: ' + child.stderrText);
            const c = await connectIpc({ path: sock });
            const h = await c.request('health', {});
            assert.strictEqual(h.ok, true);
            await c.request('settings.set', { values: { parsers: [{ entryId: 'p1', type: 'prowlarr', url: 'http://192.0.2.9:9696', apiKey: 'FIXTURE-fake-prowlarr-key', enabled: false, priority: 0 }] } });
            assert.strictEqual((await c.request('diag.status', {})).platform, 'emu');
            c.close();
            child.kill('SIGTERM');
            const ex = await child.exited;
            assert.strictEqual(ex.code, 0, child.stderrText);
            const lines = child.stderrText.trim().split('\n').map(l => JSON.parse(l));
            assert.ok(lines.some(l => l.msg === 'ready'));
            assert.ok(child.stderrText.indexOf('FIXTURE-fake-prowlarr-key') < 0, 'secret not logged');
            assert.ok(lines.some(l => l.lvl === 'WARN' && /peer uid not checked/.test(l.msg)), 'emu mode is visible in the log');
        } finally { child.kill('SIGKILL'); }
    });

    it('ADR-0026: CINEDRIVE_TMDB_KEY (dev/e2e) acts as the built-in key; diag says builtin; the key is masked in the log', async function () {
        this.timeout(20000);
        const sock = path.join(dir, 'core.sock');
        const key = 'FIXTURE0main0' + require('crypto').randomBytes(12).toString('hex');
        const child = spawnCore({ CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_STATE_DIR: path.join(dir, 'state'), CINEDRIVE_CORE_SOCK: sock, CINEDRIVE_LOG_LEVEL: 'TRACE', CINEDRIVE_TMDB_KEY: key });
        try {
            assert.ok(await waitFor(sock, 10000), 'socket appeared; stderr: ' + child.stderrText);
            const c = await connectIpc({ path: sock });
            const d = await c.request('diag.status', {});
            assert.strictEqual(d.settings.tmdbKeySource, 'builtin');
            assert.deepStrictEqual((await c.request('settings.get', {})).values['tmdb.key'], { set: false });
            c.close();
            child.kill('SIGTERM');
            assert.strictEqual((await child.exited).code, 0, child.stderrText);
            assert.ok(/"msg":"tmdb key","builtin":"env"/.test(child.stderrText), child.stderrText);
            assert.strictEqual(child.stderrText.indexOf(key), -1);
        } finally { child.kill('SIGKILL'); }
    });

    it('ADR-0026: without a key file or variable diag says none', async function () {
        this.timeout(20000);
        const sock = path.join(dir, 'core.sock');
        const child = spawnCore({ CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_STATE_DIR: path.join(dir, 'state'), CINEDRIVE_CORE_SOCK: sock });
        try {
            assert.ok(await waitFor(sock, 10000), 'socket appeared; stderr: ' + child.stderrText);
            const c = await connectIpc({ path: sock });
            assert.strictEqual((await c.request('diag.status', {})).settings.tmdbKeySource, 'none');
            c.close();
            child.kill('SIGTERM');
            assert.strictEqual((await child.exited).code, 0, child.stderrText);
        } finally { child.kill('SIGKILL'); }
    });

    it('CINEDRIVE_CORE_SOCK_MODE=0660 is applied by Core itself on every start; other values exit 78', async function () {
        this.timeout(30000);
        if (process.platform === 'win32') this.skip('POSIX modes');
        const sock = path.join(dir, 'core.sock');
        const env = { CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_STATE_DIR: path.join(dir, 'state'), CINEDRIVE_CORE_SOCK: sock, CINEDRIVE_CORE_SOCK_MODE: '0660' };
        for (let round = 0; round < 2; round++) {             // a restart recreates the socket
            const child = spawnCore(env);
            try {
                assert.ok(await waitFor(sock, 10000), 'socket appeared; stderr: ' + child.stderrText);
                await new Promise(r => setTimeout(r, 100));
                assert.strictEqual(fs.statSync(sock).mode & 0o777, 0o660);
                child.kill('SIGTERM');
                assert.strictEqual((await child.exited).code, 0, child.stderrText);
            } finally { child.kill('SIGKILL'); }
            try { fs.unlinkSync(sock); } catch (e) { /* removed on stop */ }
        }
        const bad = spawnCore(Object.assign({}, env, { CINEDRIVE_CORE_SOCK_MODE: '0666' }));
        assert.strictEqual((await bad.exited).code, 78);
        assert.ok(/CINEDRIVE_CORE_SOCK_MODE/.test(bad.stderrText));
    });

    it('mgu without CINEDRIVE_APP_UID or without peer_uid.node refuses to start (exit 78)', async function () {
        this.timeout(20000);
        const base = { CINEDRIVE_PLATFORM: 'mgu', CINEDRIVE_STATE_DIR: path.join(dir, 'state'), CINEDRIVE_CORE_SOCK: path.join(dir, 'c.sock') };
        let ex = await spawnCore(base).exited;
        assert.strictEqual(ex.code, 78);
        const child = spawnCore(Object.assign({ CINEDRIVE_APP_UID: '12203' }, base));
        ex = await child.exited;
        assert.strictEqual(ex.code, 78);
        assert.ok(/peer_uid\.node/.test(child.stderrText));
        assert.ok(!fs.existsSync(path.join(dir, 'c.sock')));
        ex = await spawnCore({ CINEDRIVE_PLATFORM: 'emu' }).exited;
        assert.strictEqual(ex.code, 78);
    });

    it('a state dir that is a regular file (ENOTDIR) exits 78, not 1 (sec-store-core-5)', async function () {
        this.timeout(20000);
        const notDir = path.join(dir, 'state-is-a-file');
        fs.writeFileSync(notDir, 'x');
        const child = spawnCore({ CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_STATE_DIR: notDir, CINEDRIVE_CORE_SOCK: path.join(dir, 'c.sock') });
        const ex = await child.exited;
        assert.strictEqual(ex.code, 78, child.stderrText);
        assert.ok(/configuration/.test(child.stderrText), child.stderrText);
    });
});
