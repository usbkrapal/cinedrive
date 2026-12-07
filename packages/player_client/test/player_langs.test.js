// SPDX-License-Identifier: MIT
'use strict';
// open {audioLangs} (0.1.5): the contract, and the player's language table next to the app's.
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { describe, it } = require('../../../test/run');
const P = require('../player_schemas');
const { langCode, LANGS } = require('../../providers/common/lang_codes');

describe('player_client: audioLangs', () => {
    it('up to 8 codes; the same limits as the player', () => {
        const ok = l => P.validateCommand(P.COMMANDS, 'open', { session: 'a'.repeat(32), audioLangs: l });
        [[], ['ru'], ['rus', 'en-US'], Array(8).fill('ru')].forEach(l => assert.deepStrictEqual(ok(l).value.audioLangs, l));
        ['ru', [''], ['r'], [1], [null], ['x'.repeat(17)], ['р' + 'у'], ['r"u'], Array(9).fill('ru')].forEach(l => assert.ok(!ok(l).ok, JSON.stringify(l)));
    });
    it('native/player/src/tracks.c names the same languages as lang_codes.js', () => {
        const src = fs.readFileSync(path.join(__dirname, '../../../native/player/src/tracks.c'), 'utf8');
        const rows = /LANGS\[\] = \{([\s\S]*?)\};/.exec(src)[1].match(/"[a-z][a-z ]+"/g).map(s => s.slice(1, -1).split(' '));
        assert.deepStrictEqual(rows.map(r => r[0]).sort(), LANGS.slice().sort());
        rows.forEach(r => r.forEach(x => assert.strictEqual(langCode(x), r[0], x)));
        const js = fs.readFileSync(require.resolve('../../providers/common/lang_codes'), 'utf8');
        rows.forEach(r => assert.ok(js.indexOf(r[0] + ": ['" + r.slice(1).join("', '") + "']") >= 0, r.join(' ')));
    });
});
