// SPDX-License-Identifier: MIT
'use strict';
// Every JS file that runs on the head unit must parse (node --check) and must avoid
// features Node 8.16.2 lacks (CLAUDE.md "Node 8 rules", ARCHITECTURE C1).
// Adapted from mgu-lampa test/syntax_node8.test.js (MIT, ours).
// `node --check` only proves Node 8 compatibility when this suite runs under Node 8
// (test/node8.sh, CI); under a newer Node the token scan below is the guard.
const fs = require('fs'), path = require('path'), cp = require('child_process'), assert = require('assert');
const { describe, it } = require('./run');
const { scan } = require('./lib/node8_scan');

const ROOT = path.resolve(__dirname, '..');
// apps/ packages/ services/ are the planned layout (ADR-0010); src/ and service/ are
// scanned as well in case code lands where ARCHITECTURE §11 first placed it.
const DEVICE_DIRS = ['apps', 'packages', 'services', 'src', 'service'];
const SKIP_DIRS = ['node_modules', 'kit', 'oap-sdk'];

// Vendored (verbatim) files may be exempted from a rule only when the hit is a false
// positive of the token scan. Format: {'packages/x/y.js': {rule: reason}}. Every
// exemption is printed so it stays visible.
const VENDORED_EXEMPT = {};

function walk(dir, out) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch (e) { return out; }
    for (const name of entries.sort()) {
        if (name.charAt(0) === '.') continue;
        const full = path.join(dir, name), st = fs.lstatSync(full);
        if (st.isDirectory()) { if (SKIP_DIRS.indexOf(name) < 0) walk(full, out); }
        else if (st.isFile() && /\.js$/.test(name)) out.push(full);
    }
    return out;
}

function deviceFiles() {
    let out = [];
    for (const d of DEVICE_DIRS) out = walk(path.join(ROOT, d), out);
    return out;
}

function checkFile(file, exempt) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const r = cp.spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, 'node --check failed: ' + (r.stderr || '').trim());
    const hits = scan(fs.readFileSync(file, 'utf8')).filter(h => {
        if (exempt && exempt[h.rule]) { console.log('     exempt (vendored) ' + rel + ':' + h.line + ' ' + h.rule + ' - ' + exempt[h.rule]); return false; }
        return true;
    });
    assert.deepStrictEqual(hits.map(h => rel + ':' + h.line + ' ' + h.rule + ' ' + h.text), []);
}

describe('node8 scanner self-test', () => {
    it('flags every banned construct', () => {
        const bad = [
            ['const a = b?.c;', 'optional-chaining'],
            ['const a = b ?? c;', 'nullish-coalescing'],
            ['x **= 2;', 'exponent-assign'],
            ['class A { f = 1; }', 'class-field'],
            ['class A { static g = 1; }', 'class-field'],
            ['class A { #p; }', 'private-field'],
            ["import x from 'y';", 'esm'],
            ['export const z = 1;', 'esm'],
            ['const o = {...p};', 'object-spread'],
            ['const {a, ...rest} = o;', 'object-spread'],
            ['[1,[2]].flat();', 'array-flat'],
            ["fs.rmSync('x');", 'fs-rm'],
            ["fs.mkdirSync('x', {recursive: true});", 'mkdir-recursive'],
            ['try {} catch { }', 'optional-catch-binding'],
            ['p.finally(() => 0);', 'promise-finally'],
            ['Object.fromEntries([]);', 'object-fromEntries'],
            ['const re = /(?<y>\\d+)/;', 'regex-named-group'],
            ['const big = 10n;', 'bigint'],
            ['const big = BigInt(10);', 'bigint'],
            ['const g = globalThis;', 'globalThis'],
            ['const v = await load();', 'top-level-await']
        ];
        for (const pair of bad) {
            const rules = scan(pair[0]).map(r => r.rule);
            assert.ok(rules.indexOf(pair[1]) >= 0, pair[0] + ' should trigger ' + pair[1] + ' (got ' + rules.join(',') + ')');
        }
    });
    it('does not flag look-alikes in strings, regexes, ternaries and allowed spreads', () => {
        const good = [
            "const s = '?. ?? {...a} import export .flat( rmSync BigInt globalThis await';",
            'const r = /a?.b??c/g;',
            'const t = c ? .5 : 1;',
            'const u = `x ${ {a: 1}.a } ${y ? 1 : 2}`;',
            'f(...args); const arr = [...xs]; function g(...rest) { return rest; }',
            'const o = { import: 1, export: 2, class: 3 }; o.import; o.flat;',
            'class A { constructor() { this.x = 1; } m(a = 1) { return a; } static s() {} get g() { return 1; } }',
            '// a?.b ?? c\n/* {...x} */ const n = 2 ** 3;',
            "fs.mkdirSync('x', 0o700);",
            'async function f() { const v = await g(); return v; }',
            'const h = async () => await g();'
        ];
        for (const src of good) assert.deepStrictEqual(scan(src), [], src);
    });
});

describe('on-device JS runs on Node 8.16.2', () => {
    const files = deviceFiles();
    it('finds on-device files', () => assert.ok(files.length > 0, 'no JS under ' + DEVICE_DIRS.join(', ')));
    for (const file of files) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        it(rel, () => checkFile(file, VENDORED_EXEMPT[rel]));
    }
});

// The harness, test helpers and laptop tools must also run under Node 8.16.2 (CI matrix).
describe('test harness, tools and dev scripts run on Node 8.16.2', () => {
    const files = walk(path.join(ROOT, 'test'), []).concat(walk(path.join(ROOT, 'tools'), []), walk(path.join(ROOT, 'dev'), []));
    for (const file of files) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        it(rel, () => checkFile(file, null));
    }
});
