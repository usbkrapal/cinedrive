// SPDX-License-Identifier: MIT
'use strict';
// TEST-ONLY synthetic FIXTURE picture: soft gradients, rings and fine stripes, so a JPEG of it has
// both flat blocks and blocks with many AC coefficients. The progressive JPEG fixtures in
// fixtures/images/ were made from it (fixtures/images/make_progressive.sh); the tests compare the
// decoded fixtures with this same picture.
//
//   picture(w, h) -> RGBA Buffer (alpha 255)
//   node packages/images/test/fixture_picture.js W H > out.ppm     (binary PPM for cjpeg)

function picture(w, h) {
    const b = Buffer.alloc(w * h * 4);
    const cx = w * 0.4, cy = h * 0.45;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4, dx = x - cx, dy = y - cy, d = Math.sqrt(dx * dx + dy * dy);
            const ring = (Math.round(d / 6) & 1) ? 40 : 0;
            const stripes = y > h * 0.75 && ((x >> 1) & 1) ? 50 : 0;
            b[o] = Math.min(255, (x * 200 / Math.max(1, w - 1)) + ring) | 0;
            b[o + 1] = Math.min(255, (y * 180 / Math.max(1, h - 1)) + stripes) | 0;
            b[o + 2] = Math.min(255, 90 + 60 * ((x + y) % 64 < 32 ? 1 : 0) + ring) | 0;
            b[o + 3] = 255;
        }
    }
    return b;
}

module.exports = { picture: picture };

if (require.main === module) {
    const w = Number(process.argv[2]), h = Number(process.argv[3]);
    if (!(w > 0 && h > 0)) { process.stderr.write('usage: fixture_picture.js W H > out.ppm\n'); process.exitCode = 2; } else {
        const src = picture(w, h), rgb = Buffer.alloc(w * h * 3);
        for (let i = 0, j = 0; i < src.length; i += 4, j += 3) { rgb[j] = src[i]; rgb[j + 1] = src[i + 1]; rgb[j + 2] = src[i + 2]; }
        process.stdout.write(Buffer.concat([Buffer.from('P6\n' + w + ' ' + h + '\n255\n', 'latin1'), rgb]));
    }
}
