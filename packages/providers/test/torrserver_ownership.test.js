// SPDX-License-Identifier: MIT
'use strict';
// Review fixes spec-1 / sec-providers-1 (an add must never stamp someone else's torrent with our
// marker) and spec-2 (preload with TorrServer's preload cache at 0). The FAKE server below follows the
// MatriX behaviour the review describes and tests/contract/mock_servers.js does not: `add` for a
// known hash returns the existing torrent and FILLS its empty title/poster/data from the request; a
// torrent known only from the DB is rebuilt with empty data first. FIXTURE data only, loopback only.
const assert = require('assert');
const http = require('http');
const { URL } = require('url');
const { describe, it, before, after } = require('../../../test/run');
const { createNodeHttpAdapter } = require('./lib/node_http_adapter');
const { createTorrServerClient, memoryOwnership } = require('../torrserver/torrserver_client');

const HF = 'f'.repeat(40), HD = 'd'.repeat(40), HN = 'a'.repeat(40), HU = 'b'.repeat(40);

function startFakeMatrix() {
    const state = { mem: {}, db: {}, requests: [], statMode: null, statCalls: 0 };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
            const u = new URL(req.url, 'http://127.0.0.1');
            const json = (code, v) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(v === undefined ? '' : JSON.stringify(v)); };
            if (u.pathname.indexOf('/stream/') === 0) {
                if (u.searchParams.has('preload')) {
                    if (state.holdPreload) { state.held = (state.held || []).concat(res); return; }   // preload not answered yet
                    return json(200);
                }
                state.statCalls++;
                const h = u.searchParams.get('link');
                const st = { hash: h, stat: 3, stat_string: 'Torrent working' };
                if (state.statMode === 'absent-first-added' && state.statCalls === 1) st.stat = 1;
                return json(200, st);           // preload_size/preloaded_bytes omitted (omitempty, preload 0)
            }
            if (u.pathname !== '/torrents') return json(404);
            const b = JSON.parse(body || '{}');
            state.requests.push(b);
            const linkHash = l => /^[0-9a-f]{40}$/i.test(l) ? l.toLowerCase() : (/btih:([0-9a-f]{40})/i.exec(l) || [])[1] ||
                (/^http/.test(l) ? state.urlHash : null);
            if (b.action === 'add') {
                const h = linkHash(b.link);
                let t = state.mem[h];
                if (!t && state.db[h]) { t = { hash: h, title: '', poster: '', data: '', category: '', stat: 1 }; }   // NewTorrent: empty data
                if (!t) t = { hash: h, title: '', poster: '', data: '', category: '', stat: 1 };
                // MatriX AddTorrent: empty fields are filled from the request
                if (!t.title) t.title = b.title || '';
                if (!t.poster) t.poster = b.poster || '';
                if (!t.data) t.data = b.data || '';
                if (!t.category) t.category = b.category || '';
                state.mem[h] = t;
                if (b.save_to_db) state.db[h] = JSON.parse(JSON.stringify(t));
                return json(200, t);
            }
            if (b.action === 'get') {
                const t = state.mem[b.hash] || state.db[b.hash];
                return t ? json(200, Object.assign({}, t, state.mem[b.hash] ? {} : { stat: 5 })) : json(404);
            }
            if (b.action === 'list') {
                const all = Object.assign({}, state.db, state.mem);
                return json(200, Object.keys(all).map(h => all[h]));
            }
            if (b.action === 'set') {
                if (state.refuseSet) return json(400, { error: 'unknown action' });     // an older TorrServer
                const t = state.mem[b.hash];
                if (t) ['title', 'poster', 'data', 'category'].forEach(k => { if (b[k] !== undefined) t[k] = b[k]; });
                return json(200);
            }
            if (b.action === 'rem') { delete state.mem[b.hash]; delete state.db[b.hash]; state.removed = (state.removed || []).concat(b.hash); return json(200); }
            if (b.action === 'drop') { delete state.mem[b.hash]; return json(200); }
            return json(400, { error: 'unknown action' });
        });
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r({ state: state, base: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise(c => { (state.held || []).forEach(r => { try { r.end(); } catch (e) { /* ignore */ } }); server.close(() => c()); }) })));
}

function hasMarker(t) { try { return !!JSON.parse(t.data).cinedrive; } catch (e) { return false; } }
function rejectsCode(p, code) { return p.then(() => { throw new Error('expected ' + code); }, e => assert.strictEqual(e.code, code, e.message)); }

describe('torrserver ownership against a MatriX-like FAKE (spec-1, sec-providers-1)', () => {
    let fake;
    before(() => startFakeMatrix().then(f => { fake = f; }));
    after(() => fake.close());
    const make = own => createTorrServerClient({ id: 'home', baseUrl: fake.base }, { http: createNodeHttpAdapter(), ownership: own || memoryOwnership(), sleep: () => Promise.resolve() });

    it('a foreign torrent with EMPTY data is not stamped by add(); drop/rem stay NOT_OWNED, also after a restart', () => {
        fake.state.mem[HF] = { hash: HF, title: 'user torrent', poster: '', data: '', category: '', stat: 3 };
        const own = memoryOwnership();
        const c = make(own);
        return c.add({ magnet: 'magnet:?xt=urn:btih:' + HF, title: 'FIXTURE movie', data: { tmdb: 1 }, saveToDb: true }).then(st => {
            assert.strictEqual(st.cinedrive, false);
            assert.strictEqual(st.preexisting, true);
            assert.ok(!hasMarker(fake.state.mem[HF]), 'marker not written into the foreign torrent: ' + fake.state.mem[HF].data);
            assert.strictEqual(fake.state.mem[HF].title, 'user torrent');
            assert.ok(!fake.state.db[HF], 'a foreign memory-only torrent is not saved to the DB by us');
            const add = fake.state.requests.filter(b => b.action === 'add').pop();
            assert.deepStrictEqual([add.data, add.title, add.poster, add.category, add.save_to_db], ['', '', '', '', false]);
            return rejectsCode(c.rem(HF), 'NOT_OWNED');
        }).then(() => rejectsCode(c.drop(HF), 'NOT_OWNED')).then(() => c.list()).then(l => {
            assert.strictEqual(l.filter(t => t.hash === HF)[0].cinedrive, false);
            // even if the server's copy somehow carries our marker (older build), the foreign record wins
            fake.state.mem[HF].data = JSON.stringify({ cinedrive: 1 });
            return rejectsCode(make(own).rem(HF), 'NOT_OWNED');
        }).then(() => assert.ok(!fake.state.removed || fake.state.removed.indexOf(HF) < 0));
    });

    it('a foreign torrent only in the DB (rebuilt with empty data) keeps its own data', () => {
        fake.state.db[HD] = { hash: HD, title: 'lampa', poster: '', data: JSON.stringify({ lampa: true }), category: 'movie', stat: 5 };
        const c = make();
        return c.add({ infohash: HD, title: 'FIXTURE', saveToDb: true }).then(st => {
            assert.strictEqual(st.cinedrive, false);
            assert.ok(!hasMarker(fake.state.mem[HD]));
            assert.deepStrictEqual(JSON.parse(fake.state.db[HD].data), { lampa: true }, 'DB entry untouched');
            return rejectsCode(c.rem(HD), 'NOT_OWNED');
        });
    });

    it('a new torrent is ours and carries the marker; rem works', () => {
        const c = make();
        return c.add({ infohash: HN, title: 'FIXTURE new', data: { tmdb: 2 } }).then(st => {
            assert.strictEqual(st.cinedrive, true);
            assert.ok(hasMarker(fake.state.mem[HN]));
            return c.rem(HN);
        }).then(() => assert.ok(fake.state.removed.indexOf(HN) >= 0));
    });

    it('torrent URL with save_to_db: a refused `set` still saves to the DB and labels via the hash re-add (QA defect 2)', () => {
        const HR = 'c'.repeat(40);
        fake.state.urlHash = HR;
        fake.state.refuseSet = true;
        const c = make();
        return c.add({ torrentUrl: 'http://127.0.0.1:1/FIXTURE3.torrent', title: 'FIXTURE url3', saveToDb: true }).then(st => {
            fake.state.refuseSet = false;
            assert.strictEqual(st.cinedrive, true);
            const re = fake.state.requests.filter(b => b.action === 'add' && b.link === HR).pop();
            assert.ok(re && re.save_to_db === true, 'hash re-add with save_to_db sent');
            assert.ok(fake.state.db[HR], 'saved to the DB');
            assert.ok(hasMarker(fake.state.mem[HR]) && hasMarker(fake.state.db[HR]), 'marker filled in by the re-add');
        }, e => { fake.state.refuseSet = false; throw e; });
    });

    it('torrent URL: the add carries no marker; a new hash gets it via set, a foreign one never', () => {
        fake.state.urlHash = HU;
        const c = make();
        return c.add({ torrentUrl: 'http://127.0.0.1:1/FIXTURE.torrent', title: 'FIXTURE url', saveToDb: true }).then(st => {
            assert.strictEqual(st.cinedrive, true);
            const add = fake.state.requests.filter(b => b.action === 'add' && /^http/.test(b.link)).pop();
            assert.strictEqual(add.data, '');
            assert.ok(hasMarker(fake.state.mem[HU]), 'marker set after the add');
            assert.ok(fake.state.db[HU] && hasMarker(fake.state.db[HU]), 'saved with the marker when save_to_db');
            // now a foreign torrent behind a URL
            fake.state.urlHash = HF;
            fake.state.mem[HF].data = '';
            return make().add({ torrentUrl: 'http://127.0.0.1:1/FIXTURE2.torrent', title: 'x' });
        }).then(st => {
            assert.strictEqual(st.cinedrive, false);
            assert.ok(!hasMarker(fake.state.mem[HF]), fake.state.mem[HF].data);
        });
    });
});

describe('torrserver preload with preload cache 0 (spec-2)', () => {
    let fake;
    before(() => startFakeMatrix().then(f => { fake = f; }));
    after(() => fake.close());
    const make = () => createTorrServerClient({ id: 'home', baseUrl: fake.base }, { http: createNodeHttpAdapter(), sleep: () => Promise.resolve() });

    it('preload_size absent and the torrent Working: ready after two stats, no 30 s TIMEOUT', () => {
        fake.state.statCalls = 0;
        let t = 0;
        return make().preload(HN, 1, { intervalMs: 0, stallMs: 30000, now: () => (t += 1000) }).then(st => {
            assert.strictEqual(st.stat, 3);
            // two once the (instant) &preload answer is in; at most five if it raced the stats
            assert.ok(fake.state.statCalls >= 2 && fake.state.statCalls <= 5, String(fake.state.statCalls));
        });
    });

    it('while the &preload request is still open, two Working stats are not enough (QA defect 9)', () => {
        fake.state.statCalls = 0;
        fake.state.holdPreload = true;
        return make().preload(HN, 1, { intervalMs: 0 }).then(st => {
            fake.state.holdPreload = false;
            assert.strictEqual(st.stat, 3);
            assert.strictEqual(fake.state.statCalls, 5);
        }, e => { fake.state.holdPreload = false; throw e; });
    });

    it('a first stat that is not Working yet does not count', () => {
        fake.state.statCalls = 0;
        fake.state.statMode = 'absent-first-added';
        return make().preload(HN, 1, { intervalMs: 0 }).then(() => {
            fake.state.statMode = null;
            assert.ok(fake.state.statCalls >= 3 && fake.state.statCalls <= 6, String(fake.state.statCalls));
        });
    });
});
