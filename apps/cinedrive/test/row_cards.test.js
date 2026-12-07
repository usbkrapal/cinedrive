// SPDX-License-Identifier: MIT
'use strict';
// Up to 50 cards per Home row and section grid without a press (card_pager.js): when pages are asked, appending in
// place, failures, pictures, cost of a focus step. FAKE Core with FIXTURE pages, FAKE clock; laptop times.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const { createPager } = require('../card_pager');

const MiB = 1048576;
/** FIXTURE pages of 20; page n starts with the last title of page n-1 (TMDB repeats titles). */
function fixturePage(row, page, total) {
    const base = 1000000 + (row.length * 131 + row.charCodeAt(row.length - 1)) * 1000;
    return { page: page, totalPages: total || 500, totalResults: 10000, items: Array.from({ length: 20 }, (x, i) => {
        const n = (page - 1) * 20 + (i === 0 && page > 1 ? -1 : i);
        return { tmdbType: 'movie', tmdbId: base + n, title: 'FIXTURE ' + row + ' ' + n, year: 2000, posterPath: '/fake_p' + (base + n) + '.png' };
    }) };
}
/** Harness whose rows and grids come from fixturePage; calls: [row, page]; ctl.fail(row, page) -> error code; ctl.hold: answers wait. */
async function start(o) {
    const h = await startHarness(Object.assign({}, o));
    const real = h.app.core.call, calls = [], ctl = { fail: null, hold: null, running: 0, most: 0 };
    h.app.core.call = function (name, a) {
        if (name !== 'catalog.row' && name !== 'catalog.discover') return real.apply(this, arguments);
        const row = a.rowId || 'grid';
        if (row === 'continue' || row === 'bookmarks') return real.apply(this, arguments);
        calls.push([row, a.page]);
        if (a.page > 1) ctl.most = Math.max(ctl.most, ++ctl.running);
        const done = () => { if (a.page > 1) ctl.running--; };
        return Promise.resolve(ctl.hold && a.page > 1 ? ctl.hold : null).then(() => {
            done();
            const code = ctl.fail && ctl.fail(row, a.page);
            if (code) throw Object.assign(new Error(code), { code: code });
            return fixturePage(row, a.page);
        });
    };
    h.reload = async () => { h.app.rowCache.clear(); Object.keys(h.top().model.rowState).forEach(k => { delete h.top().model.rowState[k]; }); calls.length = 0; await h.top().load(); await h.settle(); };
    if (!o || !o.noReload) await h.reload();
    return Object.assign(h, { calls: calls, ctl: ctl });
}
const ROW = 'row:trending_week';
const st = (h, id) => h.host.nav.entries[0].screen.model.rowState[id || 'trending_week'];
/** Focus by key, drawn like after an input. */
const to = (h, key) => { assert.ok(h.host.focus.focus(key), key); h.host.invalidate(); };
const walk = async (h, n, dir) => { for (let i = 0; i < n; i++) { h.host.input({ rotate: dir || 1 }); await h.settle(1); } };

describe('rows of 50: when pages are loaded', () => {
    it('start: every first page before any second one, one page at a time, none for rows far below, no third page', async () => {
        const h = await start();
        try {
            const rows = h.top().model.rows.filter(r => r.source === 'tmdb').length;
            assert.ok(h.calls.slice(0, rows).every(c => c[1] === 1), JSON.stringify(h.calls));
            const later = h.calls.slice(rows);
            assert.ok(later.length > 0 && later.length <= 4 && later.every(c => c[1] === 2), JSON.stringify(later));
            assert.strictEqual(h.ctl.most, 1, 'one at a time');
            assert.ok(!later.some(c => c[0] === 'upcoming'), 'a row far below waits');
            to(h, 'row:upcoming:0'); await h.settle();
            assert.ok(h.calls.some(c => c[0] === 'upcoming' && c[1] === 2), 'loads when it comes near');
        } finally { await h.stop(); }
    });
    it('the knob walks through 50 different titles, then «Ещё»; «Ещё» adds 20 and focus goes to the first new card; 5 pages are the end', async () => {
        const h = await start();
        try {
            to(h, ROW + ':0'); await h.settle();
            await walk(h, 49);
            assert.strictEqual(h.host.focus.currentKey, ROW + ':49');
            assert.strictEqual(st(h).items.length, 50);
            assert.strictEqual(new Set(st(h).items.map(c => c.tmdbId)).size, 50, 'no title twice');
            assert.deepStrictEqual(h.calls.filter(c => c[0] === 'trending_week').map(c => c[1]), [1, 2, 3]);
            await walk(h, 1);
            assert.strictEqual(h.host.focus.currentKey, ROW + ':more');
            h.press(ROW + ':more'); await h.settle();
            assert.strictEqual(h.host.focus.currentKey, ROW + ':50');
            assert.strictEqual(st(h).items.length, 70);
            h.press(ROW + ':more'); await h.settle();
            h.press(ROW + ':more'); await h.settle();
            assert.strictEqual(st(h).items.length, 96, '5 pages without the 4 repeated titles');
            assert.ok(!h.find(ROW + ':more') && h.find(ROW + ':95'));
            assert.strictEqual(Math.max.apply(null, h.calls.map(c => c[1])), 5);
        } finally { await h.stop(); }
    });
    it('section grid: 50 without a press while scrolling, then «Показать ещё»', async () => {
        const h = await start();
        try {
            h.app.openSection('movies'); await h.settle();
            to(h, 'browse:c0');
            await walk(h, 49);
            assert.strictEqual(h.host.focus.currentKey, 'browse:c49');
            assert.ok(!h.find('browse:c50') && h.find('browse:more'));
            assert.deepStrictEqual(h.calls.filter(c => c[0] === 'grid').map(c => c[1]), [1, 2, 3]);
            h.press('browse:more'); await h.settle();
            assert.strictEqual(h.host.focus.currentKey, 'browse:c50');
            assert.strictEqual(h.top().model.items.length, 70);
        } finally { await h.stop(); }
    });
});

describe('rows of 50: appending leaves the user alone', () => {
    /** Focus on card 19 of a 20-card row whose page 2 is held back; open() lets it arrive. */
    async function held() {
        const h = await start();
        let open = null;
        h.ctl.hold = new Promise(r => { open = r; });
        st(h).pager.first(fixturePage('trending_week', 1));            // the row is back at its first page
        st(h).pager.clear(); st(h).pager.first(fixturePage('trending_week', 1)); st(h).items = st(h).pager.items;
        h.host.refresh(h.top());
        to(h, ROW + ':18'); h.clk.advance(1);
        h.arrive = async () => { open(); h.ctl.hold = null; await h.settle(); };
        assert.strictEqual(h.ctl.running, 1, 'page 2 is on its way');
        assert.ok(!h.find(ROW + ':20'));
        return h;
    }
    it('same nodes, offset and focus, no rebuild of the screen', async () => {
        const h = await held();
        try {
            const sv = h.find(ROW + ':scroll'), card = h.find(ROW + ':18'), x = card.frame.x, root = h.host.scene.root, off = sv.state.scroll;
            await h.arrive();
            assert.ok(h.find(ROW + ':39') === null && h.find(ROW + ':38'), '39 different titles');
            assert.strictEqual(h.host.scene.root, root);
            assert.strictEqual(h.find(ROW + ':18'), card);
            assert.deepStrictEqual([h.find(ROW + ':scroll').state.scroll, card.frame.x, h.host.focus.currentKey], [off, x, ROW + ':18']);
        } finally { await h.stop(); }
    });
    it('a finger drag goes on in the same list; a tap still hits its card', async () => {
        const h = await held();
        try {
            const sv = h.find(ROW + ':scroll'), f = sv.frame, y = f.y + 60;
            h.host.touch(1, f.x + 600, y); h.host.touch(2, f.x + 700, y);
            const off = sv.state.scroll;
            await h.arrive();
            assert.strictEqual(sv.state.scroll, off, 'the list did not move by itself');
            h.host.touch(2, f.x + 600, y); h.host.touch(3, f.x + 600, y);
            assert.strictEqual(sv.state.scroll, off + 100);
            assert.strictEqual(h.top().id, 'home', 'a drag presses nothing');
        } finally { await h.stop(); }
    });
    it('focus already on «Ещё»: it goes to the first new card, at the same place on screen', async () => {
        const h = await held();
        try {
            to(h, ROW + ':more'); h.clk.advance(1);
            const x = h.find(ROW + ':more').frame.x;
            await h.arrive();
            assert.strictEqual(h.host.focus.currentKey, ROW + ':20');
            assert.ok(Math.abs(h.find(ROW + ':20').frame.x - x) <= 40, h.find(ROW + ':20').frame.x + ' vs ' + x);
        } finally { await h.stop(); }
    });
    it('Home covered by Details when the page comes: the cards are there on return', async () => {
        const h = await held();
        try {
            h.press(ROW + ':18');
            await h.arrive();
            assert.notStrictEqual(h.top().id, 'home');
            h.host.back('test'); await h.settle();
            assert.ok(h.find(ROW + ':38'));
            assert.strictEqual(h.host.focus.currentKey, ROW + ':18');
        } finally { await h.stop(); }
    });
});

describe('rows of 50: failures', () => {
    it('a later page fails: the cards stay, no error in the row, no repeated asking; scrolling back to the end asks again', async () => {
        const h = await start();
        try {
            h.ctl.fail = (row, page) => (page > 2 ? 'unreachable' : null);
            to(h, ROW + ':0'); await h.settle();
            await walk(h, 38);
            const asked = () => h.calls.filter(c => c[0] === 'trending_week' && c[1] === 3).length;
            assert.ok(asked() >= 1 && asked() <= 2, 'asked ' + asked());
            assert.ok(!h.find(ROW + ':err') && h.find(ROW + ':38') && st(h).status === 'ok');
            const n = asked();
            for (let i = 0; i < 20; i++) { h.host.scene.dirty = true; h.host.invalidate(); await h.settle(1); }
            h.clk.advance(60000); await h.settle();
            assert.strictEqual(asked(), n, 'standing still asks nothing');
            h.ctl.fail = null;
            await walk(h, 12, -1); await walk(h, 12);
            assert.strictEqual(st(h).items.length, 50);
        } finally { await h.stop(); }
    });
    it('the connection comes back: asked again without a move', async () => {
        const h = await start();
        try {
            h.ctl.fail = (row, page) => (page > 2 ? 'unreachable' : null);
            to(h, ROW + ':38'); await h.settle();
            assert.strictEqual(st(h).items.length, 39);
            h.ctl.fail = null;
            h.fake.setNet('offline', 'offline', { reason: 'dns' }); await new Promise(r => setTimeout(r, 20)); await h.settle();
            assert.strictEqual(st(h).items.length, 50);
        } finally { await h.stop(); }
    });
    it('an offline row (saved first page) asks for no further pages', async () => {
        const h = await start();
        try {
            h.ctl.fail = () => 'unreachable';
            await h.top().load(); await h.settle();
            assert.strictEqual(st(h).offline, true);
            h.calls.length = 0;
            to(h, ROW + ':18'); await h.settle();
            assert.deepStrictEqual(h.calls.filter(c => c[0] === 'trending_week'), []);
        } finally { await h.stop(); }
    });
    it('pager: the same first page keeps the later ones; another language or other titles start anew; a stale page is dropped', async () => {
        const app = { net: {}, host: { now: () => 0, _tell() {} }, timers: { setTimeout() {} } };
        const pages = [];
        const p = createPager({ app: app, maxPages: 5, changed() {}, fetch: n => new Promise(r => pages.push(() => r(fixturePage('a', n)))) });
        const tick = () => new Promise(r => setImmediate(r));
        p.first(fixturePage('a', 1)); p.auto(0); pages.shift()(); await tick();
        assert.strictEqual(p.items.length, 39);
        p.first(fixturePage('a', 1));
        assert.strictEqual(p.items.length, 39);
        const en = fixturePage('a', 1);
        en.items.forEach(c => { c.title += ' EN'; });
        p.auto(1);
        p.first(en);
        assert.strictEqual(p.items.length, 20);
        pages.shift()(); await tick();
        assert.ok(p.items.length === 20 && p.items.every(c => / EN$/.test(c.title)));
    });
});

describe('rows of 50: pictures and cost', () => {
    it('a walk through 4 full rows stays inside 24 MB / 56 slots, asks only for posters near the view, and posters come back', async function () {
        if (this.timeout) this.timeout(60000);
        const h = await start();
        try {
            const rows = h.top().model.rows.filter(r => r.source === 'tmdb').slice(0, 4), img = h.app.images;
            const drawn = i => { const n = h.find(ROW + ':' + i + ':img'); return img.idFor(n.props.picture) > 0; };
            to(h, ROW + ':0'); await h.settle();
            assert.ok(drawn(0) && !drawn(19), 'only what is on screen is uploaded');
            assert.ok(h.app.pics.stats.requests < 100, 'first screen: ' + h.app.pics.stats.requests);
            for (const r of rows) {
                to(h, 'row:' + r.rowId + ':0'); await h.settle(2);
                await walk(h, 49);
                assert.strictEqual(h.host.focus.currentKey, 'row:' + r.rowId + ':49');
            }
            assert.ok(img.stats.peakBytes <= 24 * MiB && img.stats.peakSlots <= 56, JSON.stringify(img.stats));
            assert.strictEqual(img.stats.refused, 0);
            assert.ok(!drawn(0), 'far posters were released');
            for (const r of rows.slice(1, 3)) { to(h, 'row:' + r.rowId + ':49'); await h.settle(2); }
            to(h, ROW + ':0'); await h.settle();
            assert.ok(drawn(0) && drawn(5), 'posters come back');
        } finally { await h.stop(); }
    });
    it('a focus step in a row of 50 runs no layout and costs a fraction of one', async () => {
        const h = await start();
        try {
            to(h, ROW + ':0'); await h.settle();
            await walk(h, 49);
            to(h, ROW + ':0'); await h.settle();
            const sc = h.host.scene, L = sc.stats.layouts, times = [];
            const ms = t => { const d = process.hrtime(t); return d[0] * 1e3 + d[1] / 1e6; }, median = a => a.sort((x, y) => x - y)[a.length >> 1];
            for (let i = 0; i < 49; i++) { const t = process.hrtime(); h.host.input({ rotate: 1 }); sc.render(); h.top().onDrawn(); times.push(ms(t)); }
            assert.strictEqual(h.host.focus.currentKey, ROW + ':49');
            assert.strictEqual(sc.stats.layouts, L, 'no layout');
            const cold = [];
            for (let k = 0; k < 9; k++) { sc.root.walk(n => { n._tm = null; }); const t = process.hrtime(); sc.needsLayout = true; sc.layout(); cold.push(ms(t)); }
            const a = median(times), b = median(cold);
            console.log('    row of 50: focus step median ' + a.toFixed(3) + ' ms, cold layout median ' + b.toFixed(3) + ' ms (' + process.version + ')');
            assert.ok(a < b * 0.5, a + ' vs ' + b);
        } finally { await h.stop(); }
    });
    it('«Продолжить просмотр» asks for 50', async () => {
        const h = await startHarness({});
        try {
            for (let i = 0; i < 50; i++) await h.core.call('library.progress.save', { item: { tmdbType: 'movie', tmdbId: 900001 + i }, posMs: 60000, durationMs: 600000, title: 'FIXTURE ' + i });
            await h.top().load(); await h.settle();
            assert.strictEqual(st(h, 'continue').items.length, 50);
            assert.ok(h.find('row:continue:49') && !h.find('row:continue:more'));
        } finally { await h.stop(); }
    });
});
