// SPDX-License-Identifier: MIT
'use strict';
// In-page end-to-end check for the video demo (development only; LAPTOP ONLY, not part of npm test).
// Paste into the browser console of http://localhost:8079/ while `node dev/emu_video_demo/run.js`
// runs, or evaluate it with any headless browser tool (we used agent-browser:
//   agent-browser open http://localhost:8079/ && agent-browser eval "$(cat dev/emu_video_demo/page_check.js)"
//   then agent-browser eval "JSON.stringify(window.__cdCheck)").
// It reads the screen as shown (window.cinedriveVideo.composite(): video canvas + WebGL picture) and
// checks: the 7 colour bars at the op 19 rect, the frame counter (bits strip) advancing ~30/s, the
// app's OSD drawn after op 19 on top of the picture, the backdrop visible in the pillarbox.
(function () {
    const V = window.cinedriveVideo, ID = 1;
    // 75 % bars of dev/mgvf/pattern.js, and the strip / bar geometry (fractions of the picture)
    const BARS = [[191, 191, 191], [191, 191, 0], [0, 191, 191], [0, 191, 0], [191, 0, 191], [191, 0, 0], [0, 0, 191]];
    const BAR_V = 0.30, BITS_V = 0.93, BITS = 32, TOL = 12;
    const near = (a, b, t) => Math.abs(a[0] - b[0]) <= t && Math.abs(a[1] - b[1]) <= t && Math.abs(a[2] - b[2]) <= t;
    function counter() {
        const pts = [];
        for (let i = 0; i < BITS; i++) pts.push(V.videoPoint(ID, (i + 0.5) / BITS, BITS_V));
        return V.probe(pts).reduce((n, p) => ((n << 1) | ((p[0] + p[1] + p[2]) / 3 > 128 ? 1 : 0)) >>> 0, 0);
    }
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function run() {
        const out = { ok: false, checks: {} };
        if (!V) { out.error = 'no window.cinedriveVideo (video patch not loaded)'; return out; }
        for (let i = 0; i < 50 && !V.videoPoint(ID, 0, 0); i++) await sleep(100);
        const st = V.state(), p = st.placements.filter(x => x.id === ID)[0];
        if (!p || !p.fitted) { out.error = 'no op 19 with a frame'; out.state = st; return out; }
        out.fitted = p.fitted; out.video = st.videos.filter(v => v.id === ID)[0];
        const bars = V.probe(BARS.map((c, i) => V.videoPoint(ID, (i + 0.5) / 7, BAR_V)));
        out.checks.bars = { ok: bars.every((px, i) => near(px, BARS[i], TOL)), got: bars };
        const c1 = counter(), t1 = performance.now();
        await sleep(1000);
        const c2 = counter(), t2 = performance.now(), rate = (c2 - c1) * 1000 / (t2 - t1);
        out.checks.counter = { ok: c2 > c1 && rate > 20 && rate < 40, first: c1, second: c2, perSecond: Math.round(rate * 10) / 10 };
        // the demo's OSD box (logical 700,60 220x56, colour #e0402a at 0xe6 alpha) is drawn after op 19
        const osd = V.probe([[p.rect.x + (700 - 40 + 20) / 1000 * p.rect.w, p.rect.y + (60 - 40 + 8) / 440 * p.rect.h]])[0];
        out.checks.osdOnTop = { ok: osd[0] > 180 && osd[1] < 110 && osd[2] < 100, got: osd };
        // pillarbox: inside the op 19 rect, left of the fitted picture: the app's backdrop #1c2a3a
        const pb = V.probe([[(p.rect.x + p.fitted.x) / 2, p.rect.y + p.rect.h / 2]])[0];
        out.checks.pillarbox = { ok: near(pb, [0x1c, 0x2a, 0x3a], 6), got: pb };
        out.ok = Object.keys(out.checks).every(k => out.checks[k].ok);
        return out;
    }
    window.__cdCheck = null;
    return run().then(r => { window.__cdCheck = r; return r; }, e => { window.__cdCheck = { ok: false, error: String(e) }; return window.__cdCheck; });
}());
