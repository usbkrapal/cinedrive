// SPDX-License-Identifier: MIT
'use strict';
// DEMO app for the emulator's video support (development only, never shipped; not the CINEDRIVE UI).
// Sends VIDEO (13) after every PLACE and draws op 19 `x y w h r id` on its page, with:
//   - a backdrop and an outline drawn BEFORE op 19 (the fitted picture covers the backdrop; the
//     pillarbox shows it),
//   - an "OSD" box drawn AFTER op 19 (must stay on top of the picture: painter's order).
// Raw VIDEO / op 19 are written here because the kit client has neither (ARCHITECTURE §6.1); the UI
// area implements them properly in its own module (TASKS.md U-9).
const mgu = require('./kit/mgu');
const renderd = require('./kit/renderd');

const VIDEO_ID = 1;
const VIDEO_PATH = '/dev/shm/mgu-video-' + (process.env.CINEDRIVE_DEMO_VIDEO_NAME || 'cinedrive-demo');
const RECT = { x: 40, y: 40, w: 1000, h: 440, r: 24 };
const OSD = { x: 700, y: 60, w: 220, h: 56 };
const PAGE_W = 1600, PAGE_H = 520;

function videoMessage(id, devPath) {
    const s = Buffer.from(devPath, 'utf8'), len = 4 + s.length + 1, pad = (4 - (len & 3)) & 3;
    const b = Buffer.alloc(8 + len + pad);
    b.writeUInt32LE(13, 0); b.writeUInt32LE(len + pad, 4); b.writeUInt32LE(id, 8); s.copy(b, 12);
    return b;
}

// VIDEO again after every PLACE: a new size drops the videos (MGU_COMPATIBILITY §4.5)
const proto = renderd.RenderClient.prototype, sendPlace = proto._sendPlace;
proto._sendPlace = function () {
    sendPlace.call(this);
    this._write(videoMessage(VIDEO_ID, VIDEO_PATH));
};

/** op 19 into a kit Recorder (record.js keeps u32 and f32 views over one buffer) */
function opVideo(cv, x, y, w, h, r, id) {
    cv._grow(7);
    const i = cv.n;
    cv.u[i] = 19; cv.f[i + 1] = x; cv.f[i + 2] = y; cv.f[i + 3] = w; cv.f[i + 4] = h; cv.f[i + 5] = r; cv.u[i + 6] = id;
    cv.n += 7;
}

mgu.run({
    start(ctx) {
        const t0 = Date.now();
        ctx.loop('MAIN', 2, () => {
            const sec = Math.floor((Date.now() - t0) / 1000);
            const cv = ctx.canvas(PAGE_W, PAGE_H);
            cv.clear('#0b0f14');
            cv.roundRect(RECT.x, RECT.y, RECT.w, RECT.h, RECT.r, '#1c2a3a');                         // backdrop (pillarbox)
            cv.strokeRoundRect(RECT.x - 2, RECT.y - 2, RECT.w + 4, RECT.h + 4, RECT.r + 2, 2, '#278cff');
            opVideo(cv, RECT.x, RECT.y, RECT.w, RECT.h, RECT.r, VIDEO_ID);
            cv.roundRect(OSD.x, OSD.y, OSD.w, OSD.h, 10, '#e0402ae6');                                  // OSD after op 19
            cv.text('OSD after op 19', OSD.x + OSD.w / 2, OSD.y + 37, 24, '#ffffff', { literal: true, align: 'center' });
            cv.text('MGVF video demo', 1080, 90, 36, '#278cff', { literal: true, font: 'bold' });
            cv.text('VIDEO ' + VIDEO_ID + ' ' + VIDEO_PATH, 1080, 140, 18, '#8a96a8', { literal: true });
            cv.text('op 19 ' + RECT.x + ' ' + RECT.y + ' ' + RECT.w + ' ' + RECT.h + ' r ' + RECT.r, 1080, 172, 22, '#c8d0dc', { literal: true });
            cv.text('app frame clock ' + sec + ' s', 1080, 214, 22, '#c8d0dc', { literal: true });
            cv.text('emulator only, synthetic pattern', 1080, 480, 18, '#8a96a8', { literal: true });
            ctx.ui.image('MAIN_GFX', cv);
        });
        return Promise.resolve();
    }
});
