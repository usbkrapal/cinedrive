#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// MGVF inspection tool (development only).
//
//   node dev/mgvf/cli.js info FILE             header, validity, file size check
//   node dev/mgvf/cli.js dump FILE OUT.ppm     newest frame as RGB PPM (P6), converted with its matrix/range
//   node dev/mgvf/cli.js counter FILE          the fake_writer pattern's frame counter in the newest frame
//   node dev/mgvf/cli.js path NAME             the host file for /dev/shm/mgu-video-NAME ($CINEDRIVE_SHM_DIR)
const fs = require('fs');
const mgvf = require('./mgvf');
const yuv = require('./yuv');
const pattern = require('./pattern');

function readFile(file) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { return mgvf.readNewest(fd, null); } finally { fs.closeSync(fd); }
}

function main(argv) {
    const cmd = argv[0];
    if (cmd === 'info' && argv[1]) {
        const r = readFile(argv[1]), hd = r.header;
        if (hd) console.log(JSON.stringify({ w: hd.w, h: hd.h, seq: hd.seq, slot: hd.slot, nslot: hd.nslot, matrix: hd.matrix ? 'BT.709' : 'BT.601', range: hd.range ? 'full' : 'limited' }));
        console.log(r.status + (r.error ? ': ' + r.error : '') + (r.warnings && r.warnings.length ? ' (' + r.warnings.join('; ') + ')' : ''));
        return r.status === 'invalid' ? 1 : 0;
    }
    if ((cmd === 'dump' || cmd === 'counter') && argv[1] && (cmd === 'counter' || argv[2])) {
        const r = readFile(argv[1]);
        if (r.status !== 'frame') { console.error(r.status + (r.error ? ': ' + r.error : '')); return 1; }
        const hd = r.header, rgba = yuv.i420ToRgba(r.frame, hd.w, hd.h, hd.matrix, hd.range);
        if (cmd === 'counter') { console.log(pattern.decodeCounter(pattern.rgbaSampler(rgba, hd.w, hd.h))); return 0; }
        const head = Buffer.from('P6\n' + hd.w + ' ' + hd.h + '\n255\n'), rgb = Buffer.alloc(hd.w * hd.h * 3);
        for (let i = 0, o = 0; i < rgb.length; i += 3, o += 4) { rgb[i] = rgba[o]; rgb[i + 1] = rgba[o + 1]; rgb[i + 2] = rgba[o + 2]; }
        fs.writeFileSync(argv[2], Buffer.concat([head, rgb]));
        console.log('wrote ' + argv[2] + ' (' + hd.w + 'x' + hd.h + ', seq ' + hd.seq + ')');
        return 0;
    }
    if (cmd === 'path' && argv[1]) {
        const m = mgvf.mapPath(mgvf.SHM_PREFIX + argv[1], mgvf.defaultShmDir());
        if (!m.ok) { console.error(m.error); return 1; }
        console.log(m.file);
        return 0;
    }
    console.error('usage: node dev/mgvf/cli.js info FILE | dump FILE OUT.ppm | counter FILE | path NAME');
    return 2;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main: main };
