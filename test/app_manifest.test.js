// SPDX-License-Identifier: MIT
'use strict';
// apps/cinedrive/app.json follows the kit format and the docs (MGU_COMPATIBILITY §6, §7, §10.3;
// ARCHITECTURE §9.5): park-gate signals are declared and optional, nothing preset, icon current.
const fs = require('fs'), path = require('path'), zlib = require('zlib'), assert = require('assert');
const { describe, it } = require('./run');
const icon = require('../tools/make_icon');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'cinedrive');
const spec = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'app.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

describe('app.json', () => {
    it('identity and version', () => {
        assert.strictEqual(spec.id, 'cinedrive');
        assert.strictEqual(spec.title, 'CINEDRIVE');
        assert.ok(/^\d+\.\d+\.\d+$/.test(spec.version), spec.version);
        assert.strictEqual(spec.version, pkg.version, 'app.json and package.json versions differ');
        assert.deepStrictEqual(spec.mguHmi, ['ID7']);
        assert.ok(/^[A-Z]{4}$/.test(spec.loggingId), 'loggingId must be 4 capital letters');
    });
    it('Russian description says content is not included', () => {
        assert.ok(/[а-яё]/i.test(spec.description), 'description must be Russian');
        assert.ok(/Контент не входит/.test(spec.description));
    });
    it('ADR-0026: the Store description does not ask the user for a TMDB key (it is built in)', () => {
        assert.ok(!/свой ключ TMDB|ключ TMDB позже|укаж\S* ключ TMDB/i.test(spec.description), spec.description);
        assert.ok(/Ключ TMDB[^.]*встроен/.test(spec.description), spec.description);
    });
    it('ADR-0026: user docs no longer tell the user to get or type a TMDB key', () => {
        const rd = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
        const stale = /мастер[^\n]*попросит ключ TMDB|asks for the TMDB key|ключ TMDB позже|TMDB key later|введите ключ TMDB|your own TMDB key|свой ключ TMDB|\*\*ключ TMDB\*\*|\*\*TMDB API key\*\*|→ TMDB key →/i;
        ['README.md', 'docs/INSTALL.md', 'docs/UI.md', 'docs/CAR_TEST_PLAN.md'].forEach(f => {
            const m = stale.exec(rd(f));
            assert.strictEqual(m, null, f + ': ' + (m && m[0]));
        });
    });
    it('resource limits within documented defaults', () => {
        assert.ok(spec.maxDiskUsage > 0 && spec.maxDiskUsage <= 32 * 1024 * 1024);
        assert.ok(spec.cpuLimit > 0 && spec.cpuLimit <= 60);
        assert.ok(spec.memoryKB > 0 && spec.memoryKB <= 196608);
    });
    it('declares the park-gate signals, all _optional', () => {
        const sig = spec.signals || {};
        const speed = sig['de.bmw.infotainment.vehicle.Vehicle2'];
        const gear = sig['de.bmw.infrastructure.VehicleInformation'];
        assert.ok(speed && speed.statusCarSpeed2, 'speed signal missing');
        assert.ok(gear && gear.statusGearboxDrive && gear.DataPowerTrain2, 'selector signals missing');
        Object.keys(sig).forEach(iface => assert.ok(typeof sig[iface]._optional === 'string' && sig[iface]._optional.length > 0, iface + ' must be _optional'));
    });
    it('no internet permission, no URLs, no keys', () => {
        assert.ok(!spec.internet, 'the UI app never opens network connections (ARCHITECTURE §2)');
        const text = JSON.stringify(spec);
        assert.ok(!/https?:\/\//i.test(text), 'URL in app.json');
        assert.ok(!/api[_-]?key|token|password/i.test(text), 'credential-like field in app.json');
        assert.deepStrictEqual(spec.config, {});
    });
    it('has one canvas screen MAIN', () => {
        assert.ok(Array.isArray(spec.screens) && spec.screens.length >= 1);
        assert.strictEqual(spec.screens[0].name, 'MAIN');
        assert.strictEqual(spec.screens[0].kind, 'canvas');
    });
});

// Decoded RGBA of an 8-bit RGBA, non-interlaced PNG written with filter 0 (make_icon.js output).
function pixels(png) {
    const idat = [];
    let w = 0, h = 0;
    for (let at = 8; at < png.length;) {
        const len = png.readUInt32BE(at), type = png.toString('ascii', at + 4, at + 8), data = png.slice(at + 8, at + 8 + len);
        if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); assert.strictEqual(data[9], 6, 'RGBA expected'); }
        if (type === 'IDAT') idat.push(data);
        at += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * 4, out = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y++) {
        assert.strictEqual(raw[y * (stride + 1)], 0, 'filter 0 expected');
        raw.copy(out, y * stride, y * (stride + 1) + 1, (y + 1) * (stride + 1));
    }
    return out;
}

describe('icon.png', () => {
    it('is the current output of tools/make_icon.js (140x140 RGBA)', () => {
        const committed = fs.readFileSync(path.join(APP_DIR, 'icon.png'));
        assert.strictEqual(committed.readUInt32BE(16), 140);
        assert.strictEqual(committed.readUInt32BE(20), 140);
        assert.ok(pixels(committed).equals(icon.rasterize()), 'icon.png is stale; run: node tools/make_icon.js');
        assert.ok(committed.length <= 128 * 1024, 'catalog icons are <= 128 KiB (MGU_COMPATIBILITY §10.2)');
    });
});
