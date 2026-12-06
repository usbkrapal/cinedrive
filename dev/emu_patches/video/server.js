// SPDX-License-Identifier: MIT
'use strict';
// Emulator video support, the server side (development only). Loaded by the patched kit emulator
// (.dev/kit/tools/emu.js, see dev/emu_patches/20_video.js) through a small loader file.
//
// The renderer's part of VIDEO (13) / DROP_VIDEO (14) from docs/MGU_COMPATIBILITY.md §4.5:
//   - path /dev/shm/mgu-video-<name>, name [A-Za-z0-9._-], not starting with '.', <= 64 chars;
//     on a laptop it is mapped to <shmDir>/mgu-video-<name> (shmDir: $CINEDRIVE_SHM_DIR, else
//     <repo>/.dev/shm);
//   - a regular file opened without following a link, owned by the app's uid (here: this
//     process's uid), root or nobody; anything else: ERROR (103) to the app, op 19 draws nothing;
//   - at most 4 videos per app; a video counts w*h*3 bytes, at most 12 MiB per app (a frame past
//     that is not shown: the one before stays);
//   - the header is read, then the newest slot (pread). A bad header or a short file: the frame
//     read before stays.
// The page pulls frames over HTTP (same host checks as the rest of the emulator):
//   GET /cinedrive/video/<id>?seq=<last seq or -1>
//       200 application/octet-stream: the 64-byte header + the newest I420 frame
//       204: no newer frame (x-cinedrive-video: JSON state, error text if any)
//       404: no such video on this connection
//   GET /cinedrive/videos              JSON state of every video
//   GET /cinedrive/<asset>.js          the page scripts (dev/mgvf/yuv.js, dev/emu_patches/video/*.js)
// Inferred, not documented: the file is opened once at VIDEO time and kept open (the renderer's
// behaviour when the writer replaces the file is UNKNOWN; a player should not replace it).
const fs = require('fs'), path = require('path');
const mgvf = require('../../mgvf/mgvf');

const ASSETS = {
    '/cinedrive/yuv.js': path.join(__dirname, '..', '..', 'mgvf', 'yuv.js'),
    '/cinedrive/frame_ops.js': path.join(__dirname, 'frame_ops.js'),
    '/cinedrive/video_page.js': path.join(__dirname, 'video_page.js')
};
const NOBODY = [65534, 4294967294, -2];          // Linux nobody; macOS nobody (-2 as unsigned)
const ERROR_TYPE = 103;
const MAX_SHOWN_PATH = 128;                       // app-supplied paths are cut to this in messages and logs
const MAX_ENTRIES = 16;                           // videos kept per connection, failed ones included

/** an app-supplied text for a message or log line: control characters escaped, cut to n characters */
function printable(text, n) {
    const t = String(text), cut = t.length > n ? t.slice(0, n) : t;
    return cut.replace(/[\u0000-\u001f\u007f-\u009f]/g, c => '\\x' + ('0' + c.charCodeAt(0).toString(16)).slice(-2)) + (t.length > n ? '... (' + t.length + ' chars)' : '');
}
/** JSON for an HTTP header value: every character past ASCII as \\uXXXX (Node rejects other header bytes) */
function asciiJson(v) {
    return JSON.stringify(v).replace(/[\u007f-\uffff]/g, c => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
}

/**
 * @param {{toApp: function(Buffer): void, log: function(string, string): void, shmDir?: string, uid?: number}} host
 */
function create(host) {
    const shmDir = host.shmDir || mgvf.defaultShmDir();
    const myUid = host.uid !== undefined ? host.uid : (process.getuid ? process.getuid() : -1);
    let conn = null;                 // the app's connection object (from the kit emulator)
    let videos = new Map();          // id -> {id, path, name, file, fd, error, seq, w, h, bytes, served, lastError}

    function errorToApp(text) {
        const s = Buffer.from(text, 'utf8'), pad = (4 - (s.length & 3)) & 3, b = Buffer.alloc(8 + s.length + pad);
        b.writeUInt32LE(ERROR_TYPE, 0); b.writeUInt32LE(s.length + pad, 4); s.copy(b, 8);
        host.toApp(b);
    }
    function closeVideo(v) { if (v && v.fd !== null) { try { fs.closeSync(v.fd); } catch (e) { /* gone */ } v.fd = null; } }
    function dropAll() { videos.forEach(closeVideo); videos = new Map(); }
    function used(except) { let n = 0; videos.forEach(v => { if (v !== except && v.bytes) n += v.bytes; }); return n; }

    /** opens and checks the file; returns an error text or null */
    function open(v) {
        let fd;
        try { fd = fs.openSync(v.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) {
            return e.code === 'ELOOP' ? 'is a symbolic link' : e.code === 'ENOENT' ? 'no such file (start the writer first; host file ' + v.file + ')' : 'cannot open (' + e.code + ')';
        }
        const st = fs.fstatSync(fd);
        let why = null;
        if (!st.isFile()) why = 'not a regular file';
        else if (st.uid !== myUid && st.uid !== 0 && NOBODY.indexOf(st.uid) < 0) why = 'owned by uid ' + st.uid + ' (not the app, root or nobody)';
        if (why) { fs.closeSync(fd); return why; }
        v.fd = fd;
        return null;
    }

    const api = {
        shmDir: shmDir,
        /** a new app connection (the renderer forgets the old one's videos) */
        connection(c) { dropAll(); conn = c; },
        closed(c) { if (c === conn) { dropAll(); conn = null; } },
        /** PLACE with another w or h */
        dropAll: function (c) { if (!c || c === conn) dropAll(); },
        /** VIDEO (13) */
        video(c, id, payload) {
            if (c !== conn) api.connection(c);
            const m = mgvf.parseVideoMessage(payload);
            if (!m) return;
            closeVideo(videos.get(id));
            videos.delete(id);
            const v = { id: id, path: printable(m.path, MAX_SHOWN_PATH), name: null, file: null, fd: null, error: null, seq: null, w: 0, h: 0, bytes: 0, served: 0, lastError: null };
            const mp = mgvf.mapPath(m.path, shmDir);
            if (!mp.ok) v.error = mp.error;
            else if (Array.from(videos.values()).filter(x => !x.error).length >= mgvf.MAX_VIDEOS) v.error = 'more than ' + mgvf.MAX_VIDEOS + ' videos';
            else { v.name = mp.name; v.file = mp.file; v.error = open(v); }
            if (videos.size >= MAX_ENTRIES) {
                // keep the map bounded: forget the oldest failed entry (working ones are capped at MAX_VIDEOS)
                const old = Array.from(videos.values()).filter(x => x.error)[0];
                if (old) videos.delete(old.id);
            }
            videos.set(id, v);
            const shown = v.path;
            if (v.error) {
                errorToApp('video ' + id + ': ' + shown + ': ' + v.error);
                host.log('warn', 'renderer: video ' + id + ' ' + shown + ': ' + v.error);
            } else host.log('info', 'renderer: video ' + id + ' ' + shown + ' -> ' + v.file);
        },
        /** DROP_VIDEO (14) */
        drop(c, id) { if (c === conn) { closeVideo(videos.get(id)); videos.delete(id); } },
        /**
         * The newest frame of video id after seq `since`.
         * @returns {{status: string, error?: string, header?: Object, frame?: Buffer}}
         */
        read(id, since) {
            const v = videos.get(id);
            if (!v) return { status: 'none' };
            if (v.error || v.fd === null) return { status: 'failed', error: v.error || 'closed' };
            const r = mgvf.readNewest(v.fd, since === null || since < 0 ? null : since);
            if (r.status === 'invalid') { v.lastError = r.error; return { status: 'invalid', error: r.error }; }
            if (r.status !== 'frame') return { status: r.status };
            const hd = r.header, bytes = hd.w * hd.h * 3;
            if (bytes !== v.bytes && used(v) + bytes > mgvf.APP_VIDEO_BYTES) {
                v.lastError = 'frame size ' + hd.w + 'x' + hd.h + ' past the 12 MiB per app';
                return { status: 'invalid', error: v.lastError };
            }
            v.bytes = bytes; v.w = hd.w; v.h = hd.h; v.seq = hd.seq; v.served++; v.lastError = null;
            return { status: 'frame', header: hd, frame: r.frame };
        },
        state() {
            const out = [];
            videos.forEach(v => out.push({ id: v.id, path: v.path, file: v.file, error: v.error, lastError: v.lastError, w: v.w, h: v.h, seq: v.seq, served: v.served }));
            return { shmDir: shmDir, connected: !!conn, videos: out };
        },
        /**
         * HTTP routes (the kit server has already checked Host and Origin).
         * @returns {boolean} true when handled
         */
        http(req, res, u) {
            if (u.indexOf('/cinedrive/') !== 0) return false;
            const send = (code, type, body, extra) => {
                res.writeHead(code, Object.assign({ 'content-type': type, 'cache-control': 'no-store' }, extra || {}));
                res.end(body);
            };
            if (ASSETS[u]) {
                fs.readFile(ASSETS[u], (e, d) => { if (e) send(404, 'text/plain', '404'); else send(200, 'text/javascript; charset=utf-8', d); });
                return true;
            }
            if (u === '/cinedrive/videos') { send(200, 'application/json', JSON.stringify(api.state())); return true; }
            const m = /^\/cinedrive\/video\/(\d{1,10})$/.exec(u);
            if (!m) { send(404, 'text/plain', '404'); return true; }
            const q = /[?&]seq=(-?\d{1,10})/.exec(req.url), since = q ? Number(q[1]) : -1;
            const r = api.read(Number(m[1]), since);
            if (r.status === 'none') { send(404, 'text/plain', 'no video ' + m[1]); return true; }
            if (r.status !== 'frame') { send(204, 'text/plain', '', { 'x-cinedrive-video': asciiJson({ status: r.status, error: r.error || null }) }); return true; }
            send(200, 'application/octet-stream', Buffer.concat([mgvf.encodeHeader(r.header), r.frame]));
            return true;
        }
    };
    return api;
}

module.exports = { create: create, ASSETS: ASSETS, printable: printable, asciiJson: asciiJson, MAX_ENTRIES: MAX_ENTRIES };
