// SPDX-License-Identifier: MIT
'use strict';
// tools/build_store.py: the Python flat-folder port equals tools/app_bundle.js, and a release
// package build (kit from .kit/ or CINEDRIVE_KIT_ARCHIVE). Skips without python3 or the kit.
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto'), assert = require('assert');
const { describe, it, before, after } = require('./run');
const { mkdtemp, rmrf } = require('./lib/tmp');
const { untgz } = require('./lib/untar');
const bundle = require('../tools/app_bundle');

const ROOT = path.resolve(__dirname, '..');
const read = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const ID = read('services/supervisor/identity.json');
const APP = read('apps/' + ID.appId + '/app.json');
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
function python() { const r = cp.spawnSync('python3', ['--version'], { encoding: 'utf8' }); return !r.error && r.status === 0; }
function kitArgs() {
    if (process.env.CINEDRIVE_KIT_ARCHIVE) return fs.existsSync(process.env.CINEDRIVE_KIT_ARCHIVE) ? [] : null;
    return fs.existsSync(path.join(ROOT, '.kit', 'KIT_COMMIT')) ? ['--kit-dir', '.kit'] : null;
}

describe('tools/build_store.py flat app folder', function () {
    before(function () { if (!python()) this.skip('python3 not available'); });
    it('is byte-identical to tools/app_bundle.js collect()', () => {
        const code = 'import sys,json,hashlib;sys.path.insert(0,"tools");import build_store as b;' +
            'print(json.dumps({k:hashlib.sha256(v[1]).hexdigest() for k,v in b.collect("' + ID.appId + '").items()}))';
        const r = cp.spawnSync('python3', ['-c', code], { cwd: ROOT, encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
        const js = bundle.collect(ID.appId), expected = {};
        Object.keys(js).forEach(k => { expected[k] = sha(js[k].body); });
        assert.deepStrictEqual(JSON.parse(r.stdout), expected);
    });
});

describe('tools/build_store.py release package', function () {
    let dir, tgz, byName;
    // ADR-0026: even with the secret in the environment the app package must not carry it
    const tmdbKey = require('crypto').randomBytes(16).toString('hex');
    before(function () {
        if (!python()) return this.skip('python3 not available');
        if (process.getuid && process.getuid() === 0) return this.skip('the Store build refuses root');
        if (!kitArgs()) return this.skip('no kit: python3 tools/fetch_kit.py or CINEDRIVE_KIT_ARCHIVE');
        this.timeout(120000);
        dir = mkdtemp('cd-store-');
        const r = cp.spawnSync('python3', ['tools/build_store.py', '--app', ID.appId, '--version', APP.version, '--source', 'apps/' + ID.appId, '--release-package'].concat(kitArgs()),
            { cwd: ROOT, encoding: 'utf8', env: Object.assign({}, process.env, { MGU_OUT: dir, TMDB_API_KEY: tmdbKey }) });
        assert.strictEqual(r.status, 0, r.stdout + r.stderr);
        assert.strictEqual((r.stdout + r.stderr).indexOf(tmdbKey), -1);
        tgz = fs.readFileSync(path.join(dir, ID.appId + '@' + APP.version + '.tgz'));
        byName = {};
        untgz(tgz).forEach(e => { byName[e.name] = e; });
    });
    after(() => { if (dir) rmrf(dir); });

    it('writes exactly one <id>@<version>.tgz with sorted 0644 files, uid/gid/mtime 0', () => {
        assert.deepStrictEqual(fs.readdirSync(dir), [ID.appId + '@' + APP.version + '.tgz']);
        const names = Object.keys(byName);
        assert.deepStrictEqual(names, names.slice().sort());
        names.forEach(n => { const e = byName[n]; assert.strictEqual(e.mode, 0o644, n); assert.strictEqual(e.uid + e.gid + e.mtime, 0, n); });
    });
    it('contains the flat app folder (main.js -> app.js) and the kit runtime', () => {
        const flat = bundle.collect(ID.appId);
        assert.ok(byName['javascript/app.js'].data.equals(flat['main.js'].body));
        Object.keys(flat).filter(n => /\.js$/.test(n) && n !== 'main.js').forEach(n => assert.ok(byName['javascript/' + n] && byName['javascript/' + n].data.equals(flat[n].body), n));
        assert.ok(byName['javascript/kit/mgu.js']);
        assert.ok(byName['javascript/kit/LICENSE.idrive7-apps']);
    });
    it('never contains the BMW oap-sdk; package.json names the Store requirements', () => {
        Object.keys(byName).forEach(n => assert.ok(!/node_modules\/oap-sdk/.test(n), n));
        const pkg = JSON.parse(byName['package.json'].data);
        assert.strictEqual(pkg.name, ID.appId);
        assert.strictEqual(pkg.version, APP.version);
        assert.strictEqual(pkg.license, 'MIT');
        assert.deepStrictEqual(pkg.mguRequires, read('mgu-repo.json').apps.requires);
        assert.strictEqual(pkg.oapAppSettings.loggingId, APP.loggingId);
    });
    it('ADR-0026: the UI app package contains no TMDB key file and not the key (it goes only into cinedrive-d)', () => {
        Object.keys(byName).forEach(n => {
            assert.ok(!/tmdb_builtin_key|builtin_tmdb_key/.test(n), n);
            assert.strictEqual(byName[n].data.indexOf(tmdbKey), -1, n);
        });
        assert.strictEqual(tgz.indexOf(tmdbKey), -1);
    });
    it('ships LICENSE, THIRD_PARTY_NOTICES.md and licenses/', () => {
        ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'licenses/mgu-lampa-MIT.txt', 'licenses/idrive7-apps-MIT.txt'].forEach(n => assert.ok(byName[n], n));
    });
    it('refuses a version that differs from app.json', () => {
        const out = mkdtemp('cd-store2-');
        const r = cp.spawnSync('python3', ['tools/build_store.py', '--app', ID.appId, '--version', '9.9.9', '--source', 'apps/' + ID.appId, '--release-package'].concat(kitArgs()),
            { cwd: ROOT, encoding: 'utf8', env: Object.assign({}, process.env, { MGU_OUT: out }) });
        rmrf(out);
        assert.ok(r.status !== 0 && /differs from app.json/.test(r.stderr), r.stderr);
    });
});
