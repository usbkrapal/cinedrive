// SPDX-License-Identifier: MIT
'use strict';
// dev/tmdb_mock_preload.js (ADR-0031): works for a desk process that asks for it, refuses a built-in key file,
// and cannot be in or reached from a release package.
const assert = require('assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { describe, it, before, after } = require('./run');
const tmp = require('./lib/tmp');

const ROOT = path.resolve(__dirname, '..'), PRELOAD = path.join(ROOT, 'dev', 'tmdb_mock_preload.js');

describe('dev/tmdb_mock_preload.js', () => {
    let dir, script;
    before(() => {
        dir = tmp.mkdtemp('cd-preload-');
        script = path.join(dir, 'main.js');
        // prints where an official and another host would be connected to (no network: the agent is a stub)
        fs.writeFileSync(script, "const https = require('https');\nconst out = [];\n" +
            "const agent = { defaultPort: 443, protocol: 'https:', addRequest: (r, o) => out.push([o.hostname, o.port, o.servername || null, o.rejectUnauthorized]) };\n" +
            "['api.themoviedb.org', 'image.tmdb.org', 'other.fixture.invalid'].forEach(h => https.request({ hostname: h, port: 443, servername: h, path: '/', rejectUnauthorized: true, agent: agent }).on('error', () => {}));\n" +
            "console.log(JSON.stringify(out));\nprocess.exit(0);\n");
    });
    after(() => tmp.rmrf(dir));
    const run = env => cp.spawnSync(process.execPath, ['-r', PRELOAD, script], { env: Object.assign({ PATH: process.env.PATH }, env), encoding: 'utf8' });

    it('sends only the two TMDB hosts to the loopback mock; certificate checks stay on', () => {
        const r = run({ CINEDRIVE_DEV_TMDB_MOCK: 'https://127.0.0.1:18443' });
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(JSON.parse(r.stdout).map(x => [x[0], x[1], x[3]]), [['127.0.0.1', 18443, true], ['127.0.0.1', 18443, true], ['other.fixture.invalid', 443, true]]);
    });
    it('refuses any address that is not an https loopback origin', () => {
        ['', 'http://127.0.0.1:1', 'https://evil.fixture.invalid:1', 'https://127.0.0.1@evil.fixture.invalid:1', 'https://127.0.0.1.evil.fixture.invalid:1'].forEach(v => assert.strictEqual(run({ CINEDRIVE_DEV_TMDB_MOCK: v }).status, 78, v));
    });
    it('refuses to run next to a built-in key file unless the starting process asked for it', () => {
        const f = path.join(dir, 'tmdb_builtin_key.json');
        fs.writeFileSync(f, '{}');
        try {
            assert.strictEqual(run({ CINEDRIVE_DEV_TMDB_MOCK: 'https://127.0.0.1:18443' }).status, 78);
            assert.strictEqual(run({ CINEDRIVE_DEV_TMDB_MOCK: 'https://127.0.0.1:18443', CINEDRIVE_DEV_TMDB_MOCK_WITH_PACKAGE_KEY: '1' }).status, 0);
        } finally { fs.unlinkSync(f); }
    });
    it('is not in the release package and nothing packaged names it; the launcher passes no such environment', () => {
        const walk = d => fs.readdirSync(d).reduce((a, n) => {
            const f = path.join(d, n);
            return a.concat(n === 'test' || n === 'node_modules' ? [] : fs.statSync(f).isDirectory() ? walk(f) : [f]);
        }, []);
        ['packages', 'services', 'apps', 'units'].forEach(d => walk(path.join(ROOT, d)).filter(f => /\.(js|json|sh|service)$/.test(f)).forEach(f => {
            assert.ok(!/tmdb_mock_preload|CINEDRIVE_DEV_TMDB/.test(fs.readFileSync(f, 'utf8')), path.relative(ROOT, f));
        }));
        const py = cp.spawnSync('python3', ['-c', 'import sys; sys.path.insert(0, "release"); import build; print("\\n".join(build.module_closure()))'], { cwd: ROOT, encoding: 'utf8' });
        if (!py.error) {                               // no python3 in the Node 8 image
            assert.strictEqual(py.status, 0, py.stderr);
            const files = py.stdout.trim().split('\n');
            assert.ok(files.indexOf('packages/providers/tmdb/tmdb_hosts.js') >= 0);
            assert.ok(files.every(f => /^(packages|services)\//.test(f)));
        }
        const c = fs.readFileSync(path.join(ROOT, 'native', 'launcher', 'cinedrive_launch.c'), 'utf8');
        assert.ok(!/NODE_OPTIONS|CINEDRIVE_DEV_|NODE_EXTRA_CA|getenv\s*\(|extern char \*\*environ/.test(c), 'the launcher builds the environment from scratch');
        assert.ok(/execve\s*\(/.test(c));
    });
});
