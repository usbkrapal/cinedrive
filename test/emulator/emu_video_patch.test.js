// SPDX-License-Identifier: MIT
'use strict';
// dev/emu_patches/20_video.js applied to the pinned kit through dev/emu.js staging (skipped without .kit/).
const fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process');
const { describe, it, before, after } = require('../run');
const tmp = require('../lib/tmp');
const emu = require('../../dev/emu');
const patch = require('../../dev/emu_patches/20_video');
const demo = require('../../dev/emu_video_demo/run');

const ROOT = path.resolve(__dirname, '..', '..');

describe('emulator video patch', () => {
    it('is a valid patch module with exact-text patches only for MIT kit files', () => {
        assert.strictEqual(typeof patch.apply, 'function');
        patch.PATCHES.forEach(p => {
            assert.ok(['tools/emu.js', 'emu/web/emu-app.js', 'emu/web/index.html'].indexOf(p.file) >= 0, p.file);
            assert.ok(p.original && p.patched && p.original !== p.patched, p.what);
        });
    });

    it('PLACE: a new w or h drops videos and the replay cache; a scale-only change keeps the video: entries', () => {
        const p = patch.PATCHES.filter(x => /PLACE size/.test(x.what))[0];
        // the patched lines as a function of the kit's locals (c, pl, C, CdVideo)
        const run = new Function('c', 'pl', 'C', 'CdVideo', p.patched);
        const state = () => {
            const C = { res: new Map([['atlas:1', 1], ['video:3', 2], ['img:2', 3]]) }, dropped = [];
            return { C: C, dropped: dropped, v: { dropAll: c => dropped.push(c) } };
        };
        const c = { place: { w: 100, h: 100, s: 1 } };
        let st = state();
        run(c, { w: 100, h: 100, s: 1.5 }, st.C, st.v);
        assert.deepStrictEqual([Array.from(st.C.res.keys()), st.dropped.length], [['video:3'], 0]);
        st = state();
        run(c, { w: 120, h: 100, s: 1 }, st.C, st.v);
        assert.deepStrictEqual([st.C.res.size, st.dropped.length], [0, 1]);
        st = state();
        run(c, { w: 100, h: 100, s: 1 }, st.C, st.v);
        assert.deepStrictEqual([st.C.res.size, st.dropped.length], [3, 0]);
        st = state();
        run({ place: null }, { w: 100, h: 100, s: 1 }, st.C, st.v);
        assert.deepStrictEqual([st.C.res.size, st.dropped.length], [0, 0]);
    });

    describe('staged with the pinned kit', () => {
        let dev;
        before(function () {
            if (!fs.existsSync(path.join(ROOT, '.kit', 'KIT_COMMIT'))) this.skip('no .kit/ (python3 tools/fetch_kit.py)');
            dev = tmp.mkdtemp('cinedrive-dev-video-');
        });
        after(() => { if (dev) tmp.rmrf(dev); });

        it('applies on a fresh kit copy, and the loader reaches the server module', function () {
            this.timeout(60000);
            const o = emu.parseArgs(['--dev-dir', dev, '--no-open']);
            const k = emu.stage(o);
            assert.ok(k.modules.some(m => m.name === '20_video.js'));
            const kit = path.join(dev, 'kit');
            const server = fs.readFileSync(path.join(kit, 'tools', 'emu.js'), 'utf8');
            ["require('./cinedrive-video')", 'CdVideo.http(req, res, u)', '| 2 | 8 | 16, 0, ', 'CdVideo.video(c, u(0), p)', 'CdVideo.drop(c, u(0))', 'CdVideo.dropAll(c)', 'CdVideo.connection(c)', 'CdVideo.closed(c)']
                .forEach(s => assert.ok(server.indexOf(s) >= 0, s));
            const page = fs.readFileSync(path.join(kit, 'emu', 'web', 'emu-app.js'), 'utf8');
            ['window.cinedriveVideo.filter(u8)', 'window.__cdGfx = () => gfx;', 'window.cinedriveVideo.reset(m.app)', 'window.cinedriveVideo.paintInto(g)'].forEach(s => assert.ok(page.indexOf(s) >= 0, s));
            const html = fs.readFileSync(path.join(kit, 'emu', 'web', 'index.html'), 'utf8');
            assert.ok(html.indexOf('/cinedrive/video_page.js') < html.indexOf('emu-app.js'));
            const loaded = require(path.join(kit, 'tools', 'cinedrive-video.js'));
            assert.strictEqual(typeof loaded.create, 'function');
            // the GPL draw engine is untouched: every file under emu/wasm and emu/web/gfx, none added or removed
            const list = (base, rel) => fs.readdirSync(path.join(base, rel)).sort().reduce((a, n) => {
                const r = rel + '/' + n;
                return a.concat(fs.statSync(path.join(base, r)).isDirectory() ? list(base, r) : [r]);
            }, []);
            ['emu/wasm', 'emu/web/gfx'].forEach(d => {
                const orig = list(path.join(ROOT, '.kit', 'kit'), d);
                assert.ok(orig.length > 0, d);
                assert.deepStrictEqual(list(kit, d), orig, d);
                orig.forEach(f => assert.ok(fs.readFileSync(path.join(kit, f)).equals(fs.readFileSync(path.join(ROOT, '.kit', 'kit', f))), f));
            });
            if (Number(process.versions.node.split('.')[0]) >= 12) {
                cp.execFileSync(process.execPath, ['--check', path.join(kit, 'tools', 'emu.js')]);
            }
        });
    });
});

describe('emulator video demo launcher', () => {
    it('parses options', () => {
        const o = demo.parseArgs(['--port', '9100', '--no-open', '--', '--size', '640x360']);
        assert.deepStrictEqual([o.port, o.open, o.writer, o.writerArgs], [9100, false, true, ['--size', '640x360']]);
        assert.strictEqual(demo.parseArgs(['--no-writer']).writer, false);
        assert.throws(() => demo.parseArgs(['--port', '1']), /invalid --port/);
        assert.throws(() => demo.parseArgs(['--x']), /unknown option/);
    });
    it('the demo app manifest is the emulator-only demo', () => {
        const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'dev', 'emu_video_demo', 'app', 'app.json'), 'utf8'));
        assert.strictEqual(spec.id, demo.APP);
        assert.ok(/emulator only/i.test(spec.description));
    });
});
