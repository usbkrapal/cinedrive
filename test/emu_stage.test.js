// SPDX-License-Identifier: MIT
'use strict';
// dev/emu.js staging: built-in dev patches apply to the pinned kit, and dev/emu_patches-style
// modules are loaded through the hook. Skipped when .kit/ is absent (run python3 tools/fetch_kit.py).
const fs = require('fs'), path = require('path'), assert = require('assert');
const { describe, it, before, after } = require('./run');
const emu = require('../dev/emu');
const { applyPatch } = require('../dev/lib/kit_patch');
const tmp = require('./lib/tmp');

const ROOT = path.resolve(__dirname, '..');
const KIT = path.join(ROOT, '.kit');

describe('dev/lib/kit_patch.js', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cinedrive-patch-'); fs.writeFileSync(path.join(dir, 'a.js'), 'one two three'); });
    after(() => tmp.rmrf(dir));
    it('patches once, is idempotent, refuses unknown text', () => {
        const p = { file: 'a.js', what: 't', original: 'two', patched: 'TWO' };
        assert.strictEqual(applyPatch(dir, p), true);
        assert.strictEqual(applyPatch(dir, p), false);
        assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), 'one TWO three');
        assert.throws(() => applyPatch(dir, { file: 'a.js', what: 'x', original: 'four', patched: 'FOUR' }), /refusing/);
    });
    it('keeps $ sequences in the replacement literal', () => {
        fs.writeFileSync(path.join(dir, 'b.js'), 'x');
        applyPatch(dir, { file: 'b.js', what: 'd', original: 'x', patched: "a$&b$'c" });
        assert.strictEqual(fs.readFileSync(path.join(dir, 'b.js'), 'utf8'), "a$&b$'c");
    });
});

describe('dev/emu.js', () => {
    it('parses options', () => {
        const o = emu.parseArgs(['--port', '9000', '--no-open']);
        assert.strictEqual(o.port, 9000);
        assert.strictEqual(o.open, false);
        assert.strictEqual(o.app, 'cinedrive');
        assert.throws(() => emu.parseArgs(['--port', '80']), /invalid --port/);
        assert.throws(() => emu.parseArgs(['--bogus']), /unknown option/);
    });

    describe('staging with the pinned kit', () => {
        let dev, patches;
        before(function () {
            if (!fs.existsSync(path.join(KIT, 'KIT_COMMIT'))) this.skip('no .kit/ (python3 tools/fetch_kit.py)');
            dev = tmp.mkdtemp('cinedrive-dev-');
            patches = tmp.mkdtemp('cinedrive-emu-patches-');
            fs.writeFileSync(path.join(patches, '10_marker.js'),
                "'use strict';\nconst fs = require('fs'), path = require('path');\n" +
                "module.exports = { apply(kit, info) { fs.writeFileSync(path.join(kit, 'MARKER_TEST_PATCH'), info.app); } };\n");
            fs.writeFileSync(path.join(patches, '_ignored.js'), "throw new Error('must not load');\n");
        });
        after(() => { if (dev) tmp.rmrf(dev); if (patches) tmp.rmrf(patches); });

        it('stages kit, sdk stub and the flat app, applies built-in and hook patches', function () {
            this.timeout(60000);
            const o = emu.parseArgs(['--dev-dir', dev, '--patch-dir', patches, '--no-open']);
            const k = emu.stage(o);
            assert.strictEqual(k.fresh, true);
            const kitEmu = fs.readFileSync(path.join(dev, 'kit', 'tools', 'emu.js'), 'utf8');
            emu.DEV_PATCHES.forEach(p => assert.ok(kitEmu.indexOf(p.patched) >= 0, p.what));
            assert.strictEqual(fs.readFileSync(path.join(dev, 'kit', 'MARKER_TEST_PATCH'), 'utf8'), 'cinedrive');
            assert.ok(fs.existsSync(path.join(dev, 'oap-sdk', 'index.js')));
            ['app.json', 'icon.png', 'main.js'].forEach(n => assert.ok(fs.existsSync(path.join(dev, 'apps', 'cinedrive', n)), n));
            // unchanged inputs: the kit copy is reused
            assert.strictEqual(emu.stage(o).fresh, false);
            // a changed patch module: fresh copy again
            fs.appendFileSync(path.join(patches, '10_marker.js'), '// changed\n');
            assert.strictEqual(emu.stage(o).fresh, true);
        });
    });
});
