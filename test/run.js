#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// Minimal test harness for Node 8.16.2 and current Node (no node:test, no dependencies).
// Copied from mgu-lampa test/run.js (MIT, ours); test discovery extended for this repo.
//
//   node test/run.js                 runs every discovered test file (see discover())
//   node test/run.js a.test.js ...   runs the given files
//   node test/run.js --grep rotary   only tests whose full name matches
//
// Test files use globals (or `const {describe, it} = require('./run')`):
//   describe(name, fn)  describe.skip(name, fn)  describe.only(name, fn)
//   it(name, fn)        it.skip(name, fn)        it.only(name, fn)
//   before(fn) after(fn) beforeEach(fn) afterEach(fn)   (scoped to the describe)
//   assert                                              (node 'assert' module)
// Test/hook functions:
//   fn()            synchronous, or returns a promise (async function)
//   fn(done)        callback style: call done() / done(err); if fn returns a
//                   promise instead, the promise decides.
// `done` (also bound as `this`) carries done.skip(reason) — marks the test
// skipped and aborts it (in a before hook: skips the whole describe) — and
// done.timeout(ms). Default timeout 10 s (CINEDRIVE_TEST_TIMEOUT overrides).
// Discovery: test/**/*.test.js, packages/**/test/*.test.js, apps/**/test/*.test.js,
// services/**/test/*.test.js (node_modules and dot folders skipped), sorted by path.
// Exit code: 1 if any test or hook failed, else 0.
const fs = require('fs'), path = require('path'), assert = require('assert');

const DEFAULT_TIMEOUT = Number(process.env.CINEDRIVE_TEST_TIMEOUT) || 10000;

function newSuite(name, parent, flags) {
    return { name: name, parent: parent, children: [], before: [], after: [], beforeEach: [], afterEach: [],
        skip: !!(flags && flags.skip) || !!(parent && parent.skip), only: !!(flags && flags.only), file: null };
}
const rootSuite = newSuite('', null);
let current = rootSuite, currentFile = null, anyOnly = false, scheduled = false, running = false;

function describe(name, fn, flags) {
    const s = newSuite(String(name), current, flags);
    s.file = currentFile;
    if (s.only) anyOnly = true;
    current.children.push({ kind: 'suite', suite: s });
    const prev = current;
    current = s;
    try { fn.call(s); } finally { current = prev; }
    schedule();
}
describe.skip = (name, fn) => describe(name, fn, { skip: true });
describe.only = (name, fn) => describe(name, fn, { only: true });

function it(name, fn, flags) {
    const t = { kind: 'test', name: String(name), fn: fn, skip: !fn || !!(flags && flags.skip), only: !!(flags && flags.only), file: currentFile };
    if (t.only) anyOnly = true;
    current.children.push(t);
    schedule();
}
it.skip = (name, fn) => it(name, fn, { skip: true });
it.only = (name, fn) => it(name, fn, { only: true });

function hook(kind) { return fn => { current[kind].push(fn); }; }

function fullName(suite, leaf) {
    const parts = [];
    for (let s = suite; s; s = s.parent) if (s.name) parts.unshift(s.name);
    if (leaf) parts.push(leaf);
    return parts.join(' > ');
}

function hasOnly(node) {
    if (node.kind === 'test') return node.only;
    if (node.suite.only) return true;
    return node.suite.children.some(hasOnly);
}

// Runs fn with a context; resolves {skipped:reason} | undefined, rejects on error/timeout.
function invoke(fn, label) {
    return new Promise((resolve, reject) => {
        let finished = false, timer = null, limit = DEFAULT_TIMEOUT;
        const finish = (err, value) => {
            if (finished) return;
            finished = true;
            if (timer) clearTimeout(timer);
            if (err && err.__skip) resolve({ skipped: err.reason || 'skipped' });
            else if (err) reject(err);
            else resolve(value);
        };
        const arm = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => finish(new Error('timeout after ' + limit + ' ms: ' + label)), limit);
        };
        const ctx = err => finish(err || null);
        ctx.skip = reason => { const e = new Error('skip'); e.__skip = true; e.reason = reason; throw e; };
        ctx.timeout = ms => { limit = ms; arm(); };
        arm();
        try {
            const r = fn.call(ctx, ctx);
            if (r && typeof r.then === 'function') r.then(() => finish(null), finish);
            else if (fn.length === 0) finish(null);
        } catch (e) { finish(e); }
    });
}

const stats = { pass: 0, fail: 0, skip: 0, failures: [] };

function report(ok, name, extra) {
    const mark = ok === true ? 'ok  ' : ok === false ? 'FAIL' : 'skip';
    console.log(mark + ' ' + name + (extra ? ' (' + extra + ')' : ''));
}

async function runHooks(list, label) {
    for (const fn of list) {
        const r = await invoke(fn, label);
        if (r && r.skipped) return r;
    }
    return null;
}

function eachHooks(suite, kind) {
    const chain = [];
    for (let s = suite; s; s = s.parent) chain.unshift(s[kind]);
    if (kind === 'afterEach') chain.reverse();
    return [].concat.apply([], chain);
}

async function runSuite(suite, filterOnly, grep) {
    const filtering = filterOnly && !suite.only;
    const runnable = filtering ? suite.children.filter(hasOnly) : suite.children;
    const active = runnable.length > 0 && !suite.skip;
    let skipReason = suite.skip ? 'skipped' : null;
    if (active && suite.before.length) {
        try {
            const r = await runHooks(suite.before, 'before ' + fullName(suite));
            if (r) skipReason = r.skipped;
        } catch (e) {
            stats.fail++;
            stats.failures.push({ name: 'before hook: ' + fullName(suite), error: e });
            report(false, 'before hook: ' + fullName(suite), e && e.message);
            return;
        }
    }
    for (const child of runnable) {
        if (child.kind === 'suite') {
            if (skipReason) child.suite.skip = true;
            await runSuite(child.suite, filtering, grep);
            continue;
        }
        const name = fullName(suite, child.name);
        if (grep && !grep.test(name)) continue;
        if (child.skip || skipReason) { stats.skip++; report(null, name, skipReason && skipReason !== 'skipped' ? skipReason : ''); continue; }
        let outcome = null, error = null;
        try {
            const pre = await runHooks(eachHooks(suite, 'beforeEach'), 'beforeEach ' + name);
            if (pre) outcome = pre;
            else outcome = await invoke(child.fn, name);
        } catch (e) { error = e; }
        try { await runHooks(eachHooks(suite, 'afterEach'), 'afterEach ' + name); } catch (e) { error = error || e; }
        if (error) { stats.fail++; stats.failures.push({ name: name, error: error }); report(false, name, error && error.message ? error.message.split('\n')[0] : String(error)); }
        else if (outcome && outcome.skipped) { stats.skip++; report(null, name, outcome.skipped); }
        else { stats.pass++; report(true, name); }
    }
    if (active && suite.after.length) {
        try { await runHooks(suite.after, 'after ' + fullName(suite)); } catch (e) {
            stats.fail++;
            stats.failures.push({ name: 'after hook: ' + fullName(suite), error: e });
            report(false, 'after hook: ' + fullName(suite), e && e.message);
        }
    }
}

async function runAll(grep) {
    running = true;
    const started = Date.now();
    await runSuite(rootSuite, anyOnly, grep);
    console.log('');
    for (const f of stats.failures) {
        console.log('--- ' + f.name);
        console.log(f.error && f.error.stack ? f.error.stack : String(f.error));
    }
    console.log('pass ' + stats.pass + ', fail ' + stats.fail + ', skip ' + stats.skip + ' (' + (Date.now() - started) + ' ms, node ' + process.version + ')');
    return stats.fail ? 1 : 0;
}

// When a test file is executed directly (node test/x.test.js) it registers
// tests through require('./run'); run them on the next tick.
function schedule() {
    if (scheduled || running || require.main === module) return;
    scheduled = true;
    setImmediate(() => runAll(null).then(code => { process.exitCode = code; }, fatal));
}

function fatal(e) {
    console.error(e && e.stack || e);
    process.exit(1);
}

process.on('unhandledRejection', e => {
    stats.fail++;
    stats.failures.push({ name: 'unhandled promise rejection', error: e });
});

// All *.test.js under test/, and under any `test` folder inside packages/, apps/, services/.
function discover(root) {
    const out = [];
    function walk(dir, inTest) {
        let names;
        try { names = fs.readdirSync(dir); } catch (e) { return; }
        for (const name of names.sort()) {
            if (name === 'node_modules' || name.charAt(0) === '.') continue;
            const full = path.join(dir, name);
            let st;
            try { st = fs.lstatSync(full); } catch (e) { continue; }
            if (st.isDirectory()) walk(full, inTest || name === 'test');
            else if (st.isFile() && inTest && /\.test\.js$/.test(name)) out.push(full);
        }
    }
    walk(path.join(root, 'test'), true);
    ['packages', 'apps', 'services'].forEach(d => walk(path.join(root, d), false));
    return out;
}

const api = { describe: describe, it: it, before: hook('before'), after: hook('after'),
    beforeEach: hook('beforeEach'), afterEach: hook('afterEach'), assert: assert };
Object.keys(api).forEach(k => { global[k] = api[k]; });
api.discover = discover;
module.exports = api;

if (require.main === module) {
    const args = process.argv.slice(2);
    let grep = null;
    const files = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--grep') grep = new RegExp(args[++i] || '');
        else files.push(args[i]);
    }
    const list = files.length ? files.map(f => path.resolve(f)) : discover(path.resolve(__dirname, '..'));
    for (const file of list) {
        currentFile = file;
        const fileSuite = newSuite(path.relative(path.resolve(__dirname, '..'), file).split(path.sep).join('/'), rootSuite);
        fileSuite.file = file;
        rootSuite.children.push({ kind: 'suite', suite: fileSuite });
        current = fileSuite;
        try { require(file); } catch (e) {
            stats.fail++;
            stats.failures.push({ name: 'load ' + fileSuite.name, error: e });
            report(false, 'load ' + fileSuite.name, e && e.message);
        }
        current = rootSuite;
    }
    runAll(grep).then(code => {
        // Let pending handles finish, but never hang on leaked servers/timers.
        process.exitCode = code;
        setTimeout(() => process.exit(code), 200).unref();
    }, fatal);
}
