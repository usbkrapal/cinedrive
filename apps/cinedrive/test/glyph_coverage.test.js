// SPDX-License-Identifier: MIT
'use strict';
// Every character the UI can show is in the baked atlases (or reaches a baked glyph through the text
// engine's decomposition / look-alike fallbacks), in every face and size: RU and EN strings, the on-screen
// keyboard's layouts and quick keys, and every string literal in the app's and packages/ui's code.
// A character that would draw the .notdef box fails here (the «●/○» radio marks did, docs/screenshots).
// Fix: add the code point to CHARSET in tools/bake_fonts.js and run `node tools/bake_fonts.js`.
const fs = require('fs'), path = require('path'), assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('../../../packages/ui');
const strings = require('../cd_strings');
const osk = require('../../../packages/ui/osk');

const ROOT = path.resolve(__dirname, '..', '..', '..');

/** String literals of a JS file (comments removed first; good enough for this code base's style). */
function literals(file) {
    const src = fs.readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n').map(l => l.replace(/(^|[^:'"`\\])\/\/.*$/, '$1')).join('\n');
    const out = [], re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
    let m;
    while ((m = re.exec(src))) out.push(m[1] != null ? m[1] : m[2] != null ? m[2] : m[3]);
    return out;
}

function collect() {
    const texts = [];
    [strings.RU, strings.EN].forEach(tab => Object.keys(tab).forEach(k => texts.push(tab[k])));
    const walk = v => {
        if (typeof v === 'string') texts.push(v);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') Object.keys(v).forEach(k => walk(v[k]));
    };
    walk(osk.LAYOUTS); walk(osk.URL_QUICK);
    const dirs = [path.join(ROOT, 'apps', 'cinedrive'), path.join(ROOT, 'packages', 'ui')];
    dirs.forEach(d => fs.readdirSync(d).filter(f => /\.js$/.test(f)).forEach(f => literals(path.join(d, f)).forEach(s => texts.push(s))));
    return texts;
}

describe('glyph coverage of every UI string (baked Inter atlases)', () => {
    it('finds the strings (sanity)', () => {
        const all = collect().join('');
        assert.ok(all.indexOf('Главная') >= 0 && all.indexOf('●') >= 0);
    });
    it('no character falls back to the .notdef box in any face or size', () => {
        const faces = ui.defaultFaces(), eng = new ui.TextEngine(faces);
        const chars = new Set();
        collect().forEach(s => { for (const ch of s) if (ch.codePointAt(0) >= 0x20) chars.add(ch); });
        const missing = [];
        ['regular', 'bold'].forEach(w => faces[w].sizes.forEach(e => {
            chars.forEach(ch => {
                const cp = ch.codePointAt(0), g = eng.glyph(e, cp);
                if (g && g === e.notdef && !e.glyphs[cp]) missing.push(w + '@' + e.size + ' U+' + cp.toString(16).toUpperCase() + ' ' + JSON.stringify(ch));
            });
        }));
        assert.deepStrictEqual(missing, [], 'unbaked glyphs (add them to CHARSET in tools/bake_fonts.js):\n' + missing.join('\n'));
    });
    // «○» is no longer used in Settings (a drawn radio, kit.radio), but stays baked for the wizard's «●»
    it('the radio marks are real glyphs, not look-alikes', () => {
        const faces = ui.defaultFaces();
        ['regular', 'bold'].forEach(w => faces[w].sizes.forEach(e => [0x25CF, 0x25CB].forEach(cp => assert.ok(e.glyphs[cp], w + '@' + e.size + ' U+' + cp.toString(16)))));
    });
});
