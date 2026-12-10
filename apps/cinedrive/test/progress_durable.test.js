// SPDX-License-Identifier: MIT
'use strict';
// ADR-0034: the player screen's periodic progress save while Playing asks Core for no fsync
// ({durable: false}); pause and leaving the player save durably. FAKE Core + FAKE player, desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');

const wait = ms => new Promise(r => setTimeout(r, ms));

describe('player screen: progress saves and durability (ADR-0034)', () => {
    it('periodic saves while Playing are durable:false; leaving the player is durable', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            const saves = [];
            const call = h.app.core.call.bind(h.app.core);
            h.app.core.call = function (name, a) { if (name === 'library.progress.save') saves.push(Object.assign({}, a)); return call.apply(null, arguments); };
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900003 }, title: 'FIXTURE movie', autoplay: true, resume: false });
            for (let i = 0; i < 60 && (h.top().id !== 'player' || h.top().model.state !== 'Playing'); i++) { await wait(20); await h.settle(); }
            const pl = h.top();
            assert.strictEqual(pl.id, 'player');
            assert.strictEqual(pl.model.state, 'Playing');
            // the FAKE player's time events drive the periodic save: move the clock past 10 s twice
            for (let k = 0; k < 2; k++) {
                h.clk.advance(10500);
                for (let i = 0; i < 40 && saves.length < k + 1; i++) { await wait(20); await h.settle(); }
            }
            const periodic = saves.filter(s => s.durable === false);
            assert.ok(periodic.length >= 1, 'periodic saves: ' + JSON.stringify(saves.map(s => s.durable)));
            const n = saves.length;
            h.host.back('test'); await h.settle();
            const last = saves.slice(n);
            assert.ok(last.length >= 1, 'a save on leaving');
            assert.ok(last.every(s => s.durable === undefined), 'leaving saves durably: ' + JSON.stringify(last));
        } finally { await h.stop(); }
    });
});
