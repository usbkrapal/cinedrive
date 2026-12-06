// SPDX-License-Identifier: MIT
'use strict';
// MGVF: the /dev/shm I420 frame file the renderer reads for VIDEO / op 19 (development tools only).
// Written from the protocol facts in docs/MGU_COMPATIBILITY.md §4.5 (class D facts, no code copied):
//
//   64-byte header of u32 little-endian words:
//     0 magic 0x4656474d ("MGVF")  1 version 1  2,3 w,h (even, 16..2048)  4 seq (frames written)
//     5 slot (newest frame's slot)  6 nslot (1..4)  7 matrix (0 BT.601, 1 BT.709)
//     8 range (0 limited, 1 full)  9-15 zero
//   then nslot frames of w*h*3/2 bytes: I420 (Y, then U, then V, rows without padding).
//   Writer: fill slot (slot+1) % nslot, then store slot, then seq+1.
//   Reader: header, then that slot (pread, not mmap).
//   Path: /dev/shm/mgu-video-<name>; name [A-Za-z0-9._-], not starting with '.', at most 64 chars.
//
// Node 8 compatible (the CI syntax gate scans dev/). No dependencies.
const fs = require('fs'), path = require('path');

const MAGIC = 0x4656474d;
const VERSION = 1;
const HEADER_SIZE = 64;
const MIN_SIDE = 16, MAX_SIDE = 2048, MAX_SLOTS = 4;
const MATRIX = { BT601: 0, BT709: 1 };
const RANGE = { LIMITED: 0, FULL: 1 };
const SHM_PREFIX = '/dev/shm/mgu-video-';
const FILE_PREFIX = 'mgu-video-';
const MAX_NAME = 64;
// Renderer limits (MGU_COMPATIBILITY §4.5): a video counts w*h*3 bytes; 12 MiB per app, 4 videos per app.
const APP_VIDEO_BYTES = 12 * 1024 * 1024;
const MAX_VIDEOS = 4;

/** @param {number} w @param {number} h @returns {number} bytes of one I420 frame */
function frameSize(w, h) { return w * h * 3 / 2; }
/** @param {{w:number,h:number,nslot:number}} hd @returns {number} bytes the whole file needs */
function fileSize(hd) { return HEADER_SIZE + hd.nslot * frameSize(hd.w, hd.h); }
/** @param {{w:number,h:number,nslot:number}} hd @param {number} slot @returns {number} */
function slotOffset(hd, slot) { return HEADER_SIZE + slot * frameSize(hd.w, hd.h); }

/** @param {number} n @returns {boolean} */
function validSide(n) { return Number.isInteger(n) && n >= MIN_SIDE && n <= MAX_SIDE && n % 2 === 0; }

/**
 * @typedef {Object} Header
 * @property {number} magic @property {number} version @property {number} w @property {number} h
 * @property {number} seq @property {number} slot @property {number} nslot @property {number} matrix
 * @property {number} range @property {number[]} reserved words 9..15
 */

/**
 * Parses and checks a header.
 * @param {Buffer} buf at least 64 bytes
 * @returns {{ok: boolean, error: (string|null), header: (Header|null), warnings: string[]}}
 */
function parseHeader(buf) {
    const warnings = [];
    if (!buf || buf.length < HEADER_SIZE) return { ok: false, error: 'short header (' + (buf ? buf.length : 0) + ' bytes)', header: null, warnings: warnings };
    const w = i => buf.readUInt32LE(i * 4);
    const hd = { magic: w(0), version: w(1), w: w(2), h: w(3), seq: w(4), slot: w(5), nslot: w(6), matrix: w(7), range: w(8), reserved: [] };
    for (let i = 9; i < 16; i++) hd.reserved.push(w(i));
    const fail = e => ({ ok: false, error: e, header: hd, warnings: warnings });
    if (hd.magic !== MAGIC) return fail('bad magic 0x' + hd.magic.toString(16));
    if (hd.version !== VERSION) return fail('unsupported version ' + hd.version);
    if (!validSide(hd.w) || !validSide(hd.h)) return fail('bad size ' + hd.w + 'x' + hd.h + ' (even, 16..2048)');
    if (hd.nslot < 1 || hd.nslot > MAX_SLOTS) return fail('bad nslot ' + hd.nslot + ' (1..4)');
    if (hd.slot >= hd.nslot) return fail('slot ' + hd.slot + ' out of range (nslot ' + hd.nslot + ')');
    if (hd.matrix !== MATRIX.BT601 && hd.matrix !== MATRIX.BT709) return fail('bad matrix ' + hd.matrix);
    if (hd.range !== RANGE.LIMITED && hd.range !== RANGE.FULL) return fail('bad range ' + hd.range);
    if (hd.reserved.some(x => x !== 0)) warnings.push('reserved words 9-15 not zero');
    return { ok: true, error: null, header: hd, warnings: warnings };
}

/**
 * Encodes a header (throws on values the reader would refuse).
 * @param {{w:number,h:number,seq?:number,slot?:number,nslot:number,matrix?:number,range?:number}} o
 * @returns {Buffer}
 */
function encodeHeader(o) {
    const b = Buffer.alloc(HEADER_SIZE);
    const words = [MAGIC, VERSION, o.w, o.h, (o.seq || 0) >>> 0, o.slot || 0, o.nslot, o.matrix || 0, o.range || 0];
    words.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4));
    const p = parseHeader(b);
    if (!p.ok) throw new Error('mgvf: ' + p.error);
    return b;
}

/**
 * Checks a video name (the part after /dev/shm/mgu-video-).
 * @param {string} name @returns {string|null} error text, null when valid
 */
function nameError(name) {
    if (typeof name !== 'string' || name.length === 0) return 'empty name';
    if (name.length > MAX_NAME) return 'name longer than ' + MAX_NAME + ' characters';
    if (name.charAt(0) === '.') return 'name starts with "."';
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return 'name has characters outside [A-Za-z0-9._-]';
    return null;
}

/**
 * Maps the renderer path /dev/shm/mgu-video-<name> to a host file (macOS has no /dev/shm).
 * @param {string} devPath path as the app sends it in VIDEO
 * @param {string} shmDir host directory standing in for /dev/shm
 * @returns {{ok: boolean, error: (string|null), name: (string|null), file: (string|null)}}
 */
function mapPath(devPath, shmDir) {
    if (typeof devPath !== 'string' || devPath.indexOf(SHM_PREFIX) !== 0) return { ok: false, error: 'path is not ' + SHM_PREFIX + '<name>', name: null, file: null };
    const name = devPath.slice(SHM_PREFIX.length), e = nameError(name);
    if (e) return { ok: false, error: e, name: name, file: null };
    return { ok: true, error: null, name: name, file: path.join(shmDir, FILE_PREFIX + name) };
}

/**
 * Default host directory for /dev/shm on a laptop: $CINEDRIVE_SHM_DIR, else <repo>/.dev/shm.
 * @param {Object<string,string>} [env] @returns {string}
 */
function defaultShmDir(env) {
    env = env || process.env;
    if (env.CINEDRIVE_SHM_DIR) return path.resolve(env.CINEDRIVE_SHM_DIR);
    return path.resolve(__dirname, '..', '..', '.dev', 'shm');
}

/**
 * Parses a VIDEO (type 13) payload: u32 id + utf8 path, NUL padded.
 * @param {Buffer} p @returns {{id: number, path: string}|null}
 */
function parseVideoMessage(p) {
    if (!p || p.length < 8) return null;
    const id = p.readUInt32LE(0);
    let end = p.indexOf(0, 4);
    if (end < 0) end = p.length;
    return { id: id, path: p.slice(4, end).toString('utf8') };
}
/** @param {number} id @param {string} devPath @returns {Buffer} a whole VIDEO message (header + padded payload) */
function encodeVideoMessage(id, devPath) {
    const s = Buffer.from(devPath, 'utf8'), len = 4 + s.length + 1, pad = (4 - (len & 3)) & 3;
    const b = Buffer.alloc(8 + len + pad);
    b.writeUInt32LE(13, 0); b.writeUInt32LE(len + pad, 4); b.writeUInt32LE(id >>> 0, 8); s.copy(b, 12);
    return b;
}
/** @param {number} id @returns {Buffer} a whole DROP_VIDEO message */
function encodeDropVideoMessage(id) {
    const b = Buffer.alloc(12);
    b.writeUInt32LE(14, 0); b.writeUInt32LE(4, 4); b.writeUInt32LE(id >>> 0, 8);
    return b;
}

function preadFully(fd, buf, pos) {
    let off = 0;
    while (off < buf.length) {
        const n = fs.readSync(fd, buf, off, buf.length - off, pos + off);
        if (n <= 0) break;
        off += n;
    }
    return off;
}
function pwriteFully(fd, buf, pos) {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, pos + off);
}

/**
 * Reads the newest frame the way the renderer does: header, then that slot.
 * @param {number} fd open file
 * @param {number|null} lastSeq seq already shown (null: none)
 * @returns {{status: string, error?: string, header?: Header, frame?: Buffer, warnings?: string[]}}
 *   status: 'frame' (header + frame), 'unchanged' (seq === lastSeq), 'empty' (seq 0: nothing yet), 'invalid' (error)
 */
function readNewest(fd, lastSeq) {
    const hb = Buffer.alloc(HEADER_SIZE);
    const got = preadFully(fd, hb, 0);
    const p = parseHeader(got === HEADER_SIZE ? hb : hb.slice(0, got));
    if (!p.ok) return { status: 'invalid', error: p.error, header: p.header || undefined };
    const hd = p.header;
    if (lastSeq !== null && lastSeq !== undefined && hd.seq === lastSeq) return { status: 'unchanged', header: hd };
    if (hd.seq === 0) return { status: 'empty', header: hd };
    const size = fs.fstatSync(fd).size;
    if (size < fileSize(hd)) return { status: 'invalid', error: 'file shorter than its header says (' + size + ' < ' + fileSize(hd) + ')', header: hd };
    const frame = Buffer.alloc(frameSize(hd.w, hd.h));
    if (preadFully(fd, frame, slotOffset(hd, hd.slot)) !== frame.length) return { status: 'invalid', error: 'short read', header: hd };
    return { status: 'frame', header: hd, frame: frame, warnings: p.warnings };
}

/**
 * MGVF writer (laptop test source; the real one is native/playerd's C writer).
 * Creates or truncates the file, writes the header with seq 0 (no frame yet), then each frame
 * with the protocol's order: fill slot (slot+1) % nslot, store slot, store seq+1.
 */
class Writer {
    /**
     * @param {string} file host path
     * @param {{w:number,h:number,nslot?:number,matrix?:number,range?:number,mode?:number}} o
     */
    constructor(file, o) {
        this.file = file;
        this.fd = fs.openSync(file, 'w', o.mode === undefined ? 0o644 : o.mode);
        this.seq = 0;
        this._configure(o, true);
    }
    _configure(o, fresh) {
        const nslot = o.nslot || 3;
        // the first frame goes to slot 0: start with slot = nslot - 1
        this.hd = { w: o.w, h: o.h, nslot: nslot, slot: nslot - 1, matrix: o.matrix || 0, range: o.range || 0 };
        encodeHeader(Object.assign({ seq: 0 }, this.hd));          // validates
        fs.ftruncateSync(this.fd, fileSize(this.hd));
        if (fresh) pwriteFully(this.fd, encodeHeader(Object.assign({ seq: 0 }, this.hd)), 0);
    }
    /** @returns {number} bytes of one frame */
    get frameSize() { return frameSize(this.hd.w, this.hd.h); }
    /**
     * Writes one I420 frame (Y, U, V planes packed).
     * @param {Buffer} frame @returns {{seq: number, slot: number}}
     */
    write(frame) {
        if (!frame || frame.length !== this.frameSize) throw new Error('mgvf: frame must be ' + this.frameSize + ' bytes');
        const next = (this.hd.slot + 1) % this.hd.nslot;
        pwriteFully(this.fd, frame, slotOffset(this.hd, next));
        const w = Buffer.alloc(4);
        w.writeUInt32LE(next, 0); pwriteFully(this.fd, w, 20);                 // word 5: slot
        this.hd.slot = next;
        this.seq = (this.seq + 1) >>> 0;
        w.writeUInt32LE(this.seq, 0); pwriteFully(this.fd, w, 16);             // word 4: seq
        return { seq: this.seq, slot: next };
    }
    /**
     * New geometry, in this order:
     *   1. the version word is set to 0, so a reader rejects the header ('invalid': it keeps the
     *      frame it read before) instead of reading new-size data through the old header;
     *   2. the file is resized; 3. the frame goes into slot 0;
     *   4. the whole new header is written (new size, slot 0, seq+1, version 1).
     * A reader sees the old header (old frame intact), a rejected header, or the new header with the
     * new frame. (A reader that read the old header just before step 1 can still read a mixed
     * slot, the same window as a slot being rewritten while read in write().)
     * @param {{w:number,h:number,nslot?:number,matrix?:number,range?:number}} o @param {Buffer} frame
     */
    reconfigure(o, frame) {
        const hd = { w: o.w, h: o.h, nslot: o.nslot || this.hd.nslot, slot: 0, matrix: o.matrix === undefined ? this.hd.matrix : o.matrix, range: o.range === undefined ? this.hd.range : o.range };
        if (!frame || frame.length !== frameSize(hd.w, hd.h)) throw new Error('mgvf: frame must be ' + frameSize(hd.w, hd.h) + ' bytes');
        encodeHeader(Object.assign({ seq: 1 }, hd));
        pwriteFully(this.fd, Buffer.alloc(4), 4);                              // word 1: version 0 (rejected)
        fs.ftruncateSync(this.fd, fileSize(hd));
        pwriteFully(this.fd, frame, slotOffset(hd, 0));
        this.seq = (this.seq + 1) >>> 0;
        pwriteFully(this.fd, encodeHeader(Object.assign({ seq: this.seq }, hd)), 0);
        this.hd = hd;
        return { seq: this.seq, slot: 0 };
    }
    close() { if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; } }
}

module.exports = {
    MAGIC: MAGIC, VERSION: VERSION, HEADER_SIZE: HEADER_SIZE, MIN_SIDE: MIN_SIDE, MAX_SIDE: MAX_SIDE, MAX_SLOTS: MAX_SLOTS,
    MATRIX: MATRIX, RANGE: RANGE, SHM_PREFIX: SHM_PREFIX, FILE_PREFIX: FILE_PREFIX, MAX_NAME: MAX_NAME,
    APP_VIDEO_BYTES: APP_VIDEO_BYTES, MAX_VIDEOS: MAX_VIDEOS,
    frameSize: frameSize, fileSize: fileSize, slotOffset: slotOffset, parseHeader: parseHeader, encodeHeader: encodeHeader,
    nameError: nameError, mapPath: mapPath, defaultShmDir: defaultShmDir,
    parseVideoMessage: parseVideoMessage, encodeVideoMessage: encodeVideoMessage, encodeDropVideoMessage: encodeDropVideoMessage,
    readNewest: readNewest, Writer: Writer
};
