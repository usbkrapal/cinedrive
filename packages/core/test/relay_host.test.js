// SPDX-License-Identifier: MIT
'use strict';
// The https relay in its own process (packages/core/relay_host.js + services/cinedrive-core/relay_main.js,
// ADR-0034). Upstream: a FAKE TorrServer-like https server on 127.0.0.1 with a throwaway certificate
// and FIXTURE credentials. No real server, no car.
const assert = require('assert'), http = require('http'), https = require('https'), path = require('path'), cp = require('child_process');
const { describe, it, before, after } = require('../../../test/run');
const { makeFakeCert } = require('../../networking/test/fake_tls');
const { createLogger, createMemorySink } = require('../../log/log');
const { createRelayHost, childEnv } = require('../relay_host');

const monoMs = () => { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; };
const AUTH = 'Basic ' + Buffer.from('fixture-user:FIXTURE-fake-password').toString('base64');
const SIZE = 2 * 1048576 + 77;
const MEDIA = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) MEDIA[i] = (i * 13 + (i >> 9)) & 0xff;
const UPATH = '/stream/fake_movie.mkv?link=FIXTUREHASH&index=1&play';
/** a zombie (exited, not yet reaped: in a container PID 1 may never reap an orphan) counts as gone */
function alive(pid) {
    try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
    if (process.platform !== 'linux') return true;
    try { return !/^\d+ \(.*\) Z /.test(require('fs').readFileSync('/proc/' + pid + '/stat', 'utf8')); } catch (e) { return false; }
}

function startUpstream(cert) {
    const st = { requests: 0 };
    const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
        st.requests++;
        if (req.headers.authorization !== AUTH) { res.writeHead(401, { 'content-length': '0' }); res.end(); return; }
        if (req.url.indexOf('/trickle') === 0) {
            res.writeHead(206, { 'content-range': 'bytes 0-99999999/100000000', 'content-length': '100000000' });
            const t = setInterval(() => res.write(Buffer.alloc(4096, 3)), 10);
            res.on('close', () => clearInterval(t));
            return;
        }
        const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        const s = m ? Number(m[1]) : 0, e = m && m[2] !== '' ? Math.min(SIZE - 1, Number(m[2])) : SIZE - 1;
        const h = { 'content-type': 'video/x-matroska', 'accept-ranges': 'bytes', 'content-length': String(e - s + 1) };
        if (m) h['content-range'] = 'bytes ' + s + '-' + e + '/' + SIZE;
        res.writeHead(m ? 206 : 200, h);
        res.end(MEDIA.slice(s, e + 1));
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
        st.origin = 'https://127.0.0.1:' + server.address().port;
        st.close = () => new Promise(r => { server.close(() => r()); setTimeout(r, 200); });
        resolve(st);
    }));
}

function get(url, range, onRes) {
    return new Promise((resolve, reject) => {
        const u = new (require('url').URL)(url);
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, headers: Object.assign({ connection: 'close' }, range ? { range: range } : {}), agent: false }, res => {
            if (onRes) { onRes(res, req, resolve); return; }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
    });
}

function waitFor(cond, ms) {
    const end = monoMs() + (ms || 5000);
    return new Promise((resolve, reject) => {
        (function poll() {
            if (cond()) { resolve(); return; }
            if (monoMs() > end) { reject(new Error('condition not met in time')); return; }
            setTimeout(poll, 20);
        })();
    });
}

describe('core/relay_host: the https relay in its own process (ADR-0034)', () => {
    const cert = makeFakeCert();
    let up, sink, log;
    before(async () => { if (cert) up = await startUpstream(cert); });
    after(async () => { if (up) await up.close(); });
    const newHost = o => {
        sink = createMemorySink(2000);
        log = createLogger({ name: 'test', sink: sink, level: 'DEBUG' });
        return createRelayHost(Object.assign({ log: log, ca: cert.cert, env: { NODE_EXTRA_CA_CERTS: '', CINEDRIVE_TMDB_KEY: 'FIXTURE-not-passed', CINEDRIVE_LOG_LEVEL: 'DEBUG' } }, o || {}));
    };
    const lines = () => sink.lines.slice();

    it('childEnv passes only the few non-secret desk settings', () => {
        const e = childEnv({ CINEDRIVE_TMDB_KEY: 'x', CINEDRIVE_STATE_DIR: '/s', CINEDRIVE_LOG_LEVEL: 'DEBUG', NODE_EXTRA_CA_CERTS: '/ca.pem', PATH: '/bin', LD_PRELOAD: '/x.so', CINEDRIVE_UPLINK_LEASE: '/l' });
        assert.deepStrictEqual(Object.keys(e).sort(), ['CINEDRIVE_LOG_LEVEL', 'CINEDRIVE_UPLINK_LEASE', 'NODE_EXTRA_CA_CERTS']);
    });

    it('relays an https stream through a separate process; no token or credentials in its argv, env or logs', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const forks = [];
        const relay = newHost({ fork: (s, a, o) => { forks.push({ script: s, args: a, opts: o }); return cp.fork(s, a, o); } });
        try {
            const r = await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH }, name: 'fake_movie.mkv' });
            assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}\/fake_movie\.mkv$/.test(r.url));
            const st = relay.stats();
            assert.strictEqual(st.mode, 'child');
            assert.ok(relay.pid() > 0 && relay.pid() !== process.pid);
            const full = await get(r.url);
            assert.strictEqual(full.status, 200);
            assert.ok(full.body.equals(MEDIA));
            const part = await get(r.url, 'bytes=1000000-');
            assert.strictEqual(part.status, 206);
            assert.ok(part.body.equals(MEDIA.slice(1000000)));
            // what other uids can see: argv and the environment
            assert.strictEqual(forks.length, 1);
            const f = forks[0];
            assert.deepStrictEqual(f.args, []);
            assert.ok(f.opts.execArgv.every(x => /^--max-old-space-size=\d+$/.test(x)));
            const seen = JSON.stringify([f.script, f.args, f.opts.execArgv, f.opts.env]);
            assert.ok(seen.indexOf(r.token) < 0 && seen.indexOf('fixture-user') < 0 && seen.indexOf(AUTH) < 0 && seen.indexOf('FIXTURE-not-passed') < 0);
            if (process.platform === 'linux') {
                const cmd = require('fs').readFileSync('/proc/' + relay.pid() + '/cmdline', 'utf8');
                assert.ok(cmd.indexOf(r.token) < 0);
            }
            await waitFor(() => lines().some(l => /stream proxy relay/.test(l)));
            const all = lines().join('\n');
            assert.ok(all.indexOf(r.token) < 0, 'no token in logs');
            assert.ok(all.indexOf('FIXTUREHASH') < 0 && all.indexOf('fixture-user') < 0 && all.indexOf('Basic ') < 0, 'no URL or credentials in logs');
            const now = await relay.statsNow();
            assert.ok(now.rss > 0, 'the process reports its RSS');
        } finally { await relay.close(); }
    });

    it('a killed relay process is started again on the same port with the same tokens; the old URL works again', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const relay = newHost({ backoffMs: 50 });
        try {
            const r = await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH }, name: 'fake_movie.mkv' });
            const pid1 = relay.pid();
            // a film is reading through it when it dies: the player's connection ends
            const cut = await get(r.url, null, (res, req, resolve) => { res.once('data', () => { process.kill(pid1, 'SIGKILL'); }); res.on('close', () => resolve('closed')); res.on('end', () => resolve('end')); res.resume(); });
            assert.ok(cut === 'closed' || cut === 'end');
            await waitFor(() => relay.pid() > 0 && relay.pid() !== pid1, 8000);
            assert.ok(!alive(pid1));
            const again = await get(r.url, 'bytes=5-');
            assert.strictEqual(again.status, 206, 'the player reconnects to the same URL');
            assert.ok(again.body.equals(MEDIA.slice(5)));
            assert.strictEqual(relay.stats().restarts, 1);
            assert.ok(lines().some(l => /relay process exited/.test(l)));
            // a revoked token is not given back after the next restart
            relay.revoke(r.token);
            const pid2 = relay.pid();
            process.kill(pid2, 'SIGKILL');
            await waitFor(() => relay.pid() > 0 && relay.pid() !== pid2, 8000);
            assert.strictEqual((await get(r.url)).status, 404);
        } finally { await relay.close(); }
    });

    it('a fork that fails or never says ready: relaying moves into Core with the same API', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const relay = newHost({ fork: () => { throw Object.assign(new Error('no'), { code: 'EAGAIN' }); } });
        try {
            const r = await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
            assert.strictEqual(relay.stats().mode, 'core');
            assert.strictEqual(relay.diag().why, 'start_failed');
            const res = await get(r.url, 'bytes=10-');
            assert.ok(res.body.equals(MEDIA.slice(10)));
            assert.ok(lines().some(l => /relaying in Core/.test(l)));
        } finally { await relay.close(); }
        const EventEmitter = require('events');
        const mute = () => { const c = new EventEmitter(); c.pid = 4242; c.send = () => {}; c.kill = () => { setTimeout(() => c.emit('exit', null, 'SIGKILL'), 5); }; return c; };
        const relay2 = newHost({ fork: mute, startTimeoutMs: 200 });
        try {
            const r = await relay2.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
            assert.strictEqual(relay2.stats().mode, 'core');
            assert.strictEqual((await get(r.url)).status, 200);
        } finally { await relay2.close(); }
    });

    it('a process that keeps dying: after maxCrashes relaying moves into Core with the current tokens', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const relay = newHost({ backoffMs: 20, maxCrashes: 2 });
        try {
            const r = await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
            const pid1 = relay.pid();
            process.kill(pid1, 'SIGKILL');
            await waitFor(() => relay.pid() > 0 && relay.pid() !== pid1, 8000);
            process.kill(relay.pid(), 'SIGKILL');
            await waitFor(() => relay.stats().mode === 'core', 8000);
            assert.strictEqual(relay.diag().why, 'crashes');
            // the fallback takes the process's old port: the running film's reconnect to its URL still works
            await waitFor(() => relay.stats().tokens === 1 && relay.stats().listening);
            assert.strictEqual(relay.stats().port, Number(/:(\d+)\//.exec(r.url)[1]));
            const res = await get(r.url, 'bytes=0-99');
            assert.strictEqual(res.status, 206);
            assert.ok(res.body.equals(MEDIA.slice(0, 100)));
        } finally { await relay.close(); }
    });

    it('a token revoked (or revokeAll) while a new process starts is not served by it', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        for (const how of ['revoke', 'revokeAll']) {
            let armed = null;
            // runs after the host has handled 'ready' (copied the registry, sent 'start'), before the start reply
            const fork = (s, a, o) => {
                const c = cp.fork(s, a, o);
                c.on('message', m => { if (m && m.t === 'ready' && armed) { const f = armed; armed = null; Promise.resolve().then(f); } });
                return c;
            };
            const relay = newHost({ backoffMs: 20, fork: fork });
            try {
                const r = await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH }, name: 'fake_movie.mkv' });
                const pid1 = relay.pid();
                let did = null;
                armed = () => { did = how === 'revoke' ? relay.revoke(r.token) : (relay.revokeAll(), true); };
                process.kill(pid1, 'SIGKILL');
                await waitFor(() => relay.pid() > 0 && relay.pid() !== pid1, 8000);
                assert.strictEqual(did, true, how + ' ran inside the start window');
                assert.ok(lines().some(l => /relay process started/.test(l) && /"restored":1/.test(l)), 'the copy still held the token');
                await waitFor(() => relay.stats().tokens === 0);
                // the revoke follows the start reply on the same ordered channel
                let st = 0;
                for (let i = 0; i < 50 && st !== 404; i++) { st = (await get(r.url)).status; if (st !== 404) await new Promise(res => setTimeout(res, 20)); }
                assert.strictEqual(st, 404, how + ': the new process must not serve the revoked token');
            } finally { await relay.close(); }
        }
    });

    it('a clean exit (SIGTERM) of the process is not a crash: restarted only while a film uses it', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const relay = newHost({ backoffMs: 20, maxCrashes: 2 });
        try {
            const r = await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH }, name: 'fake_movie.mkv' });
            for (let i = 0; i < 3; i++) {
                const pid = relay.pid();
                process.kill(pid, 'SIGTERM');
                await waitFor(() => relay.pid() > 0 && relay.pid() !== pid, 8000);
            }
            assert.strictEqual(relay.stats().mode, 'child', 'three SIGTERMs are not two crashes');
            assert.strictEqual((await get(r.url, 'bytes=7-')).status, 206, 'the film\'s URL works again');
            assert.ok(lines().some(l => /relay process stopped/.test(l) && /"INFO"|INFO/.test(l)));
            assert.ok(!lines().some(l => /relay process exited/.test(l)));
            // no film: a stopped process stays stopped until the next film
            relay.revoke(r.token);
            const pid = relay.pid();
            process.kill(pid, 'SIGTERM');
            await waitFor(() => relay.pid() === 0, 5000);
            await new Promise(res => setTimeout(res, 200));
            assert.strictEqual(relay.pid(), 0);
            const r2 = await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
            assert.ok(relay.pid() > 0 && relay.pid() !== pid);
            assert.strictEqual((await get(r2.url, 'bytes=0-9')).status, 206);
        } finally { await relay.close(); }
    });

    it('close() ends the process; the process also ends when Core dies (IPC channel closed)', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const relay = newHost();
        await relay.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
        const pid = relay.pid();
        await relay.close();
        await waitFor(() => !alive(pid), 3000);
        // a Core that is SIGKILLed: its relay process must not outlive it
        const script = 'const { createRelayHost } = require(' + JSON.stringify(path.join(__dirname, '..', 'relay_host')) + ');' +
            'const r = createRelayHost({ env: {} }); r.start().then(() => { process.stdout.write(String(r.pid()) + "\\n"); });';
        const core = cp.spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
        const childPid = await new Promise(resolve => { let s = ''; core.stdout.on('data', d => { s += d; if (/\n/.test(s)) resolve(Number(s.trim())); }); });
        assert.ok(childPid > 0 && alive(childPid));
        core.kill('SIGKILL');
        await waitFor(() => !alive(childPid), 5000);
    });
});
