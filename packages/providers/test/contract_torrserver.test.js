// SPDX-License-Identifier: MIT
'use strict';
// Contract tests: TorrServer MatriX control client against the MOCK TorrServer (FIXTURE data).
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('./lib/node_http_adapter');
const { createTorrServerClient } = require('../torrserver/torrserver_client');
const { videoFiles } = require('../torrserver/torrserver_files');
const { createCancelSource } = require('../common/cancel');

const USER = 'fixture-user', PASS = 'FIXTURE-pass';
const BASIC = 'Basic ' + Buffer.from(USER + ':' + PASS).toString('base64');
const H1 = '1'.repeat(40), H2 = '2'.repeat(40), H5 = '5'.repeat(40);

/** Bodies of the `add` requests the mock saw (add is preceded by a get/list ownership check). */
function addBodies(mock) {
    return mock.requests.filter(r => r.path === '/torrents').map(r => JSON.parse(r.body)).filter(b => b.action === 'add');
}

function rejects(p, code) {
    return p.then(() => { throw new Error('expected rejection ' + code); }, e => { assert.strictEqual(e.code, code, e.message); return e; });
}

describe('contract: TorrServer client', () => {
    let ts, legacy, other;
    before(() => Promise.all([startMock('torrserver', { user: USER, pass: PASS, readyAfter: 1 }), startMock('torrserver', { legacy: true }),
        startMock('torrserver', {})]).then(m => { ts = m[0]; legacy = m[1]; other = m[2]; }));
    after(() => Promise.all([ts.close(), legacy.close(), other.close()]));
    const fastSleep = () => new Promise(r => setTimeout(r, 1));
    const make = (extra, deps) => createTorrServerClient(Object.assign({ id: 'home', baseUrl: ts.base, user: USER, password: PASS }, extra || {}),
        Object.assign({ http: createNodeHttpAdapter(), sleep: fastSleep }, deps || {}));

    it('probe: /echo version + /settings CacheSize (MatriX)', () => {
        ts.reset();
        return make().probe().then(p => {
            assert.deepStrictEqual(p, { version: 'MatriX.152', matrix: true, cacheSize: 67108864 });
            const s = ts.requests[1];
            assert.strictEqual(s.method, 'POST');
            assert.strictEqual(s.headers['content-type'], 'application/json');
            assert.deepStrictEqual(JSON.parse(s.body), { action: 'get' });
            ts.requests.forEach(r => {
                assert.strictEqual(r.headers.authorization, BASIC, 'Basic auth on every request');
                assert.strictEqual(r.headers.origin, undefined);
                assert.strictEqual(r.headers.referer, undefined);
            });
        });
    });

    it('probe: wrong credentials → AUTH (401 + WWW-Authenticate)', () => rejects(make({ password: 'FIXTURE-wrong' }).probe(), 'AUTH'));
    it('probe: legacy server without CacheSize → UNSUPPORTED', () => rejects(make({ baseUrl: legacy.base, user: '', password: '' }).probe(), 'UNSUPPORTED'));

    it('add prefers magnet, tags data with the cinedrive marker, save_to_db default false', () => {
        ts.reset();
        const c = make();
        return c.add({ magnet: 'magnet:?xt=urn:btih:' + H1, torrentUrl: 'http://127.0.0.1:1/x.torrent', title: 'The General',
            category: 'movie', data: { tmdb: 900001 } }).then(st => {
            assert.strictEqual(st.hash, H1);
            assert.deepStrictEqual(JSON.parse(ts.requests[0].body), { action: 'get', hash: H1 }, 'ownership check before add');
            const body = addBodies(ts)[0];
            assert.strictEqual(body.action, 'add');
            assert.strictEqual(body.link, 'magnet:?xt=urn:btih:' + H1);
            assert.strictEqual(body.save_to_db, false);
            assert.deepStrictEqual(JSON.parse(body.data), { cinedrive: 1, tmdb: 900001 });
            assert.ok(c.ownership.has(H1));
        });
    });

    it('add by bare infohash and by torrent URL', () => {
        ts.reset();
        const c = make();
        return c.add({ infohash: H2.toUpperCase() }).then(() => c.add({ torrentUrl: 'http://127.0.0.1:1/FIXTURE.torrent' })).then(st => {
            const adds = addBodies(ts);
            assert.strictEqual(adds[0].link, H2);
            assert.strictEqual(adds[1].link, 'http://127.0.0.1:1/FIXTURE.torrent');
            assert.ok(ts.requests.some(r => r.path === '/torrents' && JSON.parse(r.body).action === 'list'), 'URL add lists first');
            assert.strictEqual(st.hash, '3'.repeat(40));
        });
    });

    it('add with nothing usable → CONFIG', () => rejects(make().add({ magnet: 'magnet:?xt=urn:sha1:x' }), 'CONFIG'));

    it('get: 404 → null; waitForFiles polls until file_stats exist', () => {
        const c = make();
        return c.get(H5).then(st => {
            assert.strictEqual(st, null);
            return c.add({ infohash: H1 });
        }).then(() => c.waitForFiles(H1, { intervalMs: 1 })).then(st => {
            assert.strictEqual(st.stat, 3);
            const files = videoFiles(st.file_stats, { isSerial: true });
            assert.deepStrictEqual(files.map(f => f.id), [3, 2, 1]);
            assert.deepStrictEqual(files[0].subtitles.map(s => s.id), [4]);
        });
    });

    it('waitForFiles gives up after the tries and drops our torrent', () => {
        ts.state.readyAfter = 1000;
        const c = make();
        return c.add({ infohash: H2 }).then(() => rejects(c.waitForFiles(H2, { intervalMs: 1, tries: 3 }), 'TIMEOUT')).then(() => {
            assert.ok(ts.state.log.indexOf('drop:' + H2) >= 0);
            ts.state.readyAfter = 1;
        });
    });

    it('waitForFiles can be cancelled', () => {
        ts.state.readyAfter = 1000;
        const c = make({}, { sleep: undefined });
        const src = createCancelSource();
        const p = c.add({ infohash: H2 }).then(() => {
            setTimeout(() => src.cancel(), 30);
            return c.waitForFiles(H2, { intervalMs: 2000, signal: src.signal });
        });
        return rejects(p, 'CANCELED').then(() => { ts.state.readyAfter = 1; });
    });

    it('list flags our torrents; drop/rem refuse foreign torrents', () => {
        ts.state.torrents[H5] = { status: require('../../../tests/contract/mock_servers').fixtureJson('ts/torrents_list_foreign.json')[0], polls: 0 };
        const c = make();
        return c.add({ infohash: H1 }).then(() => c.list()).then(list => {
            const mine = list.filter(t => t.hash === H1)[0], foreign = list.filter(t => t.hash === H5)[0];
            assert.strictEqual(mine.cinedrive, true);
            assert.strictEqual(foreign.cinedrive, false);
            return rejects(c.drop(H5), 'NOT_OWNED');
        }).then(() => rejects(c.rem(H5), 'NOT_OWNED')).then(() => {
            assert.ok(ts.state.log.indexOf('drop:' + H5) < 0);
            assert.ok(ts.state.log.indexOf('rem:' + H5) < 0);
            assert.ok(ts.state.log.indexOf('wipe') < 0, 'wipe is never sent');
            return c.drop(H1);
        }).then(() => c.rem(H1)).then(() => {
            assert.ok(ts.state.log.indexOf('rem:' + H1) >= 0);
            assert.strictEqual(c.ownership.has(H1), false);
        });
    });

    it('re-adding a torrent another app added does not take it over (rem/drop still refused)', () => {
        const H7 = '7'.repeat(40);
        const foreign = require('../../../tests/contract/mock_servers').fixtureJson('ts/torrents_list_foreign.json')[0];
        foreign.hash = H7;
        ts.state.torrents[H7] = { status: foreign, polls: 0 };
        ts.state.readyAfter = 1000;
        const c = make();
        return c.add({ magnet: 'magnet:?xt=urn:btih:' + H7, title: 'Fixture' }).then(st => {
            assert.strictEqual(st.preexisting, true);
            assert.strictEqual(st.cinedrive, false);
            assert.strictEqual(c.ownership.has(H7), false);
            assert.strictEqual(ts.state.torrents[H7].status.data, foreign.data, 'the other app\'s data is kept');
            return rejects(c.rem(H7), 'NOT_OWNED');
        }).then(() => rejects(c.drop(H7), 'NOT_OWNED'))
            .then(() => rejects(c.waitForFiles(H7, { intervalMs: 1, tries: 2 }), 'TIMEOUT'))
            .then(() => {
                assert.ok(ts.state.log.indexOf('drop:' + H7) < 0, 'give-up does not drop a foreign torrent');
                assert.ok(ts.state.log.indexOf('rem:' + H7) < 0);
                return c.list();
            }).then(list => {
                assert.strictEqual(list.filter(t => t.hash === H7)[0].cinedrive, false);
                ts.state.readyAfter = 1;
            });
    });

    it('a torrent URL that resolves to a foreign torrent is not claimed (list before add)', () => {
        const H3 = '3'.repeat(40);
        const foreign = require('../../../tests/contract/mock_servers').fixtureJson('ts/torrents_list_foreign.json')[0];
        foreign.hash = H3;
        const saved = ts.state.torrents[H3];
        ts.state.torrents[H3] = { status: foreign, polls: 0 };
        const c = make();
        return c.add({ torrentUrl: 'http://127.0.0.1:1/FIXTURE-other.torrent' }).then(st => {
            assert.strictEqual(st.preexisting, true);
            assert.strictEqual(st.cinedrive, false);
            assert.strictEqual(c.ownership.has(H3), false);
            return rejects(c.rem(H3), 'NOT_OWNED');
        }).then(() => { if (saved) ts.state.torrents[H3] = saved; else delete ts.state.torrents[H3]; });
    });

    it('re-adding our own torrent keeps it ours', () => {
        const H8 = '8'.repeat(40);
        const c = make();
        return c.add({ infohash: H8 }).then(() => make().add({ infohash: H8 })).then(st => {
            assert.strictEqual(st.preexisting, true);
            assert.strictEqual(st.cinedrive, true, 'our data marker is on the torrent');
        });
    });

    it('a torrent URL with an indexer key needs explicit consent (CONSENT_REQUIRED, nothing sent)', () => {
        ts.reset();
        const keyed = 'http://jackett.invalid/dl/fixture-a/?jackett_apikey=FIXTURE-SECRETKEY&path=FIXTURE';
        return rejects(make().add({ torrentUrl: keyed }), 'CONSENT_REQUIRED').then(e => {
            assert.strictEqual(ts.requests.length, 0);
            assert.ok(e.message.indexOf('FIXTURE-SECRETKEY') < 0);
        });
    });

    it('with consent the keyed link is sent; the key is scrubbed from TorrServer error text', () => {
        ts.reset();
        const keyed = 'http://jackett.invalid/dl/fixture-a/?jackett_apikey=FIXTURE-SECRETKEY&path=FIXTURE';
        // MOCK: the add request (only) fails the way TorrServer reports a failed fetch, quoting the link.
        const inner = createNodeHttpAdapter();
        const failingAdd = { request: req => inner.request(req).then(res => {
            const body = req.body ? JSON.parse(req.body) : {};
            if (body.action !== 'add') return res;
            return { status: 500, headers: {}, body: Buffer.from(JSON.stringify({ error: 'Get "' + keyed + '": dial tcp: lookup jackett.invalid: no such host' })) };
        }) };
        return rejects(make({}, { http: failingAdd }).add({ torrentUrl: keyed, allowKeyedTorrentUrl: true }), 'HTTP').then(e => {
            assert.strictEqual(addBodies(ts).pop().link, keyed);
            assert.ok(typeof e.bodyText === 'string' && e.bodyText.indexOf('dial tcp') >= 0, e.bodyText);
            assert.ok(e.bodyText.indexOf('FIXTURE-SECRETKEY') < 0, e.bodyText);
            assert.ok(e.message.indexOf('FIXTURE-SECRETKEY') < 0);
        });
    });

    it('waitForFiles fails fast with NOT_FOUND when the torrent is gone (404)', () => {
        let sleeps = 0;
        const c = make({}, { sleep: () => { sleeps++; return Promise.resolve(); } });
        return rejects(c.waitForFiles('9'.repeat(40), { intervalMs: 1 }), 'NOT_FOUND').then(() => assert.strictEqual(sleeps, 0));
    });

    it('category and poster are checked before anything is sent', () => {
        ts.reset();
        const c = make();
        return rejects(c.add({ infohash: H1, category: 'xxx' }), 'CONFIG')
            .then(() => rejects(c.add({ infohash: H1, poster: 'javascript:alert(1)' }), 'CONFIG'))
            .then(() => rejects(c.add({ infohash: H1, poster: 'https://img.invalid/' + 'a'.repeat(2100) }), 'CONFIG'))
            .then(() => {
                assert.strictEqual(ts.requests.length, 0);
                return c.add({ infohash: H1, category: 'tv', poster: 'https://img.invalid/FIXTURE.jpg' });
            });
    });

    it('drop is allowed for a torrent carrying our data marker even after a restart (new ownership set)', () => {
        const first = make();
        return first.add({ infohash: H2 }).then(() => make().drop(H2)).then(() => assert.ok(ts.state.log.indexOf('drop:' + H2) >= 0));
    });

    it('stream URL: basename, link, 1-based index, mode; credentials only in headers', () => {
        const c = make();
        const r = c.streamRequest(H1, 2, { fileName: 'Folder/Fixture Show S01E02.mkv' });
        assert.strictEqual(r.url, ts.base + '/stream/Fixture%20Show%20S01E02.mkv?link=' + H1 + '&index=2&play');
        assert.deepStrictEqual(r.headers, { Authorization: BASIC });
        assert.ok(r.url.indexOf(USER) < 0 && r.url.indexOf(PASS) < 0);
        assert.ok(/&preload$/.test(c.streamRequest(H1, 1, { mode: 'preload' }).url));
        assert.throws(() => c.streamRequest(H1, 0), e => e.code === 'CONFIG');
        assert.throws(() => c.streamRequest('nothex', 1), e => e.code === 'CONFIG');
        assert.deepStrictEqual(make({ user: '', password: '' }).streamRequest(H1, 1).headers, {});
    });

    it('preload: fires &preload, polls &stat until ≥ 95 %', () => {
        ts.state.statCalls = 0;
        const c = make();
        const seen = [];
        return c.add({ infohash: H1 }).then(() => c.preload(H1, 1, { intervalMs: 1, onProgress: p => seen.push(p.ratio) })).then(st => {
            assert.ok(st.preloaded_bytes / st.preload_size >= 0.95);
            assert.deepStrictEqual(seen.map(x => Math.round(x * 100)), [0, 20, 60, 97]);
            assert.ok(ts.state.log.indexOf('preload:' + H1) >= 0);
            const stat = ts.requests.filter(r => r.query.stat !== undefined)[0];
            assert.strictEqual(stat.headers.authorization, BASIC, '/stream is authenticated too');
        });
    });

    it('preload: no progress → TIMEOUT', () => {
        ts.state.stallStat = true;
        let t = 0;
        const c = make();
        return rejects(c.preload(H1, 1, { intervalMs: 1, stallMs: 30000, now: () => (t += 10000) }), 'TIMEOUT').then(() => { ts.state.stallStat = false; });
    });

    it('cache: CacheState or null', () => {
        const c = make();
        return c.cache(H1).then(cs => {
            assert.strictEqual(cs.Capacity, 67108864);
            return c.cache(H5.replace(/5/g, '6'));
        }).then(cs => assert.strictEqual(cs, null));
    });

    it('cross-origin redirect never forwards Basic auth', () => {
        other.reset();
        ts.override({ match: /^\/settings$/, redirect: other.base + '/settings', status: 307, times: 1 });
        return rejects(make().probe(), 'REDIRECT').then(() => assert.strictEqual(other.requests.length, 0));
    });

    it('timeouts and malformed JSON map to codes', () => {
        ts.override({ match: /^\/torrents$/, delayMs: 300, times: 1 });
        return rejects(make().get(H1, { timeoutMs: 50 }), 'TIMEOUT').then(() => {
            ts.override({ match: /^\/torrents$/, status: 200, body: '[{', times: 1 });
            return rejects(make().list(), 'BAD_JSON');
        });
    });

    it('rejects base URLs with userinfo (credentials have their own fields)', () => {
        assert.throws(() => make({ baseUrl: 'http://' + USER + ':' + PASS + '@127.0.0.1:1' }), e => e.code === 'CONFIG' && e.message.indexOf(PASS) < 0);
    });
});
