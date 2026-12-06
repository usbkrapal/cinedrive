// SPDX-License-Identifier: MIT
'use strict';
// Emulator video support, the page side (development only). Served by the patched kit emulator as
// /cinedrive/video_page.js after /cinedrive/yuv.js and /cinedrive/frame_ops.js, before emu-app.js.
//
// - window.cinedriveVideo.filter(u8): emu-app.js passes every renderer byte chunk through it before
//   gfx.feed (frame_ops.js Tracker: op 19 placements, holes in the WebGL picture).
// - A 2D canvas (#cdvideo) UNDER the WebGL canvas (#screen) shows each video's newest frame in the
//   holes, so content the app draws after op 19 stays on top (painter's order, as on the car).
// - Frames are pulled from the emulator server (/cinedrive/video/<id>?seq=N) once per display
//   refresh while the app is shown (the car's renderer looks every 5 ms), converted I420 -> RGB with
//   the file's matrix and range (yuv.js), and drawn fitted into the op 19 rect.
// - When a video's size becomes known or changes, or a video is added or dropped, the last FRAME is
//   fed to the renderer again (the car's renderer also redraws the app by itself for video).
// Debug hook (also for automated checks): window.cinedriveVideo.state(), .composite() (a canvas:
// the screen as shown, video included), .probe([[x, y], ...]) (RGBA at screen pixels of that
// composite), .videoPoint(id, u, v) (screen px of a normalised point of the picture).
(function () {
    const W = 1920, H = 720;
    const Yuv = window.CinedriveYuv, Ops = window.CinedriveFrameOps;
    const recs = new Map();     // id -> {path, seq, w, h, matrix, range, canvas, img, frames, fps, inFlight, status, error}
    const tracker = new Ops.Tracker({ dims: id => { const r = recs.get(id); return r && r.w ? { w: r.w, h: r.h } : null; } });
    let seenVersion = -1, dirty = true, refeedWanted = false, fed = 0, lastStat = performance.now();

    // the video canvas, right under the app's WebGL canvas
    const screenEl = document.getElementById('screen');
    const cv = document.createElement('canvas');
    cv.id = 'cdvideo'; cv.width = W; cv.height = H;
    cv.setAttribute('aria-hidden', 'true');
    screenEl.parentNode.insertBefore(cv, screenEl);
    const ctx = cv.getContext('2d');
    const style = document.createElement('style');
    style.textContent = '#cdvideo{inset:0;width:100%;height:100%;display:block;pointer-events:none}#stage.pk #cdvideo{visibility:hidden}' +
        '#cdvideo-panel .mono{white-space:pre-wrap}';
    document.head.appendChild(style);

    // a panel section with the videos' state
    let panelText = null;
    function panel() {
        if (panelText) return panelText;
        const anchor = document.getElementById('rstats');
        if (!anchor || !anchor.parentNode) return null;
        const sec = document.createElement('section');
        sec.id = 'cdvideo-panel';
        sec.innerHTML = '<h2>Video (op 19, CINEDRIVE dev patch)</h2><div class="mono"></div>';
        anchor.parentNode.parentNode.insertBefore(sec, anchor.parentNode.nextSibling);
        panelText = sec.querySelector('.mono');
        return panelText;
    }

    function gfx() { try { return window.__cdGfx ? window.__cdGfx() : null; } catch (e) { return null; } }

    function syncRecs() {
        if (tracker.version === seenVersion) return;
        seenVersion = tracker.version;
        recs.forEach((r, id) => { const v = tracker.videos.get(id); if (!v || v.path !== r.path) recs.delete(id); });
        tracker.videos.forEach((v, id) => {
            if (!recs.has(id)) recs.set(id, { path: v.path, seq: -1, w: 0, h: 0, matrix: 0, range: 0, canvas: null, img: null, frames: 0, fps: 0, count: 0, inFlight: false, status: 'waiting', error: null });
        });
        refeedWanted = true; dirty = true;
    }

    function fetchFrame(id, r) {
        r.inFlight = true;
        fetch('/cinedrive/video/' + id + '?seq=' + r.seq, { cache: 'no-store' }).then(res => {
            if (res.status === 204) {
                const s = res.headers.get('x-cinedrive-video');
                if (s) { try { const j = JSON.parse(s); r.status = j.status; r.error = j.error; } catch (e) { /* ignore */ } }
                return null;
            }
            if (res.status !== 200) { r.status = 'none'; r.error = 'HTTP ' + res.status; return null; }
            return res.arrayBuffer();
        }).then(buf => {
            r.inFlight = false;
            if (!buf || recs.get(id) !== r) return;
            const dv = new DataView(buf), w = dv.getUint32(8, true), h = dv.getUint32(12, true);
            r.seq = dv.getUint32(16, true); r.matrix = dv.getUint32(28, true); r.range = dv.getUint32(32, true);
            if (w !== r.w || h !== r.h) {
                r.w = w; r.h = h;
                r.canvas = document.createElement('canvas'); r.canvas.width = w; r.canvas.height = h;
                r.img = r.canvas.getContext('2d').createImageData(w, h);
                refeedWanted = true;
            }
            Yuv.i420ToRgba(new Uint8Array(buf, 64, w * h * 3 / 2), w, h, r.matrix, r.range, r.img.data);
            r.canvas.getContext('2d').putImageData(r.img, 0, 0);
            r.frames++; r.count++; r.status = 'frame'; r.error = null;
            dirty = true;
        }).catch(e => { r.inFlight = false; r.status = 'error'; r.error = String(e && e.message || e); });
    }

    function draw() {
        ctx.clearRect(0, 0, W, H);
        const g = gfx();
        let visible = tracker.shown;
        try { if (g && !g.stats().visible) visible = false; } catch (e) { visible = false; }
        if (!visible) return;
        for (const p of tracker.placements) {
            const r = recs.get(p.id);
            if (!r || !r.canvas || !p.fitted || !p.strips.length) continue;
            ctx.save();
            ctx.beginPath();
            for (const s of p.strips) ctx.rect(s.x, s.y, s.w, s.h);
            ctx.clip();
            ctx.globalAlpha = Math.max(0, Math.min(1, p.alpha));
            ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(r.canvas, p.fitted.x, p.fitted.y, p.fitted.w, p.fitted.h);
            ctx.restore();
        }
    }

    function loop(now) {
        syncRecs();
        if (tracker.shown) recs.forEach((r, id) => { if (!r.inFlight) fetchFrame(id, r); });
        if (refeedWanted && tracker.lastFrame) {
            const g = gfx();
            if (g) {
                refeedWanted = false;
                try { g.feed(tracker.rewrite(tracker.lastFrame) || tracker.lastFrame); fed++; } catch (e) { /* the page makes a new renderer */ }
                dirty = true;
            }
        }
        if (dirty) { dirty = false; draw(); }
        if (now - lastStat >= 1000) {
            const dt = (now - lastStat) / 1000;
            recs.forEach(r => { r.fps = Math.round(r.count / dt); r.count = 0; });
            lastStat = now;
            const el = panel();
            if (el) {
                const lines = [];
                recs.forEach((r, id) => lines.push('#' + id + ' ' + r.path + '\n  ' + (r.w ? r.w + 'x' + r.h + ' ' + (r.matrix ? 'BT.709' : 'BT.601') + ' ' + (r.range ? 'full' : 'limited') + '  seq ' + r.seq + '  ' + r.fps + ' fps' : 'no frame yet') + (r.error ? '\n  ' + r.error : '')));
                lines.push(tracker.placements.length + ' op 19 in the last frame' + (tracker.unknownOp !== null ? '  (stopped at unknown op ' + tracker.unknownOp + ')' : ''));
                el.textContent = lines.join('\n');
            }
            dirty = true;      // shown / hidden changes without a frame
        }
        requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    /** the screen as shown: video canvas, then the renderer's picture over it */
    function composite() {
        const out = document.createElement('canvas'); out.width = W; out.height = H;
        const g2 = out.getContext('2d');
        g2.fillStyle = '#000'; g2.fillRect(0, 0, W, H);
        if (getComputedStyle(cv).visibility !== 'hidden') g2.drawImage(cv, 0, 0);
        const g = gfx();
        if (g && getComputedStyle(document.getElementById('screen')).visibility !== 'hidden') {
            const px = g.readPixels(), layer = document.createElement('canvas');
            layer.width = W; layer.height = H;
            layer.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.buffer, px.byteOffset, px.length), W, H), 0, 0);
            g2.drawImage(layer, 0, 0);
        }
        return out;
    }

    window.cinedriveVideo = {
        filter(u8) { const out = tracker.filter(u8); syncRecs(); dirty = true; return out; },
        reset() { tracker.reset(); recs.clear(); seenVersion = -1; dirty = true; },
        /** emu-app.js's Screenshot: the video goes under the renderer's picture */
        paintInto(g2) { if (getComputedStyle(cv).visibility !== 'hidden') g2.drawImage(cv, 0, 0); },
        composite: composite,
        probe(points) {
            const c = composite().getContext('2d');
            return points.map(p => Array.from(c.getImageData(Math.round(p[0]), Math.round(p[1]), 1, 1).data));
        },
        videoPoint(id, u, v) {
            const p = tracker.placements.filter(x => x.id === id && x.fitted)[0];
            return p ? [p.fitted.x + u * p.fitted.w, p.fitted.y + v * p.fitted.h] : null;
        },
        state() {
            const videos = [];
            recs.forEach((r, id) => videos.push({ id: id, path: r.path, w: r.w, h: r.h, seq: r.seq, frames: r.frames, fps: r.fps, status: r.status, error: r.error }));
            return { shown: tracker.shown, place: tracker.place, placements: tracker.placements, videos: videos, refeeds: fed, unknownOp: tracker.unknownOp };
        }
    };
}());
