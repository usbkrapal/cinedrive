// SPDX-License-Identifier: MIT
'use strict';
// Desk benchmark of Core's JPEG path (packages/images): decode time, longest event-loop block and
// peak memory for the progressive FIXTUREs (500 px poster, 1280 px backdrop), the baseline poster
// fixture, and any JPEG given.
//
//   node --expose-gc dev/jpeg_bench.js [--runs N] [--slice MS] [file.jpg ...]
//
// For each picture: decodeJpegAsync (sliced like Core, default 8 ms) then the resize into a 1024 px
// box (`contain`, resizeSteps, sliced). A setImmediate probe runs next to it: the longest gap between
// two probe turns is the longest time the event loop was blocked (what Core's IPC and the film relay
// would wait). Memory: peak of rss and heapUsed + external sampled at every probe turn, minus the
// value right before the run (after a GC when --expose-gc is given); samples are taken only between
// slices and the GC runs when it likes, so these deltas can miss short peaks. "alloc" is the exact sum
// of the large arrays the decoder and resize keep at once in the worst case (input + coefficients
// (progressive only) + sample planes + RGBA + resized RGBA), worked out from the file's SOF header.
// On Linux (Docker) each picture is also decoded once in a fresh child process that reports the growth
// of its peak resident set (VmHWM in /proc/self/status) over the decode: "hwm +".
// Total = median of N runs.
// Numbers are from the machine it runs on; nothing here says how fast the car is.

const fs = require('fs'), path = require('path'), childProcess = require('child_process');
const J = require('../packages/images/jpeg_decoder');
const R = require('../packages/images/image_resize');
const { runSliced } = require('../packages/images/slice_runner');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_FILES = ['fixtures/images/fixture_prog_poster_500x750.jpg', 'fixtures/images/fixture_prog_backdrop_1280x720.jpg',
    'fixtures/images/fixture_poster_300x450.jpg'].map(f => path.join(ROOT, f));

function args(argv) {
    const o = { runs: 5, slice: 8, files: [] };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--runs') o.runs = Math.max(1, Number(argv[++i]) || 5);
        else if (argv[i] === '--slice') o.slice = Math.max(1, Number(argv[++i]) || 8);
        else o.files.push(path.resolve(argv[i]));
    }
    if (!o.files.length) o.files = DEFAULT_FILES;
    return o;
}

const ms = t => t[0] * 1e3 + t[1] / 1e6;

/** Worst-case bytes of the big arrays at once (see the header), from the SOF segment. */
function allocBound(buf, outW, outH) {
    for (let p = 2; p + 9 < buf.length;) {
        const m = buf[p + 1], len = buf.readUInt16BE(p + 2);
        if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
            const h = buf.readUInt16BE(p + 5), w = buf.readUInt16BE(p + 7), nc = buf[p + 9], comps = [];
            for (let i = 0; i < nc; i++) comps.push({ h: buf[p + 11 + i * 3] >> 4, v: buf[p + 11 + i * 3] & 15 });
            const hmax = Math.max.apply(null, comps.map(c => c.h)), vmax = Math.max.apply(null, comps.map(c => c.v));
            const mx = Math.ceil(w / (8 * hmax)), my = Math.ceil(h / (8 * vmax));
            const samples = comps.reduce((a, c) => a + mx * c.h * 8 * my * c.v * 8, 0);
            return buf.length + (m === 0xc2 ? samples * 2 : 0) + samples + w * h * 4 + outW * outH * 4;
        }
        p += 2 + len;
    }
    return 0;
}
const MB = n => (n / 1048576).toFixed(1);

async function once(buf, slice) {
    if (global.gc) global.gc();
    const m0 = process.memoryUsage();
    const base = { rss: m0.rss, js: m0.heapUsed + m0.external };
    const peak = { rss: 0, js: 0 };
    let running = true, longest = 0, turns = 0, last = process.hrtime();
    const sample = () => {
        const m = process.memoryUsage();
        peak.rss = Math.max(peak.rss, m.rss - base.rss);
        peak.js = Math.max(peak.js, m.heapUsed + m.external - base.js);
    };
    const probe = () => {
        const gap = ms(process.hrtime(last));
        longest = Math.max(longest, gap);
        turns++;
        sample();
        last = process.hrtime();
        if (running) setImmediate(probe);
    };
    setImmediate(probe);
    const t0 = process.hrtime();
    const img = await J.decodeJpegAsync(buf, { sliceMs: slice });
    const tDecode = ms(process.hrtime(t0));
    const g = R.geometry(img.w, img.h, { fit: 'contain', w: 1024, h: 1024, maxSide: 1024 });
    await runSliced(R.resizeSteps(img.rgba, img.w, img.h, g.crop, g.dw, g.dh), { sliceMs: slice });
    const tAll = ms(process.hrtime(t0));
    sample();
    running = false;
    await new Promise(r => setImmediate(r));
    return { w: img.w, h: img.h, tDecode: tDecode, tAll: tAll, longest: longest, turns: turns, rss: peak.rss, js: peak.js, alloc: allocBound(buf, g.dw, g.dh) };
}

function hwmKb() {
    try { const m = /VmHWM:\s+(\d+) kB/.exec(fs.readFileSync('/proc/self/status', 'latin1')); return m ? Number(m[1]) : -1; } catch (e) { return -1; }
}

/** Child mode: one decode + resize, prints the VmHWM growth in kB. */
async function one(file) {
    const buf = fs.readFileSync(file);
    if (global.gc) global.gc();
    const before = hwmKb();
    const img = await J.decodeJpegAsync(buf, { sliceMs: 8 });
    const g = R.geometry(img.w, img.h, { fit: 'contain', w: 1024, h: 1024, maxSide: 1024 });
    await runSliced(R.resizeSteps(img.rgba, img.w, img.h, g.crop, g.dw, g.dh), { sliceMs: 8 });
    process.stdout.write(String(hwmKb() - before));
}

async function main() {
    if (process.argv[2] === '--one') return one(process.argv[3]);
    const o = args(process.argv.slice(2));
    const linux = hwmKb() >= 0;
    const median = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
    const max = a => Math.max.apply(null, a);
    console.log('node ' + process.version + ' ' + process.arch + (global.gc ? '' : ' (no --expose-gc: memory deltas are noisy)') + ', slice ' + o.slice + ' ms, ' + o.runs + ' runs');
    for (const f of o.files) {
        const buf = fs.readFileSync(f), info = J.jpegInfo(buf);
        await once(buf, o.slice);                       // warm-up (JIT)
        const r = [];
        for (let i = 0; i < o.runs; i++) r.push(await once(buf, o.slice));
        let hwm = '';
        if (linux) {
            const kb = Number(childProcess.execFileSync(process.execPath, ['--expose-gc', __filename, '--one', f], { encoding: 'latin1' }));
            hwm = ' | hwm +' + (kb / 1024).toFixed(1) + ' MB';
        }
        console.log([path.basename(f), info ? info.w + 'x' + info.h : '?', info && info.progressive ? 'progressive' : 'baseline', (buf.length / 1024).toFixed(0) + ' KiB',
            'decode ' + median(r.map(x => x.tDecode)).toFixed(0) + ' ms', '+resize ' + median(r.map(x => x.tAll)).toFixed(0) + ' ms',
            'longest block ' + max(r.map(x => x.longest)).toFixed(1) + ' ms', 'turns ' + median(r.map(x => x.turns)),
            'peak rss +' + MB(max(r.map(x => x.rss))) + ' MB', 'heap+ext +' + MB(max(r.map(x => x.js))) + ' MB', 'alloc ≤ ' + MB(r[0].alloc) + ' MB'].join(' | ') + hwm);
    }
}

main().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
