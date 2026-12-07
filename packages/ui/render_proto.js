// SPDX-License-Identifier: MIT
'use strict';
// mgu-render/1 messages the kit's RenderClient does not send or read (kit/renderd/PROTOCOL.md):
// native IMAGE (10), DROP_IMAGE (11), FPS (12), our own ATLAS ids (4) and the X_READY payload with
// the app area. Framing: u32 type, u32 length, payload padded to 4 bytes, little endian.
// Written from the protocol facts (LICENSE_AUDIT class D for kit/renderd), no renderer code copied.

const T = Object.freeze({ ATLAS: 4, FRAME: 7, CLAIM: 9, IMAGE: 10, DROP_IMAGE: 11, FPS: 12, VIDEO: 13, DROP_VIDEO: 14, ERROR: 103, X_READY: 0x4d520101 });
const LIMITS = Object.freeze({ maxMessage: 24 << 20, maxPicture: 1024, maxAtlasSide: 4096, maxClaims: 16 });

/** A framed message: header + payload, padded to 4 bytes. */
function frame(type, payload) {
    const len = payload ? payload.length : 0, padded = len + ((4 - (len & 3)) & 3);
    if (8 + padded > LIMITS.maxMessage + 8) throw new Error('message too large (' + len + ' bytes)');
    const b = Buffer.alloc(8 + padded);
    b.writeUInt32LE(type >>> 0, 0); b.writeUInt32LE(padded, 4);
    if (len) payload.copy(b, 8);
    return b;
}
function u32s(arr) { const b = Buffer.alloc(arr.length * 4); arr.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4)); return b; }

/** ATLAS: u32 id, w, h, then w*h alpha bytes. */
function encodeAtlas(id, w, h, alpha) {
    if (!(w >= 1 && h >= 1 && w <= LIMITS.maxAtlasSide && h <= LIMITS.maxAtlasSide)) throw new Error('atlas size ' + w + 'x' + h);
    if (alpha.length !== w * h) throw new Error('atlas bytes ' + alpha.length + ' != ' + w * h);
    return frame(T.ATLAS, Buffer.concat([u32s([id, w, h]), alpha]));
}
/** Native IMAGE: u32 id, w, h (1..1024), w*h premultiplied RGBA, rows top-down. */
function encodeImage(id, w, h, rgba) {
    if (!(w >= 1 && h >= 1 && w <= LIMITS.maxPicture && h <= LIMITS.maxPicture)) throw new Error('picture size ' + w + 'x' + h);
    if (rgba.length !== w * h * 4) throw new Error('picture bytes ' + rgba.length + ' != ' + w * h * 4);
    return frame(T.IMAGE, Buffer.concat([u32s([id, w, h]), rgba]));
}
function encodeDropImage(id) { return frame(T.DROP_IMAGE, u32s([id])); }
/** FPS: at most n frames a second (0 = no cap). */
function encodeFps(n) { return frame(T.FPS, u32s([Math.max(0, Math.min(1000, n | 0))])); }
/**
 * VIDEO (13): u32 id, utf8 frame file path, NUL padded (PROTOCOL.md "Video"). The same id replaces.
 * The path must be /dev/shm/mgu-video-<name> (name: letters, digits, - _ ., not starting with ., <= 64).
 */
const VIDEO_PATH_RE = /^\/dev\/shm\/mgu-video-[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
function encodeVideo(id, devPath) {
    if (!(id >= 1 && id <= 0xffffffff)) throw new Error('video id ' + id);
    if (!VIDEO_PATH_RE.test(String(devPath))) throw new Error('video path must be /dev/shm/mgu-video-<name>');
    const s = Buffer.from(String(devPath), 'utf8'), p = Buffer.alloc(4 + s.length + 1);
    p.writeUInt32LE(id >>> 0, 0); s.copy(p, 4);
    return frame(T.VIDEO, p);
}
/** DROP_VIDEO (14): u32 id. */
function encodeDropVideo(id) { return frame(T.DROP_VIDEO, u32s([id])); }
/** FRAME: the draw-op words. */
function encodeFrame(words) { return frame(T.FRAME, Buffer.from(words.buffer, words.byteOffset, words.byteLength)); }

/**
 * X_READY payload: u32 version, modes, caps, i32 embed x y w h, i32 app area x y w h, u32 largest pixmap
 * side, refresh mHz. Fields past the payload's end are left out.
 */
function decodeXReady(p) {
    if (!p || p.length < 12) return null;
    const u = i => p.readUInt32LE(i * 4), s = i => p.readInt32LE(i * 4), has = i => p.length >= (i + 1) * 4;
    const caps = u(2);
    const out = {
        version: u(0), modes: u(1),
        caps: { touch: !!(caps & 1), controller: !!(caps & 2), frontGate: !!(caps & 4), pixmaps: !!(caps & 8), video: !!(caps & 16), embedZeroCopy: !!(caps & 32) },
        embed: has(6) ? { x: s(3), y: s(4), w: s(5), h: s(6) } : null,
        appArea: has(10) ? { x: s(7), y: s(8), w: s(9), h: s(10) } : null,
        maxPixmap: has(11) ? u(11) : 0,
        refreshMHz: has(12) ? u(12) : 0
    };
    if (out.appArea && !(out.appArea.w > 0 && out.appArea.h > 0)) out.appArea = null;
    return out;
}

/**
 * Splits a byte stream into messages (keeps the remainder in state.buf). A length over
 * LIMITS.maxMessage drops the buffer, sets state.broken and throws: the stream is out of step, and
 * buffering towards it would grow without bound. A broken state takes no more bytes.
 * @returns {Array<{type:number, payload:Buffer}>}
 */
function parse(state, chunk) {
    if (state.broken) return [];
    state.buf = state.buf && state.buf.length ? Buffer.concat([state.buf, chunk]) : chunk;
    const out = [];
    while (state.buf.length >= 8) {
        const type = state.buf.readUInt32LE(0), len = state.buf.readUInt32LE(4);
        if (len > LIMITS.maxMessage) {
            state.buf = null; state.broken = true;
            throw new Error('message length ' + len + ' (type ' + type + ') over ' + LIMITS.maxMessage + ': stream scan stopped');
        }
        if (state.buf.length < 8 + len) break;
        out.push({ type: type, payload: state.buf.slice(8, 8 + len) });
        state.buf = state.buf.slice(8 + len);
    }
    return out;
}

module.exports = { T: T, LIMITS: LIMITS, frame: frame, encodeAtlas: encodeAtlas, encodeImage: encodeImage, encodeDropImage: encodeDropImage, encodeFps: encodeFps, encodeVideo: encodeVideo, encodeDropVideo: encodeDropVideo, VIDEO_PATH_RE: VIDEO_PATH_RE, encodeFrame: encodeFrame, decodeXReady: decodeXReady, parse: parse };
