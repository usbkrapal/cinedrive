// SPDX-License-Identifier: MIT
'use strict';
// dev/mgvf/mgvf.js: header parse/validate edge cases, path and name rules, VIDEO messages,
// the writer's slot/seq protocol and the renderer-style reader.
const fs = require('fs'), path = require('path'), assert = require('assert');
const { describe, it, before, after } = require('../run');
const tmp = require('../lib/tmp');
const mgvf = require('../../dev/mgvf/mgvf');

/** a raw 64-byte header from 16 words */
function raw(words) {
    const b = Buffer.alloc(64);
    words.forEach((w, i) => b.writeUInt32LE(w >>> 0, i * 4));
    return b;
}
const GOOD = [0x4656474d, 1, 64, 32, 5, 1, 3, 1, 0];

describe('mgvf: header', () => {
    it('parses a valid header', () => {
        const p = mgvf.parseHeader(raw(GOOD));
        assert.strictEqual(p.ok, true, p.error);
        assert.deepStrictEqual([p.header.w, p.header.h, p.header.seq, p.header.slot, p.header.nslot, p.header.matrix, p.header.range], [64, 32, 5, 1, 3, 1, 0]);
        assert.deepStrictEqual(p.warnings, []);
    });
    it('magic is "MGVF" in little endian', () => {
        assert.strictEqual(raw(GOOD).slice(0, 4).toString('ascii'), 'MGVF');
    });
    const bad = [
        ['short buffer', null, /short header/],
        ['bad magic', [0x4d475646].concat(GOOD.slice(1)), /magic/],
        ['version 2', [GOOD[0], 2].concat(GOOD.slice(2)), /version/],
        ['odd width', [GOOD[0], 1, 63, 32, 5, 1, 3, 1, 0], /size/],
        ['odd height', [GOOD[0], 1, 64, 33, 5, 1, 3, 1, 0], /size/],
        ['width 14', [GOOD[0], 1, 14, 32, 5, 1, 3, 1, 0], /size/],
        ['height 2050', [GOOD[0], 1, 64, 2050, 5, 1, 3, 1, 0], /size/],
        ['width 0', [GOOD[0], 1, 0, 32, 5, 1, 3, 1, 0], /size/],
        ['nslot 0', [GOOD[0], 1, 64, 32, 5, 0, 0, 1, 0], /nslot/],
        ['nslot 5', [GOOD[0], 1, 64, 32, 5, 1, 5, 1, 0], /nslot/],
        ['slot == nslot', [GOOD[0], 1, 64, 32, 5, 3, 3, 1, 0], /slot 3 out of range/],
        ['matrix 2', [GOOD[0], 1, 64, 32, 5, 1, 3, 2, 0], /matrix/],
        ['range 2', [GOOD[0], 1, 64, 32, 5, 1, 3, 1, 2], /range/]
    ];
    bad.forEach(c => it('rejects ' + c[0], () => {
        const p = mgvf.parseHeader(c[1] ? raw(c[1]) : Buffer.alloc(63));
        assert.strictEqual(p.ok, false);
        assert.ok(c[2].test(p.error), p.error);
    }));
    it('accepts the bounds 16 and 2048, nslot 1 and 4', () => {
        assert.ok(mgvf.parseHeader(raw([GOOD[0], 1, 16, 16, 0, 0, 1, 0, 0])).ok);
        assert.ok(mgvf.parseHeader(raw([GOOD[0], 1, 2048, 2048, 0, 3, 4, 1, 1])).ok);
    });
    it('warns (does not fail) on non-zero reserved words', () => {
        const w = GOOD.slice(); w[12] = 7;
        const p = mgvf.parseHeader(raw(w));
        assert.strictEqual(p.ok, true);
        assert.strictEqual(p.warnings.length, 1);
    });
    it('encodeHeader round-trips and refuses invalid values', () => {
        const b = mgvf.encodeHeader({ w: 320, h: 180, seq: 0xffffffff, slot: 2, nslot: 4, matrix: 0, range: 1 });
        const p = mgvf.parseHeader(b);
        assert.strictEqual(p.header.seq, 0xffffffff);
        assert.strictEqual(p.header.range, 1);
        assert.throws(() => mgvf.encodeHeader({ w: 321, h: 180, nslot: 1 }), /size/);
        assert.throws(() => mgvf.encodeHeader({ w: 320, h: 180, nslot: 2, slot: 2 }), /slot/);
    });
    it('sizes: I420 frame and file', () => {
        assert.strictEqual(mgvf.frameSize(1280, 720), 1382400);
        assert.strictEqual(mgvf.fileSize({ w: 1280, h: 720, nslot: 3 }), 64 + 3 * 1382400);
        assert.strictEqual(mgvf.slotOffset({ w: 16, h: 16, nslot: 3 }, 2), 64 + 2 * 384);
    });
});

describe('mgvf: names and paths', () => {
    it('accepts the renderer name rules', () => {
        ['cinedrive', 'a', 'A-b_c.9', 'x'.repeat(64), 'a.'].forEach(n => assert.strictEqual(mgvf.nameError(n), null, n));
    });
    it('rejects bad names', () => {
        ['', '.hidden', 'x'.repeat(65), 'a/b', 'a b', 'ü', '..', 'a\u0000b'].forEach(n => assert.notStrictEqual(mgvf.nameError(n), null, JSON.stringify(n)));
    });
    it('maps /dev/shm/mgu-video-<name> to the host dir', () => {
        const m = mgvf.mapPath('/dev/shm/mgu-video-cinedrive', '/tmp/x');
        assert.deepStrictEqual(m, { ok: true, error: null, name: 'cinedrive', file: path.join('/tmp/x', 'mgu-video-cinedrive') });
    });
    it('refuses other paths and traversal', () => {
        ['/dev/shm/other', '/tmp/mgu-video-a', '/dev/shm/mgu-video-', '/dev/shm/mgu-video-../etc', '/dev/shm/mgu-video-a/b', 'dev/shm/mgu-video-a'].forEach(p => {
            assert.strictEqual(mgvf.mapPath(p, '/tmp/x').ok, false, p);
        });
    });
    it('default host dir: CINEDRIVE_SHM_DIR, else <repo>/.dev/shm', () => {
        assert.strictEqual(mgvf.defaultShmDir({ CINEDRIVE_SHM_DIR: '/tmp/shmx' }), path.resolve('/tmp/shmx'));
        assert.strictEqual(mgvf.defaultShmDir({}), path.resolve(__dirname, '..', '..', '.dev', 'shm'));
    });
});

describe('mgvf: VIDEO / DROP_VIDEO messages', () => {
    it('encodes VIDEO with a NUL-padded path and parses it back', () => {
        const m = mgvf.encodeVideoMessage(3, '/dev/shm/mgu-video-abc');
        assert.strictEqual(m.readUInt32LE(0), 13);
        assert.strictEqual(m.readUInt32LE(4), m.length - 8);
        assert.strictEqual((m.length - 8) % 4, 0);
        assert.deepStrictEqual(mgvf.parseVideoMessage(m.slice(8)), { id: 3, path: '/dev/shm/mgu-video-abc' });
    });
    it('parses a path without NUL and refuses a short payload', () => {
        const p = Buffer.concat([Buffer.from([7, 0, 0, 0]), Buffer.from('/dev/shm/mgu-video-q')]);
        assert.deepStrictEqual(mgvf.parseVideoMessage(p), { id: 7, path: '/dev/shm/mgu-video-q' });
        assert.strictEqual(mgvf.parseVideoMessage(Buffer.alloc(4)), null);
    });
    it('encodes DROP_VIDEO', () => {
        const m = mgvf.encodeDropVideoMessage(9);
        assert.deepStrictEqual([m.readUInt32LE(0), m.readUInt32LE(4), m.readUInt32LE(8)], [14, 4, 9]);
    });
});

describe('mgvf: writer slot/seq protocol and reader', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cinedrive-mgvf-'); });
    after(() => tmp.rmrf(dir));
    const frameOf = (w, h, v) => Buffer.alloc(mgvf.frameSize(w, h), v);
    const header = file => mgvf.parseHeader(fs.readFileSync(file).slice(0, 64)).header;

    it('starts with seq 0 (nothing to show) and the full file size', () => {
        const file = path.join(dir, 'a'), w = new mgvf.Writer(file, { w: 16, h: 16, nslot: 3, matrix: 1 });
        assert.strictEqual(fs.statSync(file).size, 64 + 3 * 384);
        const hd = header(file);
        assert.deepStrictEqual([hd.seq, hd.slot, hd.nslot, hd.matrix], [0, 2, 3, 1]);
        const fd = fs.openSync(file, 'r');
        assert.strictEqual(mgvf.readNewest(fd, null).status, 'empty');
        fs.closeSync(fd); w.close();
    });
    it('fills slot (slot+1) % nslot, then slot, then seq+1; the reader gets the newest slot', () => {
        const file = path.join(dir, 'b'), w = new mgvf.Writer(file, { w: 16, h: 16, nslot: 3 }), fd = fs.openSync(file, 'r');
        const slots = [];
        for (let i = 1; i <= 7; i++) {
            const r = w.write(frameOf(16, 16, i));
            slots.push(r.slot);
            const got = mgvf.readNewest(fd, null);
            assert.strictEqual(got.status, 'frame');
            assert.strictEqual(got.header.seq, i);
            assert.strictEqual(got.header.slot, r.slot);
            assert.strictEqual(got.frame[0], i);
            assert.strictEqual(got.frame[got.frame.length - 1], i);
        }
        assert.deepStrictEqual(slots, [0, 1, 2, 0, 1, 2, 0]);
        // the two older slots still hold the two frames before (with 3 slots the writer is 2 frames away)
        const all = fs.readFileSync(file);
        assert.deepStrictEqual([all[64], all[64 + 384], all[64 + 768]], [7, 5, 6]);
        fs.closeSync(fd); w.close();
    });
    it('reader: unchanged when seq did not move', () => {
        const file = path.join(dir, 'c'), w = new mgvf.Writer(file, { w: 16, h: 16, nslot: 1 }), fd = fs.openSync(file, 'r');
        w.write(frameOf(16, 16, 1));
        assert.strictEqual(mgvf.readNewest(fd, 1).status, 'unchanged');
        w.write(frameOf(16, 16, 2));
        const r = mgvf.readNewest(fd, 1);
        assert.strictEqual(r.status, 'frame');
        assert.strictEqual(r.frame[0], 2);
        fs.closeSync(fd); w.close();
    });
    it('reader: a file shorter than its header says is invalid', () => {
        const file = path.join(dir, 'd'), w = new mgvf.Writer(file, { w: 16, h: 16, nslot: 2 });
        w.write(frameOf(16, 16, 1));
        fs.truncateSync(file, 64 + 384);           // the header says 2 slots
        const fd = fs.openSync(file, 'r'), r = mgvf.readNewest(fd, null);
        assert.strictEqual(r.status, 'invalid');
        assert.ok(/shorter/.test(r.error));
        fs.closeSync(fd); w.close();
    });
    it('reader: a broken header is invalid', () => {
        const file = path.join(dir, 'e');
        fs.writeFileSync(file, raw([0x4656474d, 1, 15, 16, 1, 0, 1, 0, 0]));
        const fd = fs.openSync(file, 'r'), r = mgvf.readNewest(fd, null);
        assert.strictEqual(r.status, 'invalid');
        fs.closeSync(fd);
        fs.writeFileSync(file, Buffer.alloc(10));
        const fd2 = fs.openSync(file, 'r');
        assert.strictEqual(mgvf.readNewest(fd2, null).status, 'invalid');
        fs.closeSync(fd2);
    });
    it('seq wraps at 2^32', () => {
        const file = path.join(dir, 'f'), w = new mgvf.Writer(file, { w: 16, h: 16, nslot: 2 });
        w.seq = 0xffffffff;
        assert.strictEqual(w.write(frameOf(16, 16, 1)).seq, 0);
        assert.strictEqual(header(file).seq, 0);
        w.close();
    });
    it('reconfigure: new size, frame in slot 0, seq continues', () => {
        const file = path.join(dir, 'g'), w = new mgvf.Writer(file, { w: 16, h: 16, nslot: 3 }), fd = fs.openSync(file, 'r');
        w.write(frameOf(16, 16, 1)); w.write(frameOf(16, 16, 2));
        w.reconfigure({ w: 32, h: 16 }, frameOf(32, 16, 9));
        const r = mgvf.readNewest(fd, 2);
        assert.strictEqual(r.status, 'frame');
        assert.deepStrictEqual([r.header.w, r.header.h, r.header.seq, r.header.slot, r.header.nslot], [32, 16, 3, 0, 3]);
        assert.strictEqual(r.frame.length, mgvf.frameSize(32, 16));
        assert.strictEqual(r.frame[5], 9);
        assert.strictEqual(fs.statSync(file).size, mgvf.fileSize(r.header));
        assert.strictEqual(w.write(frameOf(32, 16, 3)).slot, 1);
        fs.closeSync(fd); w.close();
    });
    it('reconfigure: a reader never takes new-size data through the old header', () => {
        const file = path.join(dir, 'g2'), w = new mgvf.Writer(file, { w: 16, h: 16, nslot: 2 }), fd = fs.openSync(file, 'r');
        w.write(frameOf(16, 16, 1)); w.write(frameOf(16, 16, 2));
        w.reconfigure({ w: 32, h: 16 }, frameOf(32, 16, 3));
        // the header now says 32x16, slot 0; grow again and look at the file after every step
        const seen = [], origTrunc = fs.ftruncateSync, origWrite = fs.writeSync;
        const look = () => seen.push(mgvf.readNewest(fd, null));
        fs.ftruncateSync = function () { look(); const r = origTrunc.apply(fs, arguments); look(); return r; };
        fs.writeSync = function () { const r = origWrite.apply(fs, arguments); look(); return r; };
        try { w.reconfigure({ w: 64, h: 32 }, frameOf(64, 32, 7)); } finally { fs.ftruncateSync = origTrunc; fs.writeSync = origWrite; }
        assert.ok(seen.length >= 4, String(seen.length));
        seen.slice(0, -1).forEach((r, k) => assert.strictEqual(r.status, 'invalid', 'step ' + k + ': ' + r.status));
        const last = seen[seen.length - 1];
        assert.deepStrictEqual([last.status, last.header.w, last.header.h, last.frame[0]], ['frame', 64, 32, 7]);
        fs.closeSync(fd); w.close();
    });
    it('refuses a frame of the wrong size', () => {
        const w = new mgvf.Writer(path.join(dir, 'h'), { w: 16, h: 16 });
        assert.throws(() => w.write(Buffer.alloc(10)), /frame must be 384 bytes/);
        w.close();
    });
});
