#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// Emulator video demo (development only): the kit emulator with the dev patches (dev/emu_patches,
// including 20_video.js) running the DEMO app dev/emu_video_demo/app, while dev/mgvf/fake_writer.js
// writes the synthetic test pattern to <shm dir>/mgu-video-cinedrive-demo at 30 fps.
//
//   node dev/emu_video_demo/run.js [--port 8079] [--no-open] [--no-writer] [-- fake_writer options]
//
// Stages its own workspace .dev/video-demo/ (kit copy, SDK stub, the demo app), so it never touches
// the CINEDRIVE app's .dev/. Open http://localhost:8079/ : the test pattern shows at the op 19 rect,
// under the red "OSD" box; the panel's "Video" section shows seq and fps.
const fs = require('fs'), path = require('path'), cp = require('child_process');
const emu = require('../emu');
const writer = require('../mgvf/fake_writer');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = 'cinedrive_video_demo';
const VIDEO_NAME = 'cinedrive-demo';

function parseArgs(argv) {
    const o = { port: 8079, open: true, writer: true, writerArgs: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') { o.writerArgs = argv.slice(i + 1); break; }
        if (a === '--port') o.port = Number(argv[++i]);
        else if (a === '--no-open') o.open = false;
        else if (a === '--no-writer') o.writer = false;
        else throw new Error('unknown option ' + a + '\nusage: node dev/emu_video_demo/run.js [--port N] [--no-open] [--no-writer] [-- fake_writer options]');
    }
    if (!Number.isInteger(o.port) || o.port < 1024 || o.port > 65535) throw new Error('invalid --port');
    return o;
}

function mkdirp(dir) {
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}
function put(body, target) {
    if (fs.existsSync(target) && fs.readFileSync(target).equals(body)) return;
    fs.writeFileSync(target, body);
}

/** Stages .dev/video-demo (or devDir): patched kit, SDK stub, the demo app. */
function stage(devDir) {
    const o = emu.parseArgs(['--dev-dir', devDir, '--app', APP, '--no-open']);
    mkdirp(devDir);
    const k = emu.stageKit(o);
    const sdk = path.join(devDir, 'oap-sdk');
    mkdirp(sdk);
    ['index.js', 'package.json'].forEach(n => put(fs.readFileSync(path.join(ROOT, 'dev', 'oap-sdk-stub', n)), path.join(sdk, n)));
    const app = path.join(devDir, 'apps', APP);
    mkdirp(app);
    ['app.json', 'main.js'].forEach(n => put(fs.readFileSync(path.join(__dirname, 'app', n)), path.join(app, n)));
    put(fs.readFileSync(path.join(ROOT, 'apps', 'cinedrive', 'icon.png')), path.join(app, 'icon.png'));
    return k;
}

function main() {
    const o = parseArgs(process.argv.slice(2));
    const devDir = path.join(ROOT, '.dev', 'video-demo');
    const k = stage(devDir);
    console.log('emu patches: ' + k.modules.map(m => m.name).join(', '));
    let w = null;
    if (o.writer) {
        const wo = writer.parseArgs(['--name', VIDEO_NAME].concat(o.writerArgs));
        w = writer.start(wo, { log: s => console.log(s) });
    }
    const env = Object.assign({}, process.env, { CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_DEMO_VIDEO_NAME: VIDEO_NAME });
    const child = cp.spawn(process.execPath, [path.join(k.kit, 'tools', 'emu.js'), APP, '--port', String(o.port)], { cwd: devDir, env: env, stdio: 'inherit' });
    const url = 'http://localhost:' + o.port + '/';
    console.log('video demo: ' + url);
    if (o.open) setTimeout(() => {
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? null : 'xdg-open';
        if (opener) cp.spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    }, 1500);
    let stopping = false;
    const stop = code => {
        if (stopping) return;
        stopping = true;
        if (w) w.stop();
        if (child.exitCode === null && child.signalCode === null) { child.once('exit', () => process.exit(code)); child.kill('SIGTERM'); setTimeout(() => process.exit(code), 3000).unref(); }
        else process.exit(code);
    };
    child.on('exit', c => { if (!stopping) { console.log('emu exited (' + c + ')'); stop(c || 0); } });
    process.on('SIGINT', () => stop(0)); process.on('SIGTERM', () => stop(0));
}

module.exports = { parseArgs: parseArgs, stage: stage, APP: APP, VIDEO_NAME: VIDEO_NAME };

if (require.main === module) {
    try { main(); } catch (e) { console.error('video demo: ' + e.message); process.exit(1); }
}
