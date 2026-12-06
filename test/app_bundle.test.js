// SPDX-License-Identifier: MIT
'use strict';
// tools/app_bundle.js: the flat app folder the kit build needs (fixture trees in a temp dir).
const fs = require('fs'), path = require('path'), assert = require('assert');
const { describe, it, before, after } = require('./run');
const { collect } = require('../tools/app_bundle');
const tmp = require('./lib/tmp');

const ROOT = path.resolve(__dirname, '..');

function fixtureRoot(files) {
    const root = tmp.mkdtemp('cinedrive-bundle-');
    tmp.writeTree(root, Object.assign({ 'apps/demo/app.json': '{"id":"demo"}' }, files));
    return root;
}
function body(map, name) { return map[name].body.toString('utf8'); }

describe('tools/app_bundle.js', () => {
    const roots = [];
    const make = files => { const r = fixtureRoot(files); roots.push(r); return r; };
    after(() => roots.forEach(tmp.rmrf));

    it('collects the real app (app.json, icon.png, main.js)', () => {
        const map = collect('cinedrive', { root: ROOT });
        ['app.json', 'icon.png', 'main.js'].forEach(n => assert.ok(map[n], n));
    });

    it('flattens package modules and rewrites cross-package requires', () => {
        const root = make({
            'apps/demo/main.js': "const s = require('../../packages/ui/scene');\nconst k = require('./kit/mgu');\nconst fs = require('fs');\n",
            'packages/ui/scene.js': "module.exports = require('./node') + require('../shared/ipc') + require('../shared/consts.json').n;\n",
            'packages/ui/node.js': 'module.exports = 1;\n',
            'packages/shared/ipc/index.js': 'module.exports = 2;\n',
            'packages/shared/consts.json': '{"n": 3}',
            'packages/ui/unused.js': 'module.exports = 4;\n',
            'packages/ui/test/scene.test.js': ''
        });
        const map = collect('demo', { root: root });
        assert.deepStrictEqual(Object.keys(map).sort(), ['app.json', 'consts.json.js', 'ipc.js', 'main.js', 'node.js', 'scene.js']);
        assert.ok(/require\('\.\/scene'\)/.test(body(map, 'main.js')));
        assert.ok(/require\('\.\/kit\/mgu'\)/.test(body(map, 'main.js')), 'kit require kept');
        assert.ok(/require\('fs'\)/.test(body(map, 'main.js')), 'builtin kept');
        assert.ok(/require\('\.\/node'\)/.test(body(map, 'scene.js')));
        assert.ok(/require\('\.\/ipc'\)/.test(body(map, 'scene.js')));
        assert.ok(/require\('\.\/consts\.json'\)/.test(body(map, 'scene.js')));
        assert.ok(/module\.exports = \{"n":3\};/.test(body(map, 'consts.json.js')));
    });

    it('the flattened folder actually loads', () => {
        const root = make({
            'apps/demo/main.js': "module.exports = require('../../packages/a/x') + require('../../packages/b/y.json').v;\n",
            'packages/a/x.js': "module.exports = require('./z') * 10;\n",
            'packages/a/z.js': 'module.exports = 4;\n',
            'packages/b/y.json': '{"v": 2}'
        });
        const map = collect('demo', { root: root }), out = path.join(root, 'staged');
        tmp.mkdirp(out);
        Object.keys(map).forEach(n => fs.writeFileSync(path.join(out, n), map[n].body));
        assert.strictEqual(require(path.join(out, 'main.js')), 42);
    });

    it('rejects name collisions, escapes, test folders and unresolved requires', () => {
        const cases = [
            [{ 'apps/demo/main.js': "require('../../packages/a/util'); require('../../packages/b/util');", 'packages/a/util.js': '', 'packages/b/util.js': '' }, /collision in the flat app folder: util\.js/],
            [{ 'apps/demo/main.js': "require('../../tools/make_icon');", 'tools/make_icon.js': '' }, /leaves apps/],
            [{ 'apps/demo/main.js': "require('../../packages/a/test/helper');", 'packages/a/test/helper.js': '' }, /test\/fixtures/],
            [{ 'apps/demo/main.js': "require('./missing');" }, /cannot resolve/],
            [{ 'apps/demo/main.js': "require('../../packages/a/app');", 'packages/a/app.js': '' }, /reserved/]
        ];
        for (const c of cases) assert.throws(() => collect('demo', { root: make(c[0]) }), c[1]);
    });

    it('ignores requires in line comments', () => {
        const root = make({ 'apps/demo/main.js': "// require('./missing')\nmodule.exports = 1;\n" });
        assert.ok(collect('demo', { root: root })['main.js']);
    });
});
