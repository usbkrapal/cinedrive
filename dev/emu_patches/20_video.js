// SPDX-License-Identifier: MIT
'use strict';
// Emulator video support (TASKS.md E-2, ARCHITECTURE §10.2 option 1): VIDEO (13), DROP_VIDEO (14)
// and op 19 in the kit emulator. Development only; never shipped.
//
// Patches only MIT files of the staged kit (tools/emu.js, emu/web/emu-app.js, emu/web/index.html);
// the GPL-3.0 draw engine (kit/emu/wasm, kit/emu/web/gfx) is not touched. The logic lives in
// dev/emu_patches/video/ (server.js, frame_ops.js, video_page.js) and dev/mgvf/ (MGVF reader, YUV):
//   - the staged tools/emu.js loads video/server.js through tools/cinedrive-video.js (a generated
//     one-line loader with the absolute path, so edits to video/*.js need no re-staging: restart
//     the emulator, reload the page);
//   - the server answers VIDEO / DROP_VIDEO like the renderer (path and owner rules, ERROR to the
//     app), drops videos on a new PLACE size, offers the video cap (16) in X_READY, and serves the
//     newest frame over HTTP to the page;
//   - the page draws the video under the app's WebGL canvas through holes punched at op 19.
// Host mapping of /dev/shm: $CINEDRIVE_SHM_DIR, else <repo>/.dev/shm (dev/mgvf/fake_writer.js uses
// the same default). See dev/emu_patches/video/README.md.
const fs = require('fs'), path = require('path');
const { applyPatch } = require('../lib/kit_patch');

const NOTE = '   // cinedrive dev: video (dev/emu_patches/20_video.js)';

const PATCHES = [
    {
        file: 'tools/emu.js', what: 'video: load the server side',
        original: "const { spawn, fork } = require('child_process');",
        patched: "const { spawn, fork } = require('child_process');\n" +
            "const CdVideo = require('./cinedrive-video').create({ toApp: (b) => toApp(b), log: (l, s) => appLog(l, s) });" + NOTE
    },
    {
        file: 'tools/emu.js', what: 'video: HTTP routes',
        original: "        if (u.indexOf('\\0') >= 0) { fail(400); return; }\n",
        patched: "        if (u.indexOf('\\0') >= 0) { fail(400); return; }\n        if (CdVideo.http(req, res, u)) return;" + NOTE + '\n'
    },
    {
        file: 'tools/emu.js', what: 'video: X_READY offers the video cap (16)',
        original: '(c.touch ? 1 : 0) | 2 | 8, 0, ',
        patched: '(c.touch ? 1 : 0) | 2 | 8 | 16, 0, '
    },
    {
        file: 'tools/emu.js', what: 'video: a new connection forgets the old videos',
        original: "    toPages({ t: 'reset', app: c.id });\n",
        patched: "    toPages({ t: 'reset', app: c.id });\n    CdVideo.connection(c);" + NOTE + '\n'
    },
    {
        file: 'tools/emu.js', what: 'video: connection closed',
        original: "    sock.on('close', () => { if (R === c) { R = null; connChanged(); } });",
        patched: "    sock.on('close', () => { if (R === c) { CdVideo.closed(c); R = null; connChanged(); } });"
    },
    {
        // the renderer drops videos on a new w or h only (PROTOCOL.md "Video"), so a scale-only change
        // keeps the video: replay entries (a reloaded page still learns the video ids)
        file: 'tools/emu.js', what: 'video: a new PLACE size drops the videos; a new scale keeps them',
        original: '        if (!c.place || pl.w !== c.place.w || pl.h !== c.place.h || pl.s !== c.place.s) C.res.clear();',
        patched: '        if (c.place && (pl.w !== c.place.w || pl.h !== c.place.h)) CdVideo.dropAll(c);' + NOTE + '\n' +
            '        if (!c.place || pl.w !== c.place.w || pl.h !== c.place.h) C.res.clear();\n' +
            "        else if (pl.s !== c.place.s) C.res.forEach((v, k) => { if (k.indexOf('video:') !== 0) C.res.delete(k); });" + NOTE
    },
    {
        file: 'tools/emu.js', what: 'video: VIDEO (13)',
        original: "    case M.VIDEO: if (c.dialect !== 'upstream') res('video:' + u(0), true); break;",
        patched: "    case M.VIDEO: if (c.dialect !== 'upstream') { res('video:' + u(0), true); CdVideo.video(c, u(0), p); } break;" + NOTE
    },
    {
        file: 'tools/emu.js', what: 'video: DROP_VIDEO (14)',
        original: "    case M.DROP_VIDEO: res('video:' + u(0), false); break;",
        patched: "    case M.DROP_VIDEO: res('video:' + u(0), false); CdVideo.drop(c, u(0)); break;" + NOTE
    },
    {
        file: 'emu/web/index.html', what: 'video: page scripts',
        original: '<script type="module" src="emu-app.js"></script>',
        patched: '<!-- cinedrive dev: video (dev/emu_patches/20_video.js) -->\n' +
            '<script src="/cinedrive/yuv.js"></script>\n<script src="/cinedrive/frame_ops.js"></script>\n<script src="/cinedrive/video_page.js"></script>\n' +
            '<script type="module" src="emu-app.js"></script>'
    },
    {
        file: 'emu/web/emu-app.js', what: 'video: the renderer for the video patch',
        original: "const stage = $('#stage');\n",
        patched: "const stage = $('#stage');\nwindow.__cdGfx = () => gfx;" + NOTE + '\n'
    },
    {
        file: 'emu/web/emu-app.js', what: 'video: op 19 holes before gfx.feed',
        original: '  rx.bytes += u8.length;\n  if (!gfx) return;\n',
        patched: '  rx.bytes += u8.length;\n  if (window.cinedriveVideo) u8 = window.cinedriveVideo.filter(u8);' + NOTE + '\n  if (!gfx) return;\n'
    },
    {
        file: 'emu/web/emu-app.js', what: 'video: reset with the connection',
        original: "  case 'reset':\n",
        patched: "  case 'reset':\n    if (window.cinedriveVideo) window.cinedriveVideo.reset(m.app);" + NOTE + '\n'
    },
    {
        file: 'emu/web/emu-app.js', what: 'video: in the Screenshot button',
        original: "  // the app, as the renderer shows it (not while the HMI's app picker has the screen)\n",
        patched: "  if (window.cinedriveVideo) window.cinedriveVideo.paintInto(g);" + NOTE + "\n  // the app, as the renderer shows it (not while the HMI's app picker has the screen)\n"
    }
];

module.exports = {
    PATCHES: PATCHES,
    /**
     * @param {string} stagedKitDir absolute path of the staged kit (a fresh copy of .kit/kit)
     * @param {{root: string, devDir: string, app: string}} info
     */
    apply(stagedKitDir, info) {
        PATCHES.forEach(p => applyPatch(stagedKitDir, p));
        const server = path.join(__dirname, 'video', 'server.js');
        fs.writeFileSync(path.join(stagedKitDir, 'tools', 'cinedrive-video.js'),
            "'use strict';\n// generated by dev/emu_patches/20_video.js (CINEDRIVE, development only, MIT)\n" +
            'module.exports = require(' + JSON.stringify(server) + ');\n');
        void info;
    }
};
