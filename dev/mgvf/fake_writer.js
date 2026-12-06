#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// FAKE video source for demos and tests: writes a moving synthetic test pattern (dev/mgvf/pattern.js:
// colour bars, moving box, frame counter) as an MGVF file, the way a player would. No media, no network.
//
//   node dev/mgvf/fake_writer.js [--name cinedrive] [--dir DIR] [--size 1280x720] [--fps 30]
//                                [--slots 3] [--matrix bt709|bt601] [--range limited|full]
//                                [--frames N] [--start N] [--quiet]
//
// The file is <dir>/mgu-video-<name>, standing in for /dev/shm/mgu-video-<name> on the car;
// <dir> defaults to $CINEDRIVE_SHM_DIR, else <repo>/.dev/shm (the emulator maps the same way).
// --frames 0 (default) runs until Ctrl-C. The file stays after exit (the renderer keeps the last frame).
const fs = require('fs'), path = require('path');
const mgvf = require('./mgvf');
const { Pattern } = require('./pattern');

function usage() {
    return 'usage: node dev/mgvf/fake_writer.js [--name NAME] [--dir DIR] [--size WxH] [--fps N] [--slots 1..4] ' +
        '[--matrix bt709|bt601] [--range limited|full] [--frames N] [--start N] [--quiet]';
}

/** @param {string[]} argv @param {Object<string,string>} [env] */
function parseArgs(argv, env) {
    const o = { name: 'cinedrive', dir: mgvf.defaultShmDir(env), w: 1280, h: 720, fps: 30, nslot: 3, matrix: 1, range: 0, frames: 0, start: 0, quiet: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], v = () => { if (i + 1 >= argv.length) throw new Error(a + ' needs a value\n' + usage()); return argv[++i]; };
        if (a === '--name') o.name = v();
        else if (a === '--dir') o.dir = path.resolve(v());
        else if (a === '--size') { const m = /^(\d+)x(\d+)$/.exec(v()); if (!m) throw new Error('--size WxH'); o.w = Number(m[1]); o.h = Number(m[2]); }
        else if (a === '--fps') o.fps = Number(v());
        else if (a === '--slots') o.nslot = Number(v());
        else if (a === '--matrix') { const m = v(); if (m !== 'bt709' && m !== 'bt601') throw new Error('--matrix bt709|bt601'); o.matrix = m === 'bt709' ? 1 : 0; }
        else if (a === '--range') { const r = v(); if (r !== 'limited' && r !== 'full') throw new Error('--range limited|full'); o.range = r === 'full' ? 1 : 0; }
        else if (a === '--frames') o.frames = Number(v());
        else if (a === '--start') o.start = Number(v());
        else if (a === '--quiet') o.quiet = true;
        else throw new Error('unknown option ' + a + '\n' + usage());
    }
    const ne = mgvf.nameError(o.name);
    if (ne) throw new Error('--name: ' + ne);
    if (!(o.w % 2 === 0 && o.h % 2 === 0 && o.w >= 16 && o.h >= 16 && o.w <= 2048 && o.h <= 2048)) throw new Error('--size: even, 16..2048');
    if (!(o.fps > 0 && o.fps <= 240)) throw new Error('--fps: 1..240');
    if (!(Number.isInteger(o.nslot) && o.nslot >= 1 && o.nslot <= 4)) throw new Error('--slots: 1..4');
    if (!(Number.isInteger(o.frames) && o.frames >= 0)) throw new Error('--frames: >= 0');
    if (!(Number.isInteger(o.start) && o.start >= 0)) throw new Error('--start: >= 0');
    return o;
}

function mkdirp(dir) {
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

/**
 * Starts writing. Returns a handle; frames are paced by wall clock (no drift accumulation).
 * @param {ReturnType<typeof parseArgs>} o
 * @param {{log?: function(string): void, onFrame?: function(number): void}} [hooks]
 * @returns {{file: string, stop: function(): void, done: Promise<number>}}
 */
function start(o, hooks) {
    hooks = hooks || {};
    const log = hooks.log || (() => {});
    mkdirp(o.dir);
    const file = path.join(o.dir, mgvf.FILE_PREFIX + o.name);
    const writer = new mgvf.Writer(file, { w: o.w, h: o.h, nslot: o.nslot, matrix: o.matrix, range: o.range });
    const pat = new Pattern(o.w, o.h, o.matrix, o.range), buf = Buffer.alloc(writer.frameSize);
    const t0 = Date.now(), period = 1000 / o.fps;
    let n = 0, timer = null, stopped = false, lastLog = t0, lastN = 0, resolve;
    const done = new Promise(r => { resolve = r; });
    log('fake_writer: ' + file + ' ' + o.w + 'x' + o.h + ' @' + o.fps + ' fps, ' + o.nslot + ' slots, ' + (o.matrix ? 'BT.709' : 'BT.601') + ' ' + (o.range ? 'full' : 'limited'));
    function stop() {
        if (stopped) return;
        stopped = true;
        if (timer) clearTimeout(timer);
        writer.close();
        resolve(n);
    }
    function step() {
        timer = null;
        if (stopped) return;
        const counter = (o.start + n) >>> 0;
        writer.write(pat.frame(counter, buf));
        n++;
        if (hooks.onFrame) hooks.onFrame(counter);
        const now = Date.now();
        if (now - lastLog >= 1000) { log('fake_writer: frame ' + counter + ' (' + Math.round((n - lastN) * 1000 / (now - lastLog)) + ' fps)'); lastLog = now; lastN = n; }
        if (o.frames && n >= o.frames) { stop(); return; }
        timer = setTimeout(step, Math.max(0, t0 + n * period - Date.now()));
    }
    step();
    return { file: file, stop: stop, done: done };
}

module.exports = { parseArgs: parseArgs, start: start };

if (require.main === module) {
    let o;
    try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error('fake_writer: ' + e.message); process.exit(2); }
    const h = start(o, { log: o.quiet ? null : s => console.log(s) });
    process.on('SIGINT', h.stop); process.on('SIGTERM', h.stop);
    h.done.then(n => { if (!o.quiet) console.log('fake_writer: wrote ' + n + ' frames to ' + h.file); });
}
