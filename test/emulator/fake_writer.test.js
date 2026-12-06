// SPDX-License-Identifier: MIT
'use strict';
// dev/mgvf/pattern.js and dev/mgvf/fake_writer.js (the FAKE test-pattern video source).
const fs = require('fs'), path = require('path'), assert = require('assert');
const { describe, it, before, after } = require('../run');
const tmp = require('../lib/tmp');
const mgvf = require('../../dev/mgvf/mgvf');
const yuv = require('../../dev/mgvf/yuv');
const pattern = require('../../dev/mgvf/pattern');
const writer = require('../../dev/mgvf/fake_writer');

describe('pattern: synthetic test frames', () => {
    [[1280, 720, 1, 0], [640, 360, 0, 1], [320, 240, 1, 1], [96, 64, 0, 0]].forEach(c => {
        it(c[0] + 'x' + c[1] + ' ' + (c[2] ? 'BT.709' : 'BT.601') + ' ' + (c[3] ? 'full' : 'limited') + ': counter and bars read back', () => {
            const p = new pattern.Pattern(c[0], c[1], c[2], c[3]);
            [0, 1, 29, 12345, 0xfffffffe].forEach(n => {
                const f = p.frame(n);
                assert.strictEqual(f.length, mgvf.frameSize(c[0], c[1]));
                const rgba = yuv.i420ToRgba(f, c[0], c[1], c[2], c[3]), s = pattern.rgbaSampler(rgba, c[0], c[1]);
                assert.strictEqual(pattern.decodeCounter(s), n);
                for (let i = 0; i < 7; i++) {
                    const b = pattern.barProbe(i), got = s(b.u, b.v);
                    for (let k = 0; k < 3; k++) assert.ok(Math.abs(got[k] - b.rgb[k]) <= 3, 'bar ' + i + ': ' + got);
                }
            });
        });
    });
    it('the moving box moves', () => {
        const p = new pattern.Pattern(320, 180, 1, 0);
        const a = p.frame(1), b = p.frame(2), row = Math.round(180 * 0.7) * 320;
        assert.ok(!a.slice(row, row + 320).equals(b.slice(row, row + 320)));
    });
});

describe('fake_writer', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cinedrive-fakewriter-'); });
    after(() => tmp.rmrf(dir));

    it('parses options with empty-safe defaults', () => {
        const o = writer.parseArgs([], { CINEDRIVE_SHM_DIR: dir });
        assert.deepStrictEqual([o.name, o.dir, o.w, o.h, o.fps, o.nslot, o.matrix, o.range, o.frames], ['cinedrive', dir, 1280, 720, 30, 3, 1, 0, 0]);
        const p = writer.parseArgs(['--name', 'x.y', '--size', '640x360', '--fps', '25', '--slots', '4', '--matrix', 'bt601', '--range', 'full', '--frames', '5'], {});
        assert.deepStrictEqual([p.name, p.w, p.h, p.fps, p.nslot, p.matrix, p.range, p.frames], ['x.y', 640, 360, 25, 4, 0, 1, 5]);
    });
    it('refuses bad options', () => {
        [['--name', '.x'], ['--size', '641x360'], ['--size', '8x8'], ['--slots', '5'], ['--fps', '0'], ['--matrix', 'bt2020'], ['--bogus']].forEach(a => {
            assert.throws(() => writer.parseArgs(a, {}), Error, a.join(' '));
        });
    });
    it('writes N frames at the given rate into <dir>/mgu-video-<name>', function () {
        this.timeout(5000);
        const o = writer.parseArgs(['--dir', dir, '--name', 'test-demo', '--size', '64x32', '--fps', '100', '--frames', '5', '--start', '40'], {});
        const seen = [], h = writer.start(o, { onFrame: n => seen.push(n) });
        assert.strictEqual(h.file, path.join(dir, 'mgu-video-test-demo'));
        return h.done.then(n => {
            assert.strictEqual(n, 5);
            assert.deepStrictEqual(seen, [40, 41, 42, 43, 44]);
            const fd = fs.openSync(h.file, 'r'), r = mgvf.readNewest(fd, null);
            fs.closeSync(fd);
            assert.strictEqual(r.status, 'frame');
            assert.deepStrictEqual([r.header.w, r.header.h, r.header.seq, r.header.nslot, r.header.matrix, r.header.range], [64, 32, 5, 3, 1, 0]);
            const rgba = yuv.i420ToRgba(r.frame, 64, 32, 1, 0);
            assert.strictEqual(pattern.decodeCounter(pattern.rgbaSampler(rgba, 64, 32)), 44);
        });
    });
});
