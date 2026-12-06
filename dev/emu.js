#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// Laptop emulator for the CINEDRIVE app (ARCHITECTURE §10). Never connects to a car.
// Adapted from mgu-lampa dev/emu.js (MIT, ours).
//
//   python3 tools/fetch_kit.py          once: pinned, hash-verified kit in .kit/
//   node dev/emu.js [--port 8077] [--no-open]
//   node dev/emu.js --stage-only [--dev-dir DIR]    (prepare .dev/ and exit)
//   node dev/emu.js --fake-core [--fake-profile demo|empty]   also start dev/fake_core.js + dev/fake_player.js
//               (docs/CORE_API.md §10); the app gets CINEDRIVE_CORE_SOCK / CINEDRIVE_PLAYER_SOCK
//
// It stages an isolated workspace .dev/ (or --dev-dir):
//   kit/        copy of .kit/kit with development-only patches:
//               - emu.js touch routing: an app's explicit touch claim wins over the HMI back
//                 column (as mgu-lampa, ported there from pllanaio/mgu-browser dev/prepare.py, MIT);
//               - emu.js controller: Enter held >= 800 ms turns the push from pb 1 into pb 2
//                 (long press), so long press works like on the car;
//               - then every dev/emu_patches/*.js module, in file-name order. Each exports
//                 apply(stagedKitDir, info) (info: {root, devDir, app}); see dev/emu_patches/README.md.
//               The kit copy is redone whenever the kit commit, the built-in patches or any patch
//               module changes (stamp file .dev/KIT_STAMP), so patch modules always see a clean kit.
//   oap-sdk/    dev/oap-sdk-stub (no BMW code; the emulator never loads the SDK);
//   apps/<id>/  the flat app folder from tools/app_bundle.js: apps/<id>/{app.json,icon.png,*.js}
//               plus the packages/ modules they require (re-synced every 600 ms; the kit emulator
//               rebuilds and restarts the app on a change).
// Then it runs `node .dev/kit/tools/emu.js <id> --port 8077` (cwd .dev) with
//   CINEDRIVE_PLATFORM=emu (Platform Adapter factory, ARCHITECTURE §10.1).
// Keys in the page: mouse = touch, wheel or [ ] = knob, Enter = press (hold = long press),
// arrows = tilt, Backspace = HMI back, H = HMI home.
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const { applyPatch } = require('./lib/kit_patch');
const bundle = require('../tools/app_bundle');

const ROOT = path.resolve(__dirname, '..');
const PATCH_DIR = path.join(__dirname, 'emu_patches');

function parseArgs(argv) {
    const o = { port: 8077, open: true, stageOnly: false, fakeCore: false, fakeProfile: 'demo', devDir: path.join(ROOT, '.dev'), app: 'cinedrive', kitDir: path.join(ROOT, '.kit'), patchDir: PATCH_DIR };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--no-open') o.open = false;
        else if (a === '--stage-only') o.stageOnly = true;
        else if (a === '--fake-core') o.fakeCore = true;
        else if (a === '--fake-profile') o.fakeProfile = String(argv[++i]);
        else if (a === '--port') o.port = Number(argv[++i]);
        else if (a === '--dev-dir') o.devDir = path.resolve(argv[++i]);
        else if (a === '--kit-dir') o.kitDir = path.resolve(argv[++i]);
        else if (a === '--app') o.app = String(argv[++i]);
        else if (a === '--patch-dir') o.patchDir = path.resolve(argv[++i]);
        else throw new Error('unknown option ' + a + '\nusage: node dev/emu.js [--port N] [--no-open] [--stage-only] [--dev-dir DIR] [--kit-dir DIR] [--patch-dir DIR] [--app ID] [--fake-core] [--fake-profile demo|empty]');
    }
    if (!Number.isInteger(o.port) || o.port < 1024 || o.port > 65535) throw new Error('invalid --port');
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(o.app)) throw new Error('invalid --app');
    if (o.fakeProfile !== 'demo' && o.fakeProfile !== 'empty') throw new Error('invalid --fake-profile');
    return o;
}

/* ---------------- small fs helpers (Node 8: no recursive mkdir/rm) ---------------- */
function mkdirp(dir) {
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}
function rmrf(target) {
    let st;
    try { st = fs.lstatSync(target); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(target).forEach(n => rmrf(path.join(target, n))); fs.rmdirSync(target); }
    else fs.unlinkSync(target);
}
function copyTree(src, dst) {
    mkdirp(dst);
    for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name), d = path.join(dst, name), st = fs.lstatSync(s);
        if (st.isSymbolicLink()) throw new Error('symlink in kit tree: ' + s);
        if (st.isDirectory()) copyTree(s, d);
        else if (st.isFile()) { fs.writeFileSync(d, fs.readFileSync(s)); fs.chmodSync(d, st.mode & 0o777); }
    }
}
// Writes only when the bytes differ (the kit emulator watches these folders);
// a dot-prefixed temporary name is ignored by its watcher.
function syncBytes(body, target) {
    if (fs.existsSync(target) && fs.readFileSync(target).equals(body)) return false;
    const temp = path.join(path.dirname(target), '.' + path.basename(target) + '.partial');
    fs.writeFileSync(temp, body);
    fs.renameSync(temp, target);
    return true;
}

/* ---------------- kit staging and patches ---------------- */
function pinnedCommit() {
    const m = /^KIT_COMMIT = '([0-9a-f]{40})'$/m.exec(fs.readFileSync(path.join(ROOT, 'tools', 'fetch_kit.py'), 'utf8'));
    if (!m) throw new Error('tools/fetch_kit.py: KIT_COMMIT not found');
    return m[1];
}
const DEV_PATCHES = [
    {
        file: 'tools/emu.js', what: 'touch claim before the HMI back column',
        original: 'const col = x < BACK_COL.w && y < BACK_COL.h;',
        patched: 'const col = !mine && x < BACK_COL.w && y < BACK_COL.h;'
    },
    {
        file: 'tools/emu.js', what: 'long press: Enter held >= 800 ms -> pb 2',
        original: '    if (m.press !== undefined) Ccu.pb = m.press ? 1 : 0;',
        patched: '    if (m.press !== undefined) { if (!m.press) { clearTimeout(Ccu.hold); Ccu.pb = 0; } else if (!Ccu.pb) { Ccu.pb = 1; ' +
            'Ccu.hold = setTimeout(() => { if (Ccu.pb === 1) { Ccu.pb = 2; ccuSend(); } }, 800); } }   // cinedrive dev: long press'
    }
];

/** dev/emu_patches/*.js, sorted; each must export apply(stagedKitDir, info). */
function patchModules(dir) {
    dir = dir || PATCH_DIR;
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => /\.js$/.test(n) && n.charAt(0) !== '.' && n.charAt(0) !== '_').sort(); } catch (e) { return []; }
    return names.map(n => {
        const file = path.join(dir, n), mod = require(file);
        if (!mod || typeof mod.apply !== 'function') throw new Error('dev/emu_patches/' + n + ' must export apply(stagedKitDir, info)');
        return { name: n, file: file, mod: mod };
    });
}

function kitStamp(commit, modules) {
    const h = crypto.createHash('sha256');
    h.update(commit + '\n' + JSON.stringify(DEV_PATCHES) + '\n');
    h.update(fs.readFileSync(path.join(__dirname, 'lib', 'kit_patch.js')));
    for (const m of modules) { h.update(m.name + '\n'); h.update(fs.readFileSync(m.file)); }
    return h.digest('hex');
}

function stageKit(o) {
    const commit = pinnedCommit(), marker = path.join(o.kitDir, 'KIT_COMMIT');
    if (!fs.existsSync(marker) || fs.readFileSync(marker, 'utf8').trim() !== commit || !fs.existsSync(path.join(o.kitDir, 'kit', 'tools', 'emu.js')))
        throw new Error('no verified kit in ' + o.kitDir + ': run  python3 tools/fetch_kit.py');
    const modules = patchModules(o.patchDir), stamp = kitStamp(commit, modules);
    const kit = path.join(o.devDir, 'kit'), stampFile = path.join(o.devDir, 'KIT_STAMP');
    if (fs.existsSync(kit) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8').trim() === stamp) return { kit: kit, fresh: false, modules: modules };
    rmrf(stampFile);
    rmrf(kit);
    copyTree(path.join(o.kitDir, 'kit'), kit);
    fs.writeFileSync(path.join(o.devDir, 'LICENSE.idrive7-apps'), fs.readFileSync(path.join(o.kitDir, 'LICENSE')));
    DEV_PATCHES.forEach(p => applyPatch(kit, p));
    const info = { root: ROOT, devDir: o.devDir, app: o.app };
    for (const m of modules) {
        try { m.mod.apply(kit, info); } catch (e) { throw new Error('dev/emu_patches/' + m.name + ': ' + e.message); }
    }
    fs.writeFileSync(stampFile, stamp + '\n');
    return { kit: kit, fresh: true, modules: modules };
}

function stageSdk(o) {
    const sdk = path.join(o.devDir, 'oap-sdk');
    mkdirp(sdk);
    for (const name of ['index.js', 'package.json']) syncBytes(fs.readFileSync(path.join(__dirname, 'oap-sdk-stub', name)), path.join(sdk, name));
}

function stageApp(o) {
    const target = path.join(o.devDir, 'apps', o.app), map = bundle.collect(o.app, { root: ROOT });
    mkdirp(target);
    let changed = false;
    for (const name of Object.keys(map)) if (syncBytes(map[name].body, path.join(target, name))) changed = true;
    for (const name of fs.readdirSync(target)) {
        if (!map[name] && name.charAt(0) !== '.') { rmrf(path.join(target, name)); changed = true; }
    }
    return changed;
}

function stage(o) {
    mkdirp(o.devDir);
    const k = stageKit(o);
    stageSdk(o); stageApp(o);
    // The kit emulator lists every apps/* folder: keep only ours.
    for (const name of fs.readdirSync(path.join(o.devDir, 'apps'))) if (name !== o.app) rmrf(path.join(o.devDir, 'apps', name));
    return k;
}

/* ---------------- run ---------------- */
function main() {
    const o = parseArgs(process.argv.slice(2));
    const k = stage(o);
    const stamp = () => new Date().toTimeString().slice(0, 8);
    if (k.modules.length) console.log('emu patches: ' + k.modules.map(m => m.name).join(', ') + (k.fresh ? ' (applied to a fresh kit copy)' : ' (kit copy unchanged)'));
    if (o.stageOnly) { console.log('staged ' + o.devDir + ' (app ' + o.app + ')'); return; }
    const fake = o.fakeCore ? require('./lib/fake_stack').startFakeStack({ port: o.port, profile: o.fakeProfile, log: l => console.log('[' + stamp() + '] ' + l) }) : null;
    const env = Object.assign({}, process.env, { CINEDRIVE_PLATFORM: 'emu' }, fake ? fake.env : {});
    const pipe = (label, stream) => {
        let rest = '';
        stream.on('data', d => { const lines = (rest + d).split('\n'); rest = lines.pop(); lines.forEach(l => console.log('[' + stamp() + '] ' + label + ': ' + l)); });
    };
    let stopping = false;
    const child = cp.spawn(process.execPath, [path.join(k.kit, 'tools', 'emu.js'), o.app, '--port', String(o.port)], { cwd: o.devDir, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    pipe('emu', child.stdout); pipe('emu', child.stderr);
    child.on('exit', (code, signal) => { console.log('[' + stamp() + '] emu exited (' + (signal || code) + ')'); if (!stopping) shutdown(code || 0); });
    const timer = setInterval(() => {
        try { stageApp(o); } catch (e) { console.log('[' + stamp() + '] sync: ' + e.message); }
    }, 600);
    const url = 'http://localhost:' + o.port + '/?panel=bottom';
    console.log('CINEDRIVE emulator: ' + url);
    if (o.open) setTimeout(() => {
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? null : 'xdg-open';
        if (opener) cp.spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    }, 1500);
    function shutdown(code) {
        if (stopping) return;
        stopping = true; clearInterval(timer);
        if (fake) fake.stop();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        setTimeout(() => process.exit(code || 0), 3000).unref();
        if (child.exitCode !== null || child.signalCode !== null) process.exit(code || 0);
        else child.once('exit', () => process.exit(code || 0));
    }
    process.on('SIGINT', () => shutdown(0)); process.on('SIGTERM', () => shutdown(0));
}

module.exports = { parseArgs: parseArgs, stage: stage, stageKit: stageKit, patchModules: patchModules, DEV_PATCHES: DEV_PATCHES };

if (require.main === module) {
    try { main(); } catch (e) { console.error('emu: ' + e.message); process.exit(1); }
}
