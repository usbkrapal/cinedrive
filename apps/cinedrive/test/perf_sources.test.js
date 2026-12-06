// SPDX-License-Identifier: MIT
'use strict';
// UI performance on the sources list (0.1.3): with 60 sources (~550 text nodes) a focus move scrolls the
// list without a layout and costs a fraction of a full layout; search partials rebuild the list at most
// 4 times a second. FAKE Core, FAKE clock; the times are laptop times, not car times (the head unit is
// slower; the budget is a ratio to a cold layout of the same tree on the same machine, plus a no-layout
// check that holds everywhere).
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const { startHarness } = require('./harness');
const { PARTIAL_REFRESH_MS } = require('../screen_sources');

function ms(t) { const d = process.hrtime(t); return d[0] * 1e3 + d[1] / 1e6; }
function median(a) { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; }

describe('sources list performance (60 sources)', function () {
    let h = null;
    before(async function () {
        this.timeout && this.timeout(30000);
        h = await startHarness({ clock: () => 1700000000000 });
    });
    after(async () => { if (h) await h.stop(); });

    it('a focus move does no layout and stays under the budget', async () => {
        h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false, resume: true });
        await h.settle(); await new Promise(r => setTimeout(r, 50)); await h.settle();
        const scr = h.top(), m = scr.model, base = Array.from(m.byId.values());
        assert.ok(base.length > 0 && m.status === 'done');
        for (let i = 0; m.byId.size < 60; i++) {
            const s = JSON.parse(JSON.stringify(base[i % base.length]));
            s.sourceId = s.sourceId + ':FIXTURE' + i; s.title = s.title + ' FIXTURE copy ' + i;
            m.byId.set(s.sourceId, s);
        }
        h.host.refresh(scr); await h.settle();
        const sc = h.host.scene;
        let texts = 0;
        sc.root.walk(n => { if (n.kind === 'text') texts++; });
        assert.ok(sc.find('src:59') && texts > 400, 'list built: ' + texts + ' texts');
        h.host.focus.focus('src:0', 'test'); sc.render();

        const L = sc.stats.layouts, moves = [];
        for (let k = 0; k < 80; k++) {
            const t = process.hrtime();
            h.host.input({ rotate: k < 59 ? 1 : -1 });
            sc.render();
            moves.push(ms(t));
        }
        assert.strictEqual(h.host.focus.currentKey, 'src:38');
        assert.strictEqual(sc.stats.layouts, L, 'focus moves ran no layout');
        assert.ok(sc.stats.scrolls > 0, 'the list scrolled');

        // the reference: a cold full layout of the same tree (text memos dropped), what every scroll step cost before
        const cold = [];
        for (let k = 0; k < 9; k++) {
            sc.root.walk(n => { n._tm = null; });
            const t = process.hrtime();
            sc.needsLayout = true; sc.layout();
            cold.push(ms(t));
        }
        const move = median(moves), ref = median(cold);
        console.log('    focus move median ' + move.toFixed(3) + ' ms, cold layout median ' + ref.toFixed(3) + ' ms (' + texts + ' texts, ' + process.version + ')');
        assert.ok(move < ref * 0.5, 'focus move ' + move.toFixed(3) + ' ms vs cold layout ' + ref.toFixed(3) + ' ms');
    });

    it('search partials rebuild the list at most 4 times a second', async () => {
        while (h.host.nav.depth > 1) h.host.nav.pop();
        const core = h.app.core, real = core.findSources;
        let handlers = null, finish = null;
        core.findSources = (a, hs) => {
            handlers = hs;
            const done = new Promise(res => { finish = res; });
            return { started: Promise.resolve({ searchId: 'FIXTURE', providers: [] }), done: done, cancel() { finish({ canceled: true }); } };
        };
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE', autoplay: false, resume: true });
            for (let i = 0; i < 3; i++) { await new Promise(r => setImmediate(r)); h.clk.advance(40); }
            assert.ok(handlers, 'search started');
            const scr = h.top(), realRefresh = h.host.refresh.bind(h.host);
            let builds = 0;
            h.host.refresh = s => { if (s === scr) builds++; return realRefresh(s); };
            const src = i => ({ sourceId: 'FIXTURE-' + i, title: 'FIXTURE source ' + i, quality: {}, seeders: i, verdict: { level: 'ok', reasons: [] }, tracker: 'fixture' });
            // 2 s of partials, one every 20 ms
            for (let i = 0; i < 100; i++) {
                handlers.onPartial({ provider: { providerId: 'p', state: 'running' }, results: [src(i)] });
                h.clk.advance(20);
            }
            h.clk.advance(PARTIAL_REFRESH_MS + 20);
            console.log('    list rebuilds in 2 s of partials: ' + builds);
            assert.ok(builds >= 7 && builds <= 2000 / PARTIAL_REFRESH_MS + 2, 'list rebuilds in 2 s: ' + builds);
            assert.strictEqual(scr.model.byId.size, 100);
            assert.ok(h.find('src:99'), 'the last partial is shown');
            h.host.refresh = realRefresh;
            h.host.back('test');                       // onPop cancels the FAKE search
            assert.ok(finish);
        } finally { core.findSources = real; }
    });
});
