// SPDX-License-Identifier: MIT
'use strict';
// Static guards (ARCHITECTURE §9.3, ADR-0007, ADR-0008, ROADMAP Phase 0):
//   - no eval / new Function / vm / computed require in head-unit code;
//   - no preset hosts: URLs in head-unit code only from ALLOWED_HOSTS;
//   - SPDX header in every JS file we own;
//   - no secret-looking literals.
// Head-unit code = apps/, packages/, services/ (and src/, service/), test and fixture folders excluded.
const fs = require('fs'), path = require('path'), assert = require('assert');
const { describe, it } = require('./run');
const { tokenize } = require('./lib/node8_scan');

const ROOT = path.resolve(__dirname, '..');
const DEVICE_DIRS = ['apps', 'packages', 'services', 'src', 'service'];
const OWN_DIRS = DEVICE_DIRS.concat(['test', 'tools', 'dev']);
const SKIP = ['node_modules', 'kit', 'oap-sdk'];

// Hosts head-unit code may name. Extend only with a reason (and a doc reference).
const ALLOWED_HOSTS = {
    'api.themoviedb.org': 'TMDB official API host, the only host that gets the TMDB key (ADR-0031)',
    'image.tmdb.org': 'TMDB official image host (ADR-0008)',
    'www.themoviedb.org': 'TMDB attribution / terms links (ADR-0008)',
    'spdx.org': 'licence identifiers',
    'opensource.org': 'licence texts'
};

function walk(dir, out, skipTests) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return out; }
    for (const name of names.sort()) {
        if (name.charAt(0) === '.' || SKIP.indexOf(name) >= 0) continue;
        if (skipTests && (name === 'test' || name === 'fixtures')) continue;
        const full = path.join(dir, name), st = fs.lstatSync(full);
        if (st.isDirectory()) walk(full, out, skipTests);
        else if (st.isFile()) out.push(full);
    }
    return out;
}
const rel = f => path.relative(ROOT, f).split(path.sep).join('/');
const deviceFiles = () => DEVICE_DIRS.reduce((acc, d) => walk(path.join(ROOT, d), acc, true), []);

/** Returns findings for one JS source. */
function codeFindings(src) {
    const out = [], toks = tokenize(src);
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i], prev = toks[i - 1], next = toks[i + 1], isProp = prev && prev.t === 'p' && prev.v === '.';
        if (t.t !== 'id' || isProp) continue;
        if (t.v === 'eval' && next && next.v === '(') out.push(t.line + ' eval(');
        if (t.v === 'Function' && prev && prev.t === 'id' && prev.v === 'new') out.push(t.line + ' new Function');
        if (t.v === 'require' && next && next.v === '(') {
            const arg = toks[i + 2], close = toks[i + 3];
            if (!arg || arg.t !== 'str' || !close || close.v !== ')') out.push(t.line + ' computed require');
            else if (arg.v === 'vm' || arg.v === 'node:vm') out.push(t.line + " require('vm')");
        }
    }
    return out;
}

function hostsIn(text) {
    const out = [], re = /\b(?:https?|wss?|ftp):\/\/([^\/\s'"`<>)\]]+)/gi;
    let m;
    while ((m = re.exec(text))) out.push(m[1].replace(/^[^@]*@/, '').replace(/:\d+$/, '').toLowerCase());
    return out;
}

describe('static guards: guard self-test', () => {
    it('detects eval, new Function, computed require, vm', () => {
        assert.strictEqual(codeFindings('eval("1")').length, 1);
        assert.strictEqual(codeFindings('const f = new Function("a", "return a")').length, 1);
        assert.strictEqual(codeFindings('require(name)').length, 1);
        assert.strictEqual(codeFindings("require('vm')").length, 1);
        assert.deepStrictEqual(codeFindings("require('fs'); x.eval(1); const s = 'eval(1)';"), []);
    });
    it('extracts hosts', () => {
        assert.deepStrictEqual(hostsIn("a 'http://user:pw@Example.org:8090/x' b https://api.themoviedb.org/3"), ['example.org', 'api.themoviedb.org']);
    });
});

describe('static guards: head-unit code', () => {
    const files = deviceFiles();
    for (const file of files) {
        const r = rel(file);
        if (/\.js$/.test(file)) {
            it(r + ': no eval / new Function / vm / computed require', () => {
                assert.deepStrictEqual(codeFindings(fs.readFileSync(file, 'utf8')).map(f => r + ':' + f), []);
            });
        }
        if (/\.(js|json)$/.test(file)) {
            it(r + ': no preset hosts', () => {
                const bad = hostsIn(fs.readFileSync(file, 'utf8')).filter(h => !ALLOWED_HOSTS[h]);
                assert.deepStrictEqual(bad, [], r + ' names hosts outside ALLOWED_HOSTS');
            });
        }
    }
});

describe('static guards: every JS file we own has an SPDX header', () => {
    const files = OWN_DIRS.reduce((acc, d) => walk(path.join(ROOT, d), acc, false), []).filter(f => /\.js$/.test(f));
    for (const file of files) {
        it(rel(file), () => {
            const head = fs.readFileSync(file, 'utf8').split('\n').slice(0, 5).join('\n');
            // Exception: the baked Inter atlases are an OFL-1.1 derivative (assets/fonts/README.md).
            if (/^packages\/ui\/fonts\/ui_font_[a-z]+\.js$/.test(rel(file))) {
                assert.ok(/SPDX-License-Identifier: OFL-1\.1/.test(head), 'baked font atlas must say OFL-1.1');
                return;
            }
            assert.ok(/SPDX-License-Identifier: MIT/.test(head), 'missing "SPDX-License-Identifier: MIT" in the first 5 lines');
        });
    }
});

describe('static guards: no secret-looking literals', () => {
    // Long hex/base64 runs assigned to key-ish names, PEM blocks, Basic auth headers with a value.
    // Fixture values are allowed when the value itself says it is fake (contains FIXTURE/fake/dummy/example/test).
    const PATTERNS = [
        /(api[_-]?key|apikey|token|secret|passw(or)?d|passkey)\s*[:=]\s*['"][A-Za-z0-9+\/=_\-]{16,}['"]/i,
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
        /Authorization['"]?\s*[:=]\s*['"]Basic [A-Za-z0-9+\/=]{8,}/
    ];
    const files = OWN_DIRS.reduce((acc, d) => walk(path.join(ROOT, d), acc, false), [])
        .concat(['README.md', 'CLAUDE.md', 'package.json'].map(n => path.join(ROOT, n)).filter(f => fs.existsSync(f)))
        .filter(f => /\.(js|json|md|py|sh|ya?ml)$/.test(f) && rel(f) !== 'test/static_guard.test.js');
    it('scans ' + files.length + ' files', () => {
        const hits = [];
        for (const f of files) {
            const text = fs.readFileSync(f, 'utf8');
            PATTERNS.forEach(p => {
                const m = p.exec(text);
                // fixtures may carry obviously fake values: they must say so (FIXTURE, fake, dummy, example, test)
                if (m && !/fixture|fake|dummy|example|test/i.test(m[0].split(/[:=]/).slice(1).join('='))) hits.push(rel(f) + ' ' + p);
            });
        }
        assert.deepStrictEqual(hits, []);
    });
});

module.exports = { codeFindings: codeFindings, hostsIn: hostsIn, ALLOWED_HOSTS: ALLOWED_HOSTS };

describe('static guards: copied code is named in THIRD_PARTY_NOTICES.md (LICENSE_AUDIT §5.2)', () => {
    it('every file whose header says copied/adapted/derived from mgu-lampa or MGU Browser is listed', () => {
        const notices = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
        const dirs = OWN_DIRS.concat(['native', 'release', '.github']);
        const files = dirs.reduce((acc, d) => walkAll(path.join(ROOT, d), acc), [])
            .filter(f => /\.(js|c|h|py|sh|yml)$/.test(f));
        const re = /(copied|adapted|derived|ported|forked?)( verbatim)?[^\n]{0,40}from[^\n]{0,20}(mgu-lampa|mgu-browser|MGU Browser)/i;
        const missing = files.filter(f => re.test(fs.readFileSync(f, 'utf8').split('\n').slice(0, 25).join('\n')))
            .map(rel).filter(r => notices.indexOf('`' + r + '`') < 0 &&
                !r.split('/').slice(0, -1).some((x, i, parts) => notices.indexOf('`' + parts.slice(0, i + 1).join('/') + '/`') >= 0));   // or its folder
        assert.deepStrictEqual(missing, [], 'add these to THIRD_PARTY_NOTICES.md');
    });
});

/** walk() that also enters dot folders such as .github (still skips SKIP names and .git). */
function walkAll(dir, out) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return out; }
    for (const name of names.sort()) {
        if (name === '.git' || SKIP.indexOf(name) >= 0 || name === 'build' || name === '__pycache__') continue;
        const full = path.join(dir, name), st = fs.lstatSync(full);
        if (st.isDirectory()) walkAll(full, out);
        else if (st.isFile()) out.push(full);
    }
    return out;
}
