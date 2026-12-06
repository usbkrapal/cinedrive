// SPDX-License-Identifier: MIT
'use strict';
// Store packaging (MGU_COMPATIBILITY §10, ADR-0024): mgu-repo.json, units/, native/launcher/paths.h,
// release/build.py (tool package with FIXTURE native placeholders), release/publish.py prepare,
// release/elf_audit.py. Python parts skip when python3 is missing (node:8 image) or as root.
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto'), assert = require('assert');
const { describe, it, before, after } = require('./run');
const { mkdtemp, rmrf, mkdirp } = require('./lib/tmp');
const { untgz } = require('./lib/untar');

const ROOT = path.resolve(__dirname, '..');
const read = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const ID = read('services/supervisor/identity.json');
const PKG = read('package.json');
const REPO = read('mgu-repo.json');
const APP = read('apps/' + ID.appId + '/app.json');
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

function python() { const r = cp.spawnSync('python3', ['--version'], { encoding: 'utf8' }); return !r.error && r.status === 0; }
function py(args, env) { return cp.spawnSync('python3', args, { cwd: ROOT, encoding: 'utf8', env: Object.assign({}, process.env, env || {}) }); }
function pySkip(ctx) {
    if (!python()) return ctx.skip('python3 not available');
    if (process.getuid && process.getuid() === 0) return ctx.skip('release builds refuse root');
    return null;
}

describe('mgu-repo.json (MGU_COMPATIBILITY §10.1)', () => {
    it('schema-1 apps source for ID7 built by tools/build_store.py', () => {
        assert.strictEqual(REPO.schema, 1);
        const a = REPO.apps;
        assert.strictEqual(a.path, 'apps/*');
        assert.strictEqual(a.manifest, 'app.json');
        assert.strictEqual(a.icon, 'icon.png');
        assert.deepStrictEqual(a.mguHmi, ['ID7']);
        assert.deepStrictEqual(a.build, { python: 'tools/build_store.py', args: ['--app', '{id}', '--version', '{version}', '--source', '{dir}'], sdk: 'oap-sdk', network: true });
        assert.ok(fs.existsSync(path.join(ROOT, a.build.python)));
    });
    it('requires our tool at the app version and the Store platform floors', () => {
        assert.deepStrictEqual(REPO.apps.requires, { 'cinedrive-d': PKG.version, 'mgu-uplink': '0.7.3', 'mgu-render': '0.6.11', 'mgu-deploy': '0.7.17' });
        assert.strictEqual(REPO.apps.requires[ID.toolId], APP.version);
        Object.keys(REPO.apps.requires).forEach(k => assert.ok(SEMVER.test(REPO.apps.requires[k]), k));
    });
    it('names no host, key or source', () => {
        assert.ok(!/https?:|jackett|prowlarr|torrserver|api[_-]?key/i.test(JSON.stringify(REPO)));
    });
});

describe('units/ and native/launcher/paths.h follow identity.json', () => {
    const unit = fs.readFileSync(path.join(ROOT, 'units', ID.unit), 'utf8');
    it('exactly one unit, named after the tool', () => {
        assert.deepStrictEqual(fs.readdirSync(path.join(ROOT, 'units')), [ID.unit]);
    });
    it('starts the supervisor from <root>/current with the system node', () => {
        assert.ok(unit.indexOf('\nExecStart=/usr/bin/node ' + ID.root + '/current/services/supervisor/supervisor.js\n') >= 0);
        ['Restart=always', 'RequiresMountsFor=/var/opt', 'NoNewPrivileges=yes', 'KillMode=control-group', 'WantedBy=multi-user.target']
            .forEach(l => assert.ok(new RegExp('^' + l + '$', 'm').test(unit), l));
        assert.ok(/^After=.*persistency-fs\.target/m.test(unit));
        assert.ok(/^# SPDX-License-Identifier: MIT$/m.test(unit));
    });
    it('paths.h is the current output of tools/gen_paths.js', () => {
        const gen = require('../tools/gen_paths');
        assert.strictEqual(fs.readFileSync(gen.TARGET, 'utf8'), gen.generate(), 'run: node tools/gen_paths.js');
        assert.ok(gen.generate().indexOf('#define CD_CORE_UID        ' + ID.coreUid + 'U') >= 0);
    });
    it('the launcher takes uids and tool paths only from paths.h', () => {
        const src = fs.readFileSync(path.join(ROOT, 'native/launcher/cinedrive_launch.c'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        assert.ok(/#include "paths\.h"/.test(src));
        assert.ok(!new RegExp(ID.toolId + '|' + ID.coreUid + '|' + ID.playerUid + '|/run/|/dev/shm').test(src));
        assert.ok(/PR_SET_NO_NEW_PRIVS/.test(src) && /PR_SET_DUMPABLE/.test(src) && /clearenv|execve/.test(src));
    });
    it('peer_uid.c keeps the Node 8 constructor registration (N-API 3)', () => {
        const src = fs.readFileSync(path.join(ROOT, 'native/peer_uid/peer_uid.c'), 'utf8');
        assert.ok(/#define NAPI_VERSION 3/.test(src) && /__attribute__\(\(constructor\)\)/.test(src) && /SO_PEERCRED/.test(src));
    });
});

describe('release/build.py tool package (FIXTURE native placeholders)', function () {
    let dir, tgz, entries, byName, component;
    before(function () {
        if (pySkip(this)) return;
        this.timeout(60000);
        dir = mkdtemp('cd-rel-');
        const build = out => {
            const r = py(['release/build.py', '--out', path.join(dir, out), '--fake-native', '--dry-run']);
            assert.strictEqual(r.status, 0, r.stderr + r.stdout);
            return fs.readFileSync(path.join(dir, out, ID.toolId + '@' + PKG.version + '.tgz'));
        };
        tgz = build('out1');
        assert.strictEqual(sha(build('out2')), sha(tgz), 'deterministic: two builds, same sha256');
        entries = untgz(tgz);
        byName = {};
        entries.forEach(e => { byName[e.name] = e; });
        component = JSON.parse(byName['component.json'].data.toString('utf8'));
    });
    after(() => { if (dir) rmrf(dir); });

    it('archive: sorted regular files, uid/gid/mtime 0, modes 0644/0755, gzip mtime 0', () => {
        const names = entries.map(e => e.name);
        assert.deepStrictEqual(names, names.slice().sort());
        const exec = ['files/bin/cinedrive-launch', 'files/check.sh'];
        entries.forEach(e => {
            assert.strictEqual(e.type, '0', e.name);
            assert.strictEqual(e.uid + e.gid + e.mtime, 0, e.name);
            assert.strictEqual(e.mode, exec.indexOf(e.name) >= 0 ? 0o755 : 0o644, e.name);
        });
        assert.strictEqual(tgz.readUInt32LE(4), 0);
    });
    it('component.json (MGU_COMPATIBILITY §10.4, ADR-0024)', () => {
        const meta = Object.assign({}, component);
        delete meta.files;
        assert.deepStrictEqual(meta, {
            id: 'cinedrive-d', kind: 'tool', version: PKG.version,
            title: 'CINEDRIVE — сервис (Core + плеер)',
            description: meta.description, license: 'MIT', mguHmi: ['ID7'],
            internet: true, uids: [ID.coreUid, ID.playerUid],
            requires: { 'mgu-uplink': '0.7.3', 'mgu-deploy': '0.7.17' },
            units: [{ name: 'cinedrive-d.service' }],
            enable: [{ unit: 'cinedrive-d.service', target: 'multi-user.target' }],
            recmgr: ['cinedrive-d'],
            crashNames: ['cinedrive-launch', 'cinedrive-playerd'],
            restart: ['cinedrive-d.service'],
            activate: ['node', 'services/supervisor/activate.js'],
            check: ['check.sh'],
            uninstallable: true
        });
        assert.ok(/[а-я]/i.test(meta.description) && /не входят/.test(meta.description));
        assert.ok(fs.existsSync(path.join(ROOT, 'units', meta.recmgr[0] + '.service')));
    });
    it('files[] lists every payload file with mode and sha256', () => {
        const payload = entries.filter(e => e.name.indexOf('files/') === 0);
        assert.strictEqual(component.files.length, payload.length);
        component.files.forEach(row => {
            const e = byName['files/' + row.path];
            assert.ok(e, row.path);
            assert.strictEqual(row.sha256, sha(e.data), row.path);
            assert.strictEqual(row.mode, '0' + e.mode.toString(8), row.path);
        });
    });
    it('payload: supervisor, Core with its packages closure, launcher, notices; no tests/fixtures', () => {
        ['files/services/supervisor/supervisor.js', 'files/services/supervisor/setup.js', 'files/services/supervisor/identity.json',
            'files/services/supervisor/activate.js', 'files/services/supervisor/check.js', 'files/services/cinedrive-core/main.js',
            'files/services/cinedrive-core/peer_uid.node', 'files/packages/core/core_service.js', 'files/packages/ipc/ipc_server.js',
            'files/bin/cinedrive-launch', 'files/check.sh', 'files/LICENSE', 'files/THIRD_PARTY_NOTICES.md',
            'files/licenses/mgu-lampa-MIT.txt', 'files/licenses/FFmpeg-LGPL-2.1.txt', 'files/licenses/Intel-MSDK-MIT.txt',
            'files/licenses/Inter-OFL.txt', 'files/licenses/Ubuntu-UFL-1.0.txt', 'files/build-provenance.json', 'units/cinedrive-d.service']
            .forEach(n => assert.ok(byName[n], n));
        Object.keys(byName).forEach(n => assert.ok(!/(^|\/)(test|fixtures|node_modules|\.\.)(\/|$)/.test(n), n));
        Object.keys(byName).filter(n => /\.js$/.test(n)).forEach(n => assert.ok(!/^files\/(apps|dev|tools)\//.test(n), n));
        assert.deepStrictEqual(JSON.parse(byName['files/services/supervisor/identity.json'].data), ID);
        assert.ok(byName['files/services/cinedrive-core/peer_uid.node'].data.toString().indexOf('FIXTURE') === 0);
    });
    it('licence texts of FFmpeg (LGPL-2.1), Intel MSDK headers (MIT) and Inter (OFL-1.1) ship in the package and are listed in the notices', () => {
        const text = n => byName['files/licenses/' + n].data.toString('utf8');
        assert.ok(/GNU LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1/.test(text('FFmpeg-LGPL-2.1.txt')));
        assert.ok(/Copyright \(c\) 2007-2019 Intel Corporation/.test(text('Intel-MSDK-MIT.txt')));
        assert.ok(/SIL OPEN FONT LICENSE Version 1\.1/i.test(text('Inter-OFL.txt')) && /Inter Project Authors/.test(text('Inter-OFL.txt')));
        assert.ok(/UBUNTU FONT LICENCE Version 1\.0/.test(text('Ubuntu-UFL-1.0.txt')) && /DISCLAIMER/.test(text('Ubuntu-UFL-1.0.txt')));
        assert.ok(byName['files/THIRD_PARTY_NOTICES.md'].data.toString('utf8').indexOf('licenses/Ubuntu-UFL-1.0.txt') >= 0);
        assert.strictEqual(text('Inter-OFL.txt'), fs.readFileSync(path.join(ROOT, 'assets/fonts/inter/OFL.txt'), 'utf8'));
        const notices = byName['files/THIRD_PARTY_NOTICES.md'].data.toString('utf8');
        ['FFmpeg 5.1.11', 'licenses/FFmpeg-LGPL-2.1.txt', 'Intel Media SDK', 'licenses/Intel-MSDK-MIT.txt', 'Inter (rsms/inter)', 'licenses/Inter-OFL.txt',
            'cinedrive-playerd-objects.tar', 'e64f1d22416723f672da97db6f962d04e778f1826e46992d7ae10314d09ec999'].forEach(t => assert.ok(notices.indexOf(t) >= 0, t));
        const lock = fs.readFileSync(path.join(ROOT, 'native/player/release/ffmpeg.lock'), 'utf8');
        assert.ok(lock.indexOf('FFMPEG_SHA256=e64f1d22416723f672da97db6f962d04e778f1826e46992d7ae10314d09ec999') >= 0 && lock.indexOf('FFMPEG_VERSION=5.1.11') >= 0);
    });
    it('provenance: dry run, fake native, player missing', () => {
        const p = JSON.parse(byName['files/build-provenance.json'].data);
        assert.strictEqual(p.version, PKG.version);
        assert.strictEqual(p.dryRun, true);
        assert.deepStrictEqual(p.native, { fake: true });
        assert.deepStrictEqual(p.incomplete, ['cinedrive-playerd', 'native']);
        assert.strictEqual(p.identitySha256, sha(fs.readFileSync(path.join(ROOT, 'services/supervisor/identity.json'))));
    });
    it('publish.py prepare refuses it; --dry-run prepares a marked schema-2 catalog', () => {
        const out = path.join(dir, 'out1');
        let r = py(['-I', 'release/publish.py', 'prepare', '--out', out, '--version', PKG.version, '--commit', 'a'.repeat(40), '--repository', 'fixture-owner/fixture-repo']);
        assert.notStrictEqual(r.status, 0);
        assert.ok(/Not publishable/.test(r.stderr) && /dry-run/.test(r.stderr) && /cinedrive-playerd/.test(r.stderr), r.stderr);
        r = py(['-I', 'release/publish.py', 'prepare', '--out', out, '--version', PKG.version, '--commit', 'a'.repeat(40), '--dry-run'], { GITHUB_REPOSITORY: '' });
        assert.strictEqual(r.status, 0, r.stderr);
        const catalog = JSON.parse(fs.readFileSync(path.join(out, 'catalog.json'), 'utf8'));
        assert.strictEqual(catalog.schema, 2);
        assert.strictEqual(catalog.dryRun, true);
        assert.strictEqual(catalog.components[0].id, 'cinedrive-d');
        assert.strictEqual(catalog.components[0].artifact.sha256, sha(tgz));
        assert.ok(!catalog.components[0].artifact.url, 'no URL without a repository');
        const sums = fs.readFileSync(path.join(out, 'SHA256SUMS'), 'utf8');
        assert.ok(sums.indexOf(sha(tgz) + '  ' + ID.toolId + '@' + PKG.version + '.tgz\n') >= 0);
        r = py(['-I', 'release/publish.py', 'publish', '--out', out, '--tag', 'v' + PKG.version, '--repository', 'fixture-owner/fixture-repo']);
        assert.notStrictEqual(r.status, 0);
        assert.ok(/dry-run preparation is never published/.test(r.stderr), r.stderr);
    });
    it('publish.py release body states codecs, the patent position and the LGPL assets (ROADMAP Phase 9)', function () {
        if (!python()) return this.skip('python3 not available');
        const r = py(['-I', '-c', 'import sys; sys.path.insert(0, "release"); import publish; print(publish.release_body("9.9.9"))']);
        assert.strictEqual(r.status, 0, r.stderr);
        ['CINEDRIVE 9.9.9', 'not verified on a car', 'H.264', 'HEVC', 'No encoder', 'AAC audio is not decoded', 'patent', 'LGPL-2.1-or-later',
            'ffmpeg-<version>.tar.xz', 'CONFIGURE_LINE', 'cinedrive-playerd-objects.tar', 'cinedrive-playerd-BUILDINFO.txt', 'docs/PLAYER.md section 11']
            .forEach(w => assert.ok(r.stdout.indexOf(w) >= 0, 'release body lacks ' + w));
    });
    it('publish.py stage_compliance: LGPL files are checked against their checksums, the lock and the packaged player', () => {
        const work = path.join(dir, 'compliance');
        const src = path.join(work, 'src'), out = path.join(work, 'out'), fakeRoot = path.join(work, 'root');
        mkdirp(src); mkdirp(out); mkdirp(path.join(fakeRoot, 'native/player/release'));
        const files = { 'ffmpeg-9.9.9.tar.xz': 'FIXTURE tarball', 'ffmpeg-9.9.9-CONFIGURE_LINE.txt': 'FIXTURE configure', 'LICENSE.FFmpeg-LGPL-2.1.txt': 'FIXTURE licence',
            'cinedrive-playerd-objects.tar': 'FIXTURE objects', 'cinedrive-playerd-BUILDINFO.txt': 'FIXTURE info', 'cinedrive-playerd-audit.txt': 'FIXTURE audit',
            'cinedrive-playerd-x86_64': 'FIXTURE player' };
        Object.keys(files).forEach(n => fs.writeFileSync(path.join(src, n), files[n]));
        const sums = Object.keys(files).map(n => sha(Buffer.from(files[n])) + '  ' + n + '\n').join('');
        fs.writeFileSync(path.join(src, 'cinedrive-playerd-SHA256SUMS'), sums);
        fs.writeFileSync(path.join(fakeRoot, 'native/player/release/ffmpeg.lock'), 'FFMPEG_SHA256=' + sha(Buffer.from(files['ffmpeg-9.9.9.tar.xz'])) + '\n');
        const call = (player, extra) => py(['-I', '-c', 'import sys, pathlib; sys.path.insert(0, "release"); import publish; ' + (extra || '') +
            'publish.ROOT = pathlib.Path(sys.argv[1]); print(",".join(publish.stage_compliance(pathlib.Path(sys.argv[2]), sys.argv[3], sys.argv[4])))', fakeRoot, out, src, player]);
        let r = call(sha(Buffer.from('other player')));
        assert.ok(r.status !== 0 && /not the build the compliance files describe/.test(r.stderr), r.stderr);
        r = call(sha(Buffer.from('FIXTURE player')));
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(r.stdout.trim(), 'ffmpeg-9.9.9.tar.xz,ffmpeg-9.9.9-CONFIGURE_LINE.txt,LICENSE.FFmpeg-LGPL-2.1.txt,cinedrive-playerd-objects.tar,cinedrive-playerd-BUILDINFO.txt,cinedrive-playerd-audit.txt,cinedrive-playerd-SHA256SUMS');
        assert.deepStrictEqual(fs.readdirSync(out).sort(), r.stdout.trim().split(',').sort());
        fs.writeFileSync(path.join(src, 'cinedrive-playerd-objects.tar'), 'tampered');
        r = call(sha(Buffer.from('FIXTURE player')));
        assert.ok(r.status !== 0 && /differs from cinedrive-playerd-SHA256SUMS/.test(r.stderr), r.stderr);
        fs.writeFileSync(path.join(src, 'cinedrive-playerd-objects.tar'), files['cinedrive-playerd-objects.tar']);
        fs.writeFileSync(path.join(fakeRoot, 'native/player/release/ffmpeg.lock'), 'FFMPEG_SHA256=' + '0'.repeat(64) + '\n');
        r = call(sha(Buffer.from('FIXTURE player')));
        assert.ok(r.status !== 0 && /pinned in native\/player\/release\/ffmpeg\.lock/.test(r.stderr), r.stderr);
        fs.unlinkSync(path.join(src, 'cinedrive-playerd-audit.txt'));
        r = call(sha(Buffer.from('FIXTURE player')));
        assert.ok(r.status !== 0 && /compliance file missing/.test(r.stderr), r.stderr);
    });
    it('publish.py: a non-dry prepare without --player-compliance is refused; the compliance dir may not be --out', () => {
        let r = py(['-I', '-c', 'import sys; sys.path.insert(0, "release"); import publish; publish.require_compliance(None, False)']);
        assert.ok(r.status !== 0 && /--player-compliance DIR is required/.test(r.stderr), r.stderr);
        r = py(['-I', '-c', 'import sys; sys.path.insert(0, "release"); import publish; publish.require_compliance(None, True); publish.require_compliance("x", False)']);
        assert.strictEqual(r.status, 0, r.stderr);
        const same = path.join(dir, 'compliance', 'same');
        mkdirp(same);
        ['ffmpeg-9.9.9.tar.xz'].forEach(n => fs.writeFileSync(path.join(same, n), 'x'));
        r = py(['-I', '-c', 'import sys, pathlib; sys.path.insert(0, "release"); import publish; publish.stage_compliance(pathlib.Path(sys.argv[1]), sys.argv[1], "0")', same]);
        assert.ok(r.status !== 0 && /compliance file missing|different directory/.test(r.stderr), r.stderr);
        assert.ok(/CD_PLAYER_COMPLIANCE=\$DIR has no cinedrive-playerd-SHA256SUMS/.test(fs.readFileSync(path.join(ROOT, 'release/dry_run.sh'), 'utf8')));
    });
    it('release.yml publishes the player compliance files and checks all three versions', () => {
        const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
        assert.ok(/release\/publish\.py prepare .*--player-compliance build\/player/.test(wf));
        assert.ok(/app\.json'\)\.version"\)" = "\$version"/.test(wf) && /mgu-repo\.json'\)\.apps\.requires\['cinedrive-d'\]/.test(wf));
        assert.strictEqual(APP.version, PKG.version);
    });
    it('build.py refuses a non-empty output, a missing player without --dry-run, and a wrong version', () => {
        let r = py(['release/build.py', '--out', path.join(dir, 'out1'), '--fake-native', '--dry-run']);
        assert.ok(r.status !== 0 && /must be empty/.test(r.stderr), r.stderr);
        r = py(['release/build.py', '--out', path.join(dir, 'x'), '--native', path.join(dir, 'none')]);
        assert.ok(r.status !== 0 && /--player is required/.test(r.stderr), r.stderr);
        r = py(['release/build.py', '--out', path.join(dir, 'y'), '--fake-native', '--dry-run', '--version', '9.9.9']);
        assert.ok(r.status !== 0 && /package.json/.test(r.stderr), r.stderr);
    });
});

describe('release/elf_audit.py', function () {
    before(function () { if (!python()) this.skip('python3 not available'); });
    const audit = (kind, file) => py(['-I', 'release/elf_audit.py', kind, file]);
    it('refuses a non-ELF file', () => {
        const r = audit('static', path.join(ROOT, 'package.json'));
        assert.ok(r.status !== 0 && /not an ELF/.test(r.stderr), r.stderr);
    });
    it('built native files pass their audits (when build/native exists)', function () {
        const nat = path.join(ROOT, 'build/native');
        if (!fs.existsSync(path.join(nat, 'native-provenance.json'))) return this.skip('no build/native (sh release/docker_build.sh)');
        let r = audit('static', path.join(nat, 'bin/cinedrive-launch'));
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(JSON.parse(r.stdout).needed, []);
        r = audit('napi', path.join(nat, 'services/cinedrive-core/peer_uid.node'));
        assert.strictEqual(r.status, 0, r.stderr);
        JSON.parse(r.stdout).glibcVersions.forEach(v => assert.ok(Number(v.split('.')[1]) <= 27 && v.split('.')[0] === '2', v));
        r = audit('static', path.join(nat, 'services/cinedrive-core/peer_uid.node'));
        assert.ok(r.status !== 0, 'a shared object is not a static launcher');
    });
});
