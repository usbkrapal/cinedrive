// SPDX-License-Identifier: MIT
'use strict';
// The desk E2E harness (tests/e2e/): its Range-serving MOCK TorrServer, and the whole run with the FAKE
// player (REAL Core + REAL UI app headless + MOCK servers). The full run needs openssl for the throw-away
// TMDB mock certificate; it is skipped where no openssl binary exists. The run with the REAL
// player is `sh tests/e2e/run_docker.sh` (Docker, not part of npm test).
const assert = require('assert'), fs = require('fs'), path = require('path'), http = require('http'), cp = require('child_process');
const { describe, it, before, after } = require('./run');
const tmp = require('./lib/tmp');
const { startMock } = require('../tests/contract/mock_servers');

const ROOT = path.resolve(__dirname, '..');

function get(origin, p, headers) {
    return new Promise((resolve, reject) => {
        const u = new (require('url').URL)(origin + p);
        http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: headers || {} }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
}
function hasOpenssl() { try { cp.execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch (e) { return false; } }

describe('e2e: MOCK TorrServer streams a file with HTTP Range', () => {
    let dir, file, ts;
    const auth = { Authorization: 'Basic ' + Buffer.from('fixture:FIXTURE-pass').toString('base64') };
    before(async () => {
        dir = tmp.mkdtemp('cd-e2e-range-');
        file = path.join(dir, 'fixture_stream.bin');
        const b = Buffer.alloc(10000);
        for (let i = 0; i < b.length; i++) b[i] = i & 0xff;
        fs.writeFileSync(file, b);
        ts = await startMock('torrserver', { user: 'fixture', pass: 'FIXTURE-pass', streamFile: file });
        const add = await new Promise((resolve, reject) => {
            const req = http.request({ hostname: '127.0.0.1', port: Number(ts.origin.split(':')[2]), path: '/torrents', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth) }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
            req.on('error', reject);
            req.end(JSON.stringify({ action: 'add', link: 'magnet:?xt=urn:btih:' + '1'.repeat(40) }));
        });
        assert.strictEqual(add, 200);
    });
    after(async () => { if (ts) await ts.close(); tmp.rmrf(dir); });

    it('whole file 200, a range 206 with Content-Range, a suffix range, past the end 416; auth required', async () => {
        const q = '/stream/fixture.mkv?link=' + '1'.repeat(40) + '&index=1&play';
        const all = await get(ts.origin, q, auth);
        assert.strictEqual(all.status, 200);
        assert.strictEqual(all.body.length, 10000);
        assert.strictEqual(all.headers['accept-ranges'], 'bytes');
        const part = await get(ts.origin, q, Object.assign({ Range: 'bytes=100-199' }, auth));
        assert.strictEqual(part.status, 206);
        assert.strictEqual(part.headers['content-range'], 'bytes 100-199/10000');
        assert.strictEqual(part.body.length, 100);
        assert.strictEqual(part.body[0], 100);
        const open = await get(ts.origin, q, Object.assign({ Range: 'bytes=9990-' }, auth));
        assert.strictEqual(open.status, 206);
        assert.strictEqual(open.body.length, 10);
        const tail = await get(ts.origin, q, Object.assign({ Range: 'bytes=-16' }, auth));
        assert.strictEqual(tail.headers['content-range'], 'bytes 9984-9999/10000');
        assert.strictEqual((await get(ts.origin, q, Object.assign({ Range: 'bytes=10000-' }, auth))).status, 416);
        assert.strictEqual((await get(ts.origin, q)).status, 401);
    });
});

describe('e2e: the whole desk run with the FAKE player (tests/e2e/run.js)', () => {
    it('wizard -> home -> search -> details -> sources -> play (PCM sound, card) -> pause -> a call -> progress -> Core restart -> continue -> series -> PCM device failures -> settings: every step ok', function () {
        if (!hasOpenssl()) return this.skip('openssl not available (TMDB mock certificate)');
        this.timeout && this.timeout(120000);
        const dir = tmp.mkdtemp('cd-e2e-run-');
        try {
            const media = path.join(dir, 'fixture_e2e_media.bin');
            fs.writeFileSync(media, Buffer.alloc(4096, 1));          // the FAKE player does not read the stream
            const report = path.join(dir, 'report.json');
            const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'tests', 'e2e', 'run.js'), '--media', media, '--report', report], { encoding: 'utf8', timeout: 110000 });
            const rep = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null;
            assert.ok(rep, 'report written; output: ' + String(r.stdout).slice(-2000) + String(r.stderr).slice(-1000));
            const bad = rep.steps.filter(s => !s.ok).map(s => s.step + ': ' + s.error);
            assert.deepStrictEqual(bad, []);
            assert.strictEqual(rep.player, 'fake');
            assert.ok(rep.passed >= 24, 'steps ' + rep.passed);
            assert.strictEqual(r.status, 0);
        } finally { tmp.rmrf(dir); }
    });
});
