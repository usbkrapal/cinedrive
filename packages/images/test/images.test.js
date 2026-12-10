// SPDX-License-Identifier: MIT
'use strict';
// packages/images: JPEG/PNG decoders on untrusted input, resize/geometry, the RGBA disk store and
// image.get over a loopback HTTP server. All pictures are synthetic FIXTUREs (fixtures/images/README.md).
const assert = require('assert'), fs = require('fs'), path = require('path'), http = require('http'), zlib = require('zlib');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const J = require('../jpeg_decoder');
const { decodePng } = require('../png_decoder');
const R = require('../image_resize');
const { createImageStore } = require('../image_store');
const { createImageService } = require('../image_service');
const { createCancelSource } = require('../../networking/cancel_token');
const { encodeJpeg } = require('./fake_jpeg_encoder');
const { picture } = require('./fixture_picture');
const { encodePng, decodePng: decodeTrustedPng, crc32 } = require('../../ui/png_codec');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');

const FIX = path.resolve(__dirname, '..', '..', '..', 'fixtures', 'images');

function synth(w, h) {
    const b = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        b[o] = (x * 255 / Math.max(1, w - 1)) | 0; b[o + 1] = (y * 255 / Math.max(1, h - 1)) | 0; b[o + 2] = 128 + Math.round(60 * Math.sin(x / 5)); b[o + 3] = 255;
    }
    return b;
}
function psnr(a, b) {
    let se = 0, n = 0;
    for (let i = 0; i < a.length; i++) { if (i % 4 === 3) continue; const e = a[i] - b[i]; se += e * e; n++; }
    return se === 0 ? 99 : 10 * Math.log10(255 * 255 / (se / n));
}
function rejectsCode(p, re) {
    return p.then(() => { throw new assert.AssertionError({ message: 'expected a rejection' }); }, e => { if (e instanceof assert.AssertionError) throw e; assert.ok(re.test(String(e.code)), String(e.code) + ' ' + e.message); return e; });
}
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, c]);
}
function pngOf(w, h, depth, ctype, raw, extra) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth; ihdr[9] = ctype;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)].concat(extra || [], [chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

describe('images/jpeg_decoder', () => {
    it('decodes a sips-made 4:2:0 baseline JPEG like macOS ImageIO does (PSNR ≥ 35 dB)', () => {
        const d = J.decodeJpeg(fs.readFileSync(path.join(FIX, 'fixture_small_97x61.jpg')));
        const ref = decodeTrustedPng(fs.readFileSync(path.join(FIX, 'fixture_small_97x61.ref.png')));
        assert.strictEqual(d.w, 97); assert.strictEqual(d.h, 61);
        assert.ok(psnr(d.rgba, ref.rgba) >= 35, 'psnr ' + psnr(d.rgba, ref.rgba));
    });
    it('decodes a 300x450 poster quickly, async with yields', async () => {
        const buf = fs.readFileSync(path.join(FIX, 'fixture_poster_300x450.jpg'));
        assert.deepStrictEqual(J.jpegInfo(buf), { w: 300, h: 450, components: 3, progressive: false });
        const d = await J.decodeJpegAsync(buf, { sliceMs: 1 });
        assert.strictEqual(d.rgba.length, 300 * 450 * 4);
        assert.deepStrictEqual(d.rgba, J.decodeJpeg(buf).rgba);
    });
    it('grayscale, 4:4:4, 4:2:0, restart intervals and long Huffman codes', () => {
        const w = 53, h = 37, src = synth(w, h);
        [{}, { subsample: false }, { restart: 3 }, { restart: 1, subsample: false }, { quality: 50 }].forEach(o => {
            const d = J.decodeJpeg(encodeJpeg(src, w, h, o));
            assert.ok(psnr(d.rgba, src) > 35, JSON.stringify(o) + ' psnr ' + psnr(d.rgba, src));
        });
        const g = J.decodeJpeg(encodeJpeg(src, w, h, { gray: true }));
        assert.strictEqual(g.rgba[0], g.rgba[1]);
        assert.strictEqual(g.rgba[3], 255);
    });
    it('refuses arithmetic coding, lossless, CMYK-like and oversized images without allocating them', () => {
        const src = synth(16, 16);
        assert.throws(() => J.decodeJpeg(encodeJpeg(src, 16, 16, { sof: 0xc9 })), e => e.code === 'EJPEG_UNSUPPORTED' && /arithmetic/.test(e.message));
        assert.throws(() => J.decodeJpeg(encodeJpeg(src, 16, 16, { sof: 0xc3 })), e => e.code === 'EJPEG_UNSUPPORTED' && /lossless/.test(e.message));
        const big = encodeJpeg(src, 16, 16);
        const sof = big.indexOf(Buffer.from([0xff, 0xc0]));
        const huge = Buffer.from(big); huge[sof + 5] = 0xff; huge[sof + 6] = 0xff; huge[sof + 7] = 0xff; huge[sof + 8] = 0xff;
        assert.throws(() => J.decodeJpeg(huge), e => e.code === 'EJPEG_TOO_LARGE');
        assert.throws(() => J.decodeJpeg(Buffer.from('not a jpeg at all')), e => e.code === 'EJPEG');
    });
    it('truncated and randomly corrupted files throw EJPEG* or decode; never hang or crash', () => {
        const base = encodeJpeg(synth(40, 24), 40, 24, { restart: 2 });
        for (let cut = 2; cut < base.length; cut += 7) {
            try { J.decodeJpeg(base.slice(0, cut)); } catch (e) { assert.ok(/^EJPEG/.test(e.code), 'cut ' + cut + ': ' + e.code + ' ' + e.message); }
        }
        let seed = 12345;
        const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
        const started = Date.now();
        for (let i = 0; i < 300; i++) {
            const b = Buffer.from(base);
            for (let k = 0; k < 1 + rnd() % 6; k++) b[rnd() % b.length] = rnd() & 255;
            try { const d = J.decodeJpeg(b, { maxPixels: 1000000 }); assert.strictEqual(d.rgba.length, d.w * d.h * 4); } catch (e) { assert.ok(/^EJPEG/.test(e.code), 'mutation ' + i + ': ' + e.code + ' ' + e.message); }
        }
        assert.ok(Date.now() - started < 20000, 'fuzz loop bounded');
    });
});

describe('images/jpeg_decoder: progressive (SOF2)', () => {
    const rd = n => fs.readFileSync(path.join(FIX, n));
    /** A progressive file of one 8x8 grey component with `n` DC refinement scans (they need no Huffman table). */
    function manyScans(n) {
        const seg = (m, body) => { const len = body.length + 2; return [0xff, m, len >> 8, len & 255].concat(body); };
        let b = [0xff, 0xd8].concat(seg(0xdb, [0].concat(new Array(64).fill(1))), seg(0xc2, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]));
        for (let i = 0; i < n; i++) b = b.concat(seg(0xda, [1, 1, 0x00, 0, 0, 0x10]), [0x00]);
        return Buffer.from(b.concat([0xff, 0xd9]));
    }

    it('decodes to exactly the pixels of the same picture as baseline (jpegtran pairs: 4:2:0, 4:4:4 + restarts, grey, 4:2:2 deep refinement)', () => {
        ['420', '444r', 'gray', '422s'].forEach(v => {
            const prog = rd('fixture_prog_' + v + '_prog.jpg'), base = rd('fixture_prog_' + v + '_base.jpg');
            assert.strictEqual(J.jpegInfo(prog).progressive, true, v);
            assert.strictEqual(J.jpegInfo(base).progressive, false, v);
            const p = J.decodeJpeg(prog), b = J.decodeJpeg(base);
            assert.deepStrictEqual([p.w, p.h], [161, 121], v);
            assert.ok(p.rgba.equals(b.rgba), v + ': progressive and baseline differ, psnr ' + psnr(p.rgba, b.rgba));
            if (v !== 'gray') assert.ok(psnr(p.rgba, picture(161, 121)) > 28, v + ' psnr vs source ' + psnr(p.rgba, picture(161, 121)));
        });
    });
    it('the sips-made picture made progressive matches macOS ImageIO like the baseline one (PSNR ≥ 35 dB)', () => {
        const p = J.decodeJpeg(rd('fixture_small_97x61_prog.jpg'));
        const ref = decodeTrustedPng(rd('fixture_small_97x61.ref.png'));
        assert.ok(psnr(p.rgba, ref.rgba) >= 35, 'psnr ' + psnr(p.rgba, ref.rgba));
        assert.ok(p.rgba.equals(J.decodeJpeg(rd('fixture_small_97x61.jpg')).rgba));
    });
    it('a 500 px poster and a 1280 px backdrop (cjpeg -progressive) decode async in slices, equal to sync', async () => {
        for (const f of [['fixture_prog_poster_500x750.jpg', 500, 750], ['fixture_prog_backdrop_1280x720.jpg', 1280, 720]]) {
            const buf = rd(f[0]);
            let turns = 0, longest = 0, last = Date.now();
            const tick = () => { const t = Date.now(); longest = Math.max(longest, t - last); last = t; turns++; };
            const timer = setInterval(tick, 1);
            const d = await J.decodeJpegAsync(buf, { sliceMs: 8 });
            clearInterval(timer);
            assert.deepStrictEqual([d.w, d.h], [f[1], f[2]]);
            assert.ok(psnr(d.rgba, picture(f[1], f[2])) > 29, f[0] + ' psnr ' + psnr(d.rgba, picture(f[1], f[2])));
            assert.ok(d.rgba.equals(J.decodeJpeg(buf).rgba), f[0] + ' async = sync');
            assert.ok(turns >= 3, f[0] + ': the event loop got turns (' + turns + ')');
            // a loose bound (shared CI machines); the measured gaps are in STATUS.md (dev/jpeg_bench.js)
            assert.ok(longest < 500, f[0] + ': longest event-loop gap ' + longest + ' ms');
        }
    });
    it('caps: progressive ≤ 4 Mpx (coefficients are kept until the last scan), ≤ 64 scans', () => {
        const big = Buffer.from(rd('fixture_prog_420_prog.jpg'));
        const sof = big.indexOf(Buffer.from([0xff, 0xc2]));
        big.writeUInt16BE(2100, sof + 5); big.writeUInt16BE(2100, sof + 7);        // 4.41 Mpx
        assert.throws(() => J.decodeJpeg(big), e => e.code === 'EJPEG_TOO_LARGE');
        assert.throws(() => J.decodeJpeg(big, { maxProgressivePixels: 5000000 }), e => /^EJPEG/.test(e.code) && e.code !== 'EJPEG_TOO_LARGE');
        const ok = J.decodeJpeg(manyScans(64));
        assert.deepStrictEqual([ok.w, ok.h, ok.rgba[0]], [8, 8, 128]);
        assert.throws(() => J.decodeJpeg(manyScans(65)), e => e.code === 'EJPEG' && /too many scans/.test(e.message));
    });
    it('bad progressive scan headers, truncation and random corruption throw EJPEG* or decode; never hang', () => {
        const base = rd('fixture_prog_422s_prog.jpg');
        const sos = base.indexOf(Buffer.from([0xff, 0xda]));
        const bad = Buffer.from(base);
        bad[sos + 4 + 1 + bad[sos + 4] * 2] = 5;            // the first scan (DC, Ss = Se = 0) gets Ss = 5 > Se
        assert.throws(() => J.decodeJpeg(bad), e => e.code === 'EJPEG' && /progressive scan/.test(e.message));
        for (let cut = 2; cut < base.length; cut += 97) {
            try { J.decodeJpeg(base.slice(0, cut)); } catch (e) { assert.ok(/^EJPEG/.test(e.code), 'cut ' + cut + ': ' + e.code + ' ' + e.message); }
        }
        let seed = 777;
        const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
        const started = Date.now();
        ['fixture_prog_420_prog.jpg', 'fixture_prog_444r_prog.jpg', 'fixture_prog_422s_prog.jpg'].forEach(n => {
            const src = rd(n);
            for (let i = 0; i < 150; i++) {
                const b = Buffer.from(src);
                for (let k = 0; k < 1 + rnd() % 6; k++) b[rnd() % b.length] = rnd() & 255;
                try { const d = J.decodeJpeg(b, { maxPixels: 1000000 }); assert.strictEqual(d.rgba.length, d.w * d.h * 4); } catch (e) { assert.ok(/^EJPEG/.test(e.code), n + ' mutation ' + i + ': ' + e.code + ' ' + e.message); }
            }
        });
        assert.ok(Date.now() - started < 30000, 'fuzz loop bounded');
    });
});

describe('images/png_decoder (untrusted)', () => {
    it('RGBA, RGB, grey, grey+alpha, palette with tRNS, 16-bit and sub-byte depths', async () => {
        const src = synth(9, 7);
        src[3] = 0; src[7] = 100;
        const d = await decodePng(encodePng(9, 7, src));
        assert.deepStrictEqual(d.rgba, src);
        const rows = (w, h, bpr, fill) => { const b = Buffer.alloc((bpr + 1) * h); for (let y = 0; y < h; y++) for (let i = 0; i < bpr; i++) b[y * (bpr + 1) + 1 + i] = fill(y, i); return b; };
        const rgb = await decodePng(pngOf(2, 2, 8, 2, rows(2, 2, 6, (y, i) => 10 * i + y)));
        assert.deepStrictEqual(Array.from(rgb.rgba.slice(0, 8)), [0, 10, 20, 255, 30, 40, 50, 255]);
        const g16 = await decodePng(pngOf(2, 1, 16, 0, rows(2, 1, 4, (y, i) => [0xab, 0xcd, 0x12, 0x34][i])));
        assert.deepStrictEqual(Array.from(g16.rgba), [0xab, 0xab, 0xab, 255, 0x12, 0x12, 0x12, 255]);
        const ga = await decodePng(pngOf(1, 1, 8, 4, rows(1, 1, 2, (y, i) => [77, 128][i])));
        assert.deepStrictEqual(Array.from(ga.rgba), [77, 77, 77, 128]);
        const plte = chunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0])), trns = chunk('tRNS', Buffer.from([0]));
        const pal = await decodePng(pngOf(4, 1, 2, 3, rows(4, 1, 1, () => 0x14), [plte, trns]));          // 00 01 01 00
        assert.deepStrictEqual(Array.from(pal.rgba), [255, 0, 0, 0, 0, 255, 0, 255, 0, 255, 0, 255, 255, 0, 0, 0]);
        const g1 = await decodePng(pngOf(8, 1, 1, 0, rows(8, 1, 1, () => 0xa5)));
        assert.deepStrictEqual(Array.from(g1.rgba).filter((v, i) => i % 4 === 0), [255, 0, 255, 0, 0, 255, 0, 255]);
    });
    it('a zlib bomb stops at the declared size (EPNG_INFLATE), on every Node version', async () => {
        const bomb = pngOf(16, 16, 8, 6, Buffer.alloc(64 * 1024 * 1024));          // 64 MiB of zeros, 16x16 declared
        assert.ok(bomb.length < 200000);
        await rejectsCode(decodePng(bomb), /^EPNG_INFLATE$/);
    });
    it('refuses interlaced, oversized, truncated and malformed files', async () => {
        const ok = encodePng(4, 4, synth(4, 4));
        const inter = Buffer.from(ok); inter[28] = 1;
        await rejectsCode(decodePng(inter), /^EPNG/);
        await rejectsCode(decodePng(pngOf(100000, 100000, 8, 6, Buffer.alloc(10))), /^EPNG_TOO_LARGE$/);
        await rejectsCode(decodePng(pngOf(4, 4, 8, 6, Buffer.alloc(10))), /^EPNG$/);
        await rejectsCode(decodePng(ok.slice(0, ok.length - 20)), /^EPNG/);
        await rejectsCode(decodePng(Buffer.from('definitely not a png file, but long enough to pass the length check')), /^EPNG$/);
    });
});

/** FIXTURE encoder for the test: rows filtered with filter type (y % 5), i.e. all of 0-4. */
function filteredRaw(rowsData, rowBytes, step) {
    const h = rowsData.length / rowBytes, out = Buffer.alloc((rowBytes + 1) * h);
    const pa = (a, b, c) => { const p = a + b - c, x = Math.abs(p - a), y = Math.abs(p - b), z = Math.abs(p - c); return x <= y && x <= z ? a : y <= z ? b : c; };
    for (let y = 0; y < h; y++) {
        const ft = y % 5; out[y * (rowBytes + 1)] = ft;
        for (let i = 0; i < rowBytes; i++) {
            const cur = rowsData[y * rowBytes + i];
            const a = i >= step ? rowsData[y * rowBytes + i - step] : 0, b = y > 0 ? rowsData[(y - 1) * rowBytes + i] : 0, c = y > 0 && i >= step ? rowsData[(y - 1) * rowBytes + i - step] : 0;
            const pred = ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? (a + b) >> 1 : pa(a, b, c);
            out[y * (rowBytes + 1) + 1 + i] = (cur - pred) & 255;
        }
    }
    return out;
}

describe('images/png_decoder: filters, slicing and caps', () => {
    it('unfilters filter types 0-4 in place (8-bit RGBA and 16-bit RGB)', async () => {
        const w = 13, h = 11, src = synth(w, h);
        for (let i = 3; i < src.length; i += 4) src[i] = (i * 7) & 255;
        const d8 = await decodePng(pngOf(w, h, 8, 6, filteredRaw(src, w * 4, 4)));
        assert.deepStrictEqual(d8.rgba, src);
        const rgb16 = Buffer.alloc(w * h * 6);
        for (let p = 0; p < w * h; p++) for (let k = 0; k < 3; k++) { rgb16[p * 6 + k * 2] = src[p * 4 + k]; rgb16[p * 6 + k * 2 + 1] = (p * 31 + k) & 255; }
        const d16 = await decodePng(pngOf(w, h, 16, 2, filteredRaw(rgb16, w * 6, 6)));
        for (let p = 0; p < w * h; p++) for (let k = 0; k < 3; k++) assert.strictEqual(d16.rgba[p * 4 + k], src[p * 4 + k]);
    });
    it('a big PNG decodes in slices: the event loop gets turns while it runs', async function () {
        this.timeout(20000);
        const w = 1500, h = 1500;
        const raw = Buffer.alloc((w * 4 + 1) * h);
        for (let y = 0; y < h; y++) raw[y * (w * 4 + 1)] = 2;             // filter "up" on every row
        let turns = 0;
        const iv = setInterval(() => { turns++; }, 0);
        const d = await decodePng(pngOf(w, h, 8, 6, raw), { sliceMs: 1 });
        clearInterval(iv);
        assert.strictEqual(d.rgba.length, w * h * 4);
        assert.ok(turns >= 3, 'timers ran during the decode: ' + turns);
    });
    it('PNG pixel cap is 4 Mpx by default (lower than JPEG), canceled decode rejects ECANCELED', async () => {
        await rejectsCode(decodePng(pngOf(2001, 2000, 8, 6, Buffer.alloc(10))), /^EPNG_TOO_LARGE$/);
        const ac = { aborted: false, addEventListener: () => {}, removeEventListener: () => {} };
        const w = 1000, h = 1000;
        const p = decodePng(pngOf(w, h, 8, 6, Buffer.alloc((w * 4 + 1) * h)), { signal: ac, sliceMs: 1 });
        setImmediate(() => { ac.aborted = true; });
        await rejectsCode(p, /^ECANCELED$/);
    });
    it('resizeSteps/premultiplySteps give the same result as the sync calls', () => {
        const { runSync } = require('../slice_runner');
        const src = synth(40, 30);
        for (let i = 3; i < src.length; i += 4) src[i] = i & 255;
        const a = R.premultiply(Buffer.from(src)), b = runSync(R.premultiplySteps(Buffer.from(src)));
        assert.deepStrictEqual(a, b);
        assert.deepStrictEqual(R.resize(a, 40, 30, null, 17, 11), runSync(R.resizeSteps(a, 40, 30, null, 17, 11)));
    });
});

describe('images/image_resize', () => {
    it('geometry: cover crops to the exact box, contain keeps the aspect, none caps at 1024', () => {
        assert.deepStrictEqual(R.geometry(500, 750, { fit: 'cover', w: 200, h: 200 }), { crop: { x: 0, y: 125, w: 500, h: 500 }, dw: 200, dh: 200 });
        const c = R.geometry(500, 750, { fit: 'contain', w: 200, h: 200 });
        assert.strictEqual(c.dh, 200); assert.strictEqual(c.dw, 133);
        assert.deepStrictEqual(R.geometry(3000, 1500, { fit: 'none' }).dw, 1024);
        assert.strictEqual(R.geometry(92, 138, { fit: 'contain', w: 300 }).dw, 300);
    });
    it('area downscale of a flat picture stays flat; premultiply', () => {
        const src = Buffer.alloc(30 * 20 * 4, 200);
        const out = R.resize(src, 30, 20, { x: 0, y: 0, w: 30, h: 20 }, 7, 5);
        assert.ok(out.every(v => v === 200));
        const up = R.resize(src, 30, 20, { x: 0, y: 0, w: 30, h: 20 }, 61, 41);
        assert.strictEqual(up.length, 61 * 41 * 4);
        assert.ok(up.every(v => v === 200));
        const p = R.premultiply(Buffer.from([200, 100, 50, 128]));
        assert.deepStrictEqual(Array.from(p), [100, 50, 25, 128]);
    });
});

describe('images/image_store', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cd-imgstore-'); });
    after(() => tmp.rmrf(dir));
    it('writes 0640 files, evicts least recently used over the budget, clears, empties at open', () => {
        const st = createImageStore({ dir: path.join(dir, 'img'), maxBytes: 3 * 400 });
        st.open();
        const px = Buffer.alloc(10 * 10 * 4, 9);
        ['a1', 'b2', 'c3'].forEach(k => st.put(k, { w: 10, h: 10 }, px));
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(dir, 'img', 'a1.rgba')).mode & 0o777, 0o640);
        assert.ok(st.get('a1'));                     // a1 is now the most recent
        st.put('d4', { w: 10, h: 10 }, px);
        assert.strictEqual(st.get('b2'), null, 'b2 evicted');
        assert.ok(st.get('a1') && st.get('c3') && st.get('d4'));
        assert.strictEqual(st.clear(), 1200);
        st.put('e5', { w: 10, h: 10 }, px);
        const again = createImageStore({ dir: path.join(dir, 'img') });
        again.open();
        assert.ok(!fs.existsSync(path.join(dir, 'img', 'e5.rgba')), 'files of an earlier run are removed');
    });
});

describe('images/image_service over loopback HTTP', () => {
    let dir, server, origin, hits = 0, closedHang = 0;
    const hanging = [];
    const jpeg = fs.readFileSync(path.join(FIX, 'fixture_poster_300x450.jpg'));
    before(async () => {
        dir = tmp.mkdtemp('cd-imgsvc-');
        server = http.createServer((req, res) => {
            hits++;
            if (req.url === '/t/p/w342/fixturePoster1.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(jpeg); return; }
            if (req.url === '/t/p/w92/fixtureLogo.png') { res.writeHead(200); res.end(encodePng(20, 10, synth(20, 10))); return; }
            if (req.url === '/t/p/w342/fixtureProgressive.jpg') { res.writeHead(200); res.end(fs.readFileSync(path.join(FIX, 'fixture_prog_poster_500x750.jpg'))); return; }
            if (req.url === '/t/p/w342/fixtureArithmetic.jpg') { res.writeHead(200); res.end(encodeJpeg(synth(16, 16), 16, 16, { sof: 0xc9 })); return; }
            if (req.url === '/t/p/w342/fixtureHuge.jpg') { res.writeHead(200); res.end(Buffer.alloc(3 * 1024 * 1024, 1)); return; }
            if (/^\/t\/p\/w342\/fixtureHang\d+\.jpg$/.test(req.url)) { hanging.push(res); req.on('close', () => { closedHang++; }); return; }   // a host that never answers
            res.writeHead(404); res.end();
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        origin = 'http://127.0.0.1:' + server.address().port;
    });
    after(async () => { hanging.forEach(r => { try { r.destroy(); } catch (e) { /* ignore */ } }); await new Promise(r => server.close(r)); tmp.rmrf(dir); });

    function svc() {
        const store = createImageStore({ dir: path.join(dir, 'img') });
        store.open();
        const adapter = createNodeHttpAdapter({ map: { 'https://image.tmdb.org': origin } });
        return { store: store, s: createImageService({ store: store, http: adapter }), adapter: adapter };
    }

    it('fetches, decodes, crops to cover and writes premultiplied RGBA; second call is a cache hit', async () => {
        const x = svc();
        const r = await x.s.get({ path: '/fixturePoster1.jpg', size: 'w342', w: 200, h: 200, fit: 'cover' });
        assert.deepStrictEqual([r.w, r.h, r.stride, r.bytes, r.format, r.premultiplied], [200, 200, 800, 160000, 'rgba8888', true]);
        assert.strictEqual(fs.statSync(r.file).size, 160000);
        assert.ok(/^img_[0-9a-f]{40}$/.test(r.key));
        const before1 = hits;
        const again = await x.s.get({ path: '/fixturePoster1.jpg', size: 'w342', w: 200, h: 200, fit: 'cover' });
        assert.strictEqual(again.file, r.file);
        assert.strictEqual(hits, before1, 'no second fetch');
        assert.ok(x.adapter.seen.every(q => !/api_key|Authorization/i.test(q.url + JSON.stringify(q.headers || {}))), 'image requests carry no key');
    });
    it('ADR-0031: only the official picture host; an imageBase option is ignored; a redirect is not followed', async () => {
        const store = createImageStore({ dir: path.join(dir, 'img-base') });
        store.open();
        const sent = [];
        let answer = { status: 302, headers: { location: 'https://evil.fixture.invalid/x.jpg' }, body: Buffer.alloc(0) };
        const s = createImageService({ store: store, http: { request: o => { sent.push(o); return Promise.resolve(answer); } }, imageBase: () => 'https://evil.fixture.invalid/t/p' });
        const get = () => s.get({ path: '/fixtureRedirect.jpg', size: 'w342', fit: 'cover' }).then(() => null, e => e.ipcCode);
        assert.strictEqual(await get(), 'upstream');
        answer = { status: 200, headers: {}, body: Buffer.alloc(10), url: 'https://evil.fixture.invalid/x.jpg' };
        assert.strictEqual(await get(), 'upstream', 'an answer from another host is refused');
        assert.deepStrictEqual(sent.map(o => [o.url, o.followRedirects]), [['https://image.tmdb.org/t/p/w342/fixtureRedirect.jpg', false], ['https://image.tmdb.org/t/p/w342/fixtureRedirect.jpg', false]]);
    });
    it('network failures keep their kind: dns, tls, unreachable (contract 1.1)', async () => {
        const store = createImageStore({ dir: path.join(dir, 'img-netkind') });
        store.open();
        let fail = null;
        const s = createImageService({ store: store, http: { request: () => Promise.reject(fail) } });
        const kind = async f => { fail = f; return s.get({ path: '/fixtureNet.jpg', size: 'w342', fit: 'cover' }).then(() => null, e => e.ipcCode); };
        assert.strictEqual(await kind(Object.assign(new Error('lookup'), { code: 'ENET', dns: true, cause: 'ENOTFOUND' })), 'dns');
        assert.strictEqual(await kind(Object.assign(new Error('cert'), { code: 'ENET', tls: true, cause: 'CERT_HAS_EXPIRED' })), 'tls');
        assert.strictEqual(await kind(Object.assign(new Error('refused'), { code: 'ENET', cause: 'ECONNREFUSED' })), 'unreachable');
    });
    it('a host that never answers: work is bounded (busy beyond maxJobs, ≤ maxFetches requests) and aborted when the last waiter leaves', async () => {
        const store = createImageStore({ dir: path.join(dir, 'img-hang') });
        store.open();
        const s = createImageService({ store: store, http: createNodeHttpAdapter({ map: { 'https://image.tmdb.org': origin } }), maxJobs: 6, maxFetches: 2 });
        const sources = [], pending = [];
        const before0 = hanging.length;
        for (let i = 0; i < 6; i++) {
            const src = createCancelSource();
            sources.push(src);
            pending.push(s.get({ path: '/fixtureHang' + i + '.jpg', size: 'w342', fit: 'cover' }, src.token).then(() => 'ok', e => e.ipcCode));
        }
        // the same key again shares the job (a second waiter), it is not a new job
        const twin = createCancelSource();
        const twinP = s.get({ path: '/fixtureHang0.jpg', size: 'w342', fit: 'cover' }, twin.token).then(() => 'ok', e => e.ipcCode);
        const busy = await s.get({ path: '/fixtureHang9.jpg', size: 'w342', fit: 'cover' }).then(() => null, e => e.ipcCode);
        assert.strictEqual(busy, 'busy');
        for (let i = 0; i < 50 && hanging.length - before0 < 2; i++) await new Promise(r => setTimeout(r, 10));
        await new Promise(r => setTimeout(r, 50));
        assert.strictEqual(hanging.length - before0, 2, 'only maxFetches requests reach the host');
        assert.strictEqual(s.stats().jobs, 6);
        // one of two waiters leaves: the job goes on
        sources[0].cancel('timeout');
        assert.strictEqual(s.stats().jobs, 6);
        twin.cancel('timeout');
        sources.slice(1).forEach(src => src.cancel('timeout'));
        assert.deepStrictEqual(await Promise.all(pending.concat([twinP])), ['canceled', 'canceled', 'canceled', 'canceled', 'canceled', 'canceled', 'canceled']);
        assert.strictEqual(s.stats().jobs, 0, 'no zombie work after every caller left');
        assert.strictEqual(s.stats().aborted, 6);
        for (let i = 0; i < 100 && closedHang < 2; i++) await new Promise(r => setTimeout(r, 10));
        assert.ok(closedHang >= 2, 'the hanging fetches were aborted (' + closedHang + ')');
        // and the service still works
        const ok = await s.get({ path: '/fixturePoster1.jpg', size: 'w342', w: 40, h: 40, fit: 'cover' });
        assert.strictEqual(ok.w, 40);
    });
    it('an unsupported JPEG (arithmetic coding) is downloaded once an hour, not on every retry, and the log says why', async () => {
        const store = createImageStore({ dir: path.join(dir, 'img-bad') });
        store.open();
        let now = 1000, fetched = 0, body = encodeJpeg(synth(16, 16), 16, 16, { sof: 0xc9 }), status = 200;
        const warned = [];
        const s = createImageService({ store: store, clock: () => now, log: { warn: (m, f) => warned.push(m + ': ' + f.why), debug() {}, info() {} },
            http: { request: () => { fetched++; return Promise.resolve({ status: status, body: body }); } } });
        const get = p => s.get({ path: p, size: 'w342', w: 8, h: 8, fit: 'cover' }).then(() => 'ok', e => e.ipcCode);
        assert.strictEqual(await get('/fixtureA.jpg'), 'upstream');
        assert.strictEqual(fetched, 2, 'the asked size and one smaller size');
        assert.strictEqual(await get('/fixtureA.jpg'), 'upstream');
        assert.strictEqual(fetched, 2, 'no second download');
        assert.strictEqual(await get('/fixtureB.jpg'), 'upstream');
        assert.deepStrictEqual(warned, ['picture not usable: JPEG: unsupported arithmetic-coded JPEG', 'picture not usable: unsupported image format at w342, trying w300']);
        const detail = await s.get({ path: '/fixtureA.jpg', size: 'w342', w: 8, h: 8, fit: 'cover' }).then(() => null, e => e.ipcDetail);
        assert.strictEqual(detail, 'unsupported image format', 'the UI keeps its placeholder on this detail');
        now += 3600000;
        body = jpeg;
        assert.strictEqual(await get('/fixtureA.jpg'), 'ok', 'asked again after an hour');
        // broken data and HTTP errors are transient: asked again at once
        body = jpeg.slice(0, 400);
        assert.strictEqual(await get('/fixtureC.jpg'), 'upstream');
        status = 503;
        assert.strictEqual(await get('/fixtureC.jpg'), 'upstream');
        status = 200; body = jpeg;
        assert.strictEqual(await get('/fixtureC.jpg'), 'ok');
        assert.ok(warned.indexOf('picture not usable: HTTP 503') > 0, warned.join());
    });
    it('a size that cannot be used is fetched once more at the next smaller size, which is then remembered', async () => {
        const store = createImageStore({ dir: path.join(dir, 'img-smaller') });
        store.open();
        const asked = [], warned = [];
        const arith = encodeJpeg(synth(16, 16), 16, 16, { sof: 0xc9 });
        const answer = {
            '/w342/fixtureArith.jpg': { status: 200, body: arith }, '/w300/fixtureArith.jpg': { status: 200, body: jpeg },
            '/w1280/fixtureBig.jpg': Promise.reject(Object.assign(new Error('big'), { code: 'ETOOBIG' })), '/w780/fixtureBig.jpg': { status: 200, body: jpeg },
            '/w500/fixtureRefused.jpg': { status: 400, body: Buffer.alloc(0) }, '/w342/fixtureRefused.jpg': { status: 200, body: jpeg },
            '/w342/fixtureGone.jpg': { status: 200, body: arith }, '/w300/fixtureGone.jpg': { status: 404, body: Buffer.alloc(0) },
            '/w92/fixtureTiny.jpg': { status: 200, body: arith },
            '/w500/fixtureBusyHost.jpg': { status: 503, body: Buffer.alloc(0) }
        };
        answer['/w1280/fixtureBig.jpg'].catch(() => {});
        const s = createImageService({ store: store, log: { warn: (m, f) => warned.push(f.why), debug() {}, info() {} },
            http: { request: o => { const k = o.url.replace('https://image.tmdb.org/t/p', ''); asked.push(k); return Promise.resolve(answer[k] || { status: 404, body: Buffer.alloc(0) }); } } });
        const get = (p, size) => s.get({ path: p, size: size, w: 30, h: 45, fit: 'cover' }).then(r => r.w + 'x' + r.h, e => e.ipcCode + ' ' + e.ipcDetail);
        assert.strictEqual(await get('/fixtureArith.jpg', 'w342'), '30x45');
        assert.strictEqual(await get('/fixtureBig.jpg', 'w1280'), '30x45');
        assert.strictEqual(await get('/fixtureRefused.jpg', 'w500'), '30x45');
        assert.deepStrictEqual(asked.splice(0), ['/w342/fixtureArith.jpg', '/w300/fixtureArith.jpg', '/w1280/fixtureBig.jpg', '/w780/fixtureBig.jpg', '/w500/fixtureRefused.jpg', '/w342/fixtureRefused.jpg']);
        assert.strictEqual(s.stats().smaller, 3);
        assert.ok(warned.indexOf('image too large at w1280, trying w780') >= 0 && warned.indexOf('image refused at w500, trying w342') >= 0, warned.join());
        // evicted from the store: the size that worked is asked directly
        store.clear();
        assert.strictEqual(await get('/fixtureArith.jpg', 'w342'), '30x45');
        assert.deepStrictEqual(asked.splice(0), ['/w300/fixtureArith.jpg']);
        // the smaller size is missing (404): the asked size's reason is told, nothing remembered
        assert.strictEqual(await get('/fixtureGone.jpg', 'w342'), 'upstream unsupported image format');
        assert.strictEqual(await get('/fixtureGone.jpg', 'w342'), 'upstream unsupported image format');
        assert.strictEqual(asked.splice(0).length, 4);
        // no smaller size than w92: remembered at once
        assert.strictEqual(await get('/fixtureTiny.jpg', 'w92'), 'upstream unsupported image format');
        assert.strictEqual(await get('/fixtureTiny.jpg', 'w92'), 'upstream unsupported image format');
        assert.deepStrictEqual(asked.splice(0), ['/w92/fixtureTiny.jpg']);
        // 5xx is no fault of the size: no smaller size, nothing remembered (the UI backs off)
        assert.strictEqual(await get('/fixtureBusyHost.jpg', 'w500'), 'upstream images HTTP 503');
        assert.deepStrictEqual(asked.splice(0), ['/w500/fixtureBusyHost.jpg']);
    });
    it('PNG with alpha comes out premultiplied; errors map to contract codes', async () => {
        const x = svc();
        const r = await x.s.get({ path: '/fixtureLogo.png', size: 'w92', fit: 'none' });
        assert.deepStrictEqual([r.w, r.h], [20, 10]);
        await rejectsCode(x.s.get({ path: '/missing.jpg', size: 'w342', fit: 'cover' }).catch(e => { throw Object.assign(e, { code: e.ipcCode }); }), /^not_found$/);
        const prog = await x.s.get({ path: '/fixtureProgressive.jpg', size: 'w342', w: 200, h: 300, fit: 'cover' });
        assert.deepStrictEqual([prog.w, prog.h, prog.bytes], [200, 300, 240000], 'a progressive JPEG is shown (0.1.6)');
        const arith = await x.s.get({ path: '/fixtureArithmetic.jpg', size: 'w342', fit: 'cover' }).then(() => null, e => e);
        assert.strictEqual(arith.ipcCode, 'upstream');
        assert.ok(/unsupported/.test(arith.ipcDetail));
        const huge = await x.s.get({ path: '/fixtureHuge.jpg', size: 'w342', fit: 'cover' }).then(() => null, e => e);
        assert.strictEqual(huge.ipcCode, 'upstream');
    });
});
