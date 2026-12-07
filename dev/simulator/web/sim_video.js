// SPDX-License-Identifier: MIT
'use strict';
// Simulator page: the film picture. Stands in for dev/emu_patches/video/video_page.js (same window.cinedriveVideo
// hooks for emu-app.js, same frame_ops.js holes), but the frames come as one endless stream (/sim/frames) and WebGL
// turns I420 into RGB. Picture and sound carry the server's clock and are shown / played DELAY_MS later, so that
// network jitter and sound decoding on the Mac add no gaps and no shift between them.
(function () {
    const W = 1920, H = 720, DELAY_MS = 300, MAX_QUEUE = 40;
    const Ops = window.CinedriveFrameOps;
    const recs = new Map();                       // id -> {path, w, h, queue, canvas, paint}
    const tracker = new Ops.Tracker({ dims: id => { const r = recs.get(id); return r && r.w ? { w: r.w, h: r.h } : null; } });
    const stats = { got: 0, shown: 0, late: 0, skipped: 0, fps: 0, size: '' };
    let seen = -1, dirty = true, refeed = false, count = 0, since = performance.now();

    /* the server's clock on this page: the smallest (arrival - server time) of the last 5 s (a VM's clock can run 1 % off) */
    const marks = [];
    const clock = {
        mark(server) {
            const now = performance.now(), d = now - server, last = marks[marks.length - 1];
            if (last && now - last.at < 1000) last.d = Math.min(last.d, d); else marks.push({ at: now, d: d });
            while (marks.length > 5 || (marks.length > 1 && now - marks[0].at > 6000)) marks.shift();
        },
        /** page time at which something of server time t is shown or heard */
        due(t) { return marks.length ? t + Math.min.apply(null, marks.map(m => m.d)) + DELAY_MS : performance.now(); }
    };

    const cv = document.createElement('canvas');
    cv.id = 'cdvideo'; cv.width = W; cv.height = H;
    cv.setAttribute('aria-hidden', 'true');
    const screenEl = document.getElementById('screen');
    screenEl.parentNode.insertBefore(cv, screenEl);
    const ctx = cv.getContext('2d');

    const VS = 'attribute vec2 p;varying vec2 t;void main(){t=vec2(p.x,1.0-p.y);gl_Position=vec4(p*2.0-1.0,0.0,1.0);}';
    const FS = 'precision mediump float;varying vec2 t;uniform sampler2D a,b,c;uniform vec4 k;uniform vec2 r;void main(){' +
        'float y=(texture2D(a,t).r-r.x)*r.y;float s=r.x>0.0?1.1383929:1.0;float u=(texture2D(b,t).r-0.50196)*s,v=(texture2D(c,t).r-0.50196)*s;' +
        'gl_FragColor=vec4(y+k.x*v,y-k.y*u-k.z*v,y+k.w*u,1.0);}';
    /** paints I420 frames of one size into a canvas */
    function painter(w, h) {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const g = c.getContext('webgl', { preserveDrawingBuffer: true, antialias: false, depth: false });
        const sh = (type, src) => { const s = g.createShader(type); g.shaderSource(s, src); g.compileShader(s); return s; };
        const pr = g.createProgram();
        g.attachShader(pr, sh(g.VERTEX_SHADER, VS)); g.attachShader(pr, sh(g.FRAGMENT_SHADER, FS));
        g.linkProgram(pr); g.useProgram(pr);
        g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
        g.bufferData(g.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), g.STATIC_DRAW);
        const p = g.getAttribLocation(pr, 'p');
        g.enableVertexAttribArray(p); g.vertexAttribPointer(p, 2, g.FLOAT, false, 0, 0);
        g.pixelStorei(g.UNPACK_ALIGNMENT, 1);
        ['a', 'b', 'c'].forEach((n, i) => {
            g.activeTexture(g.TEXTURE0 + i); g.bindTexture(g.TEXTURE_2D, g.createTexture());
            [g.TEXTURE_MIN_FILTER, g.TEXTURE_MAG_FILTER].forEach(x => g.texParameteri(g.TEXTURE_2D, x, g.LINEAR));
            [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T].forEach(x => g.texParameteri(g.TEXTURE_2D, x, g.CLAMP_TO_EDGE));
            g.uniform1i(g.getUniformLocation(pr, n), i);
        });
        const k = g.getUniformLocation(pr, 'k'), r = g.getUniformLocation(pr, 'r');
        return { canvas: c, paint(f) {
            let o = 0;
            [[w, h], [w / 2, h / 2], [w / 2, h / 2]].forEach((d, i) => {
                g.activeTexture(g.TEXTURE0 + i);
                g.texImage2D(g.TEXTURE_2D, 0, g.LUMINANCE, d[0], d[1], 0, g.LUMINANCE, g.UNSIGNED_BYTE, f.px.subarray(o, o + d[0] * d[1]));
                o += d[0] * d[1];
            });
            if (f.matrix) g.uniform4f(k, 1.5748, 0.18733, 0.46813, 1.8556); else g.uniform4f(k, 1.402, 0.344136, 0.714136, 1.772);
            if (f.range) g.uniform2f(r, 0, 1); else g.uniform2f(r, 16 / 255, 255 / 219);
            g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
        } };
    }

    function sync() {
        if (tracker.version === seen) return;
        seen = tracker.version;
        recs.forEach((r, id) => { const v = tracker.videos.get(id); if (!v || v.path !== r.path) recs.delete(id); });
        tracker.videos.forEach((v, id) => { if (!recs.has(id)) recs.set(id, { path: v.path, w: 0, h: 0, queue: [], canvas: null, paint: null }); });
        refeed = true; dirty = true;
    }

    function frame(b) {                           // u32 id, f64 time, 64-byte header, I420
        const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), id = dv.getUint32(0, true), t = dv.getFloat64(4, true);
        clock.mark(t);
        stats.got++;
        const r = recs.get(id);
        if (!r) return;
        r.queue.push({ t: t, w: dv.getUint32(20, true), h: dv.getUint32(24, true), matrix: dv.getUint32(40, true), range: dv.getUint32(44, true), px: b.subarray(76) });
        if (r.queue.length > MAX_QUEUE) { r.queue.shift(); stats.skipped++; }
    }
    function stream() {
        const again = () => setTimeout(stream, 1000);
        fetch('/sim/frames', { cache: 'no-store' }).then(res => {
            const rd = res.body.getReader(), len = new Uint8Array(4);
            let got = 0, msg = null;              // bytes of the length, then of the message
            const step = () => rd.read().then(x => {
                if (x.done) { again(); return undefined; }
                let o = 0;
                while (o < x.value.length) {
                    const dst = msg || len, n = Math.min(dst.length - got, x.value.length - o);
                    dst.set(x.value.subarray(o, o + n), got);
                    got += n; o += n;
                    if (got < dst.length) break;
                    got = 0;
                    if (msg) { frame(msg); msg = null; } else msg = new Uint8Array(new DataView(len.buffer).getUint32(0, true));
                }
                return step();
            });
            return step();
        }).catch(again);
    }

    const gfx = () => { try { return window.__cdGfx ? window.__cdGfx() : null; } catch (e) { return null; } };
    function draw() {
        ctx.clearRect(0, 0, W, H);
        const g = gfx();
        let visible = tracker.shown;
        try { if (g && !g.stats().visible) visible = false; } catch (e) { visible = false; }
        if (!visible) return;
        tracker.placements.forEach(p => {
            const r = recs.get(p.id);
            if (!r || !r.canvas || !p.fitted || !p.strips.length) return;
            ctx.save();
            ctx.beginPath();
            p.strips.forEach(s => ctx.rect(s.x, s.y, s.w, s.h));
            ctx.clip();
            ctx.globalAlpha = Math.max(0, Math.min(1, p.alpha));
            ctx.drawImage(r.canvas, p.fitted.x, p.fitted.y, p.fitted.w, p.fitted.h);
            ctx.restore();
        });
    }
    function loop(now) {
        sync();
        recs.forEach(r => {
            let f = null;
            while (r.queue.length && clock.due(r.queue[0].t) <= now + 4) { if (f) stats.skipped++; f = r.queue.shift(); }
            if (!f) return;
            if (now - clock.due(f.t) > 50) stats.late++;
            if (f.w !== r.w || f.h !== r.h) { const p = painter(f.w, f.h); r.w = f.w; r.h = f.h; r.canvas = p.canvas; r.paint = p.paint; stats.size = f.w + 'x' + f.h; refeed = true; }
            r.paint(f);
            stats.shown++; count++; dirty = true;
            if (window.cdSim.onFrame) window.cdSim.onFrame(r.canvas, now);          // measurements
        });
        if (refeed && tracker.lastFrame && gfx()) {
            refeed = false; dirty = true;
            try { gfx().feed(tracker.rewrite(tracker.lastFrame) || tracker.lastFrame); } catch (e) { /* the page makes a new renderer */ }
        }
        if (now - since >= 1000) { stats.fps = Math.round(count * 10000 / (now - since)) / 10; count = 0; since = now; dirty = true; }
        if (dirty) { dirty = false; draw(); }
        requestAnimationFrame(loop);
    }

    window.cdSim = { clock: clock, video: stats, event() {} };
    window.cinedriveVideo = {
        filter(u8) { const out = tracker.filter(u8); sync(); dirty = true; return out; },
        reset() { tracker.reset(); recs.clear(); seen = -1; dirty = true; },
        paintInto(g2) { if (getComputedStyle(cv).visibility !== 'hidden') g2.drawImage(cv, 0, 0); },
        state() { return { shown: tracker.shown, placements: tracker.placements, stats: stats }; }
    };
    stream();
    requestAnimationFrame(loop);
}());
