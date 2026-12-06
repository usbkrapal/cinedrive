// SPDX-License-Identifier: MIT
'use strict';
// Contract tests (API_COMPATIBILITY §7): Jackett, JacRed and Prowlarr adapters against the loopback MOCK
// servers in tests/contract/mock_servers.js serving synthetic FIXTURE responses.
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const { startMock, fixture } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('./lib/node_http_adapter');
const { createJackettAdapter } = require('../jackett/jackett_adapter');
const { createJacredAdapter } = require('../jacred/jacred_adapter');
const { createProwlarrAdapter } = require('../prowlarr/prowlarr_adapter');
const { createCancelSource } = require('../common/cancel');
const { publicView } = require('../common/source_result');

const JACKETT_KEY = 'FIXTURE-jackett-key';
const JACRED_KEY = 'FIXTURE-jacred-key';
const PROWLARR_KEY = 'FIXTURE-prowlarr-key';
const H1 = '1'.repeat(40), H2 = '2'.repeat(40);

function logSink() {
    const lines = [];
    const fn = (level, msg, fields) => { lines.push(level + ' ' + msg + ' ' + JSON.stringify(fields || {})); };
    fn.lines = lines;
    return fn;
}
function rejects(p, code) {
    return p.then(() => { throw new Error('expected rejection ' + code); }, e => { assert.strictEqual(e.code, code, e.message); return e; });
}

describe('contract: Jackett JSON adapter', () => {
    let mock, other, http, log;
    before(() => Promise.all([startMock('jackett', { apiKey: JACKETT_KEY }), startMock('jackett', { apiKey: JACKETT_KEY })])
        .then(m => { mock = m[0]; other = m[1]; }));
    after(() => Promise.all([mock.close(), other.close()]));
    const make = (extra) => {
        http = createNodeHttpAdapter();
        log = logSink();
        return createJackettAdapter(Object.assign({ id: 'j1', baseUrl: mock.base + '/', apiKey: JACKETT_KEY }, extra || {}), { http: http, log: log, now: () => 1000 });
    };

    it('sends the documented request shape (§7.3)', () => {
        mock.reset();
        return make().search({ query: 'The General', categories: [2000, 5070] }).then(() => {
            const r = mock.requests[0];
            assert.strictEqual(r.method, 'GET');
            assert.strictEqual(r.path, '/api/v2.0/indexers/all/results');
            assert.strictEqual(r.query.apikey, JACKETT_KEY, 'query key is exactly "apikey"');
            assert.strictEqual(r.query.Query, 'The General');
            assert.strictEqual(r.query['Category[]'], '2000,5070');
            assert.strictEqual(r.headers['x-api-key'], undefined);
            assert.strictEqual(r.headers.origin, undefined);
            assert.strictEqual(r.headers.referer, undefined);
            assert.ok(!/Chrome\/106/.test(r.headers['user-agent']));
        });
    });

    it('maps results per §5.2 (Peers = leechers, Link secret, 0001 date dropped, indexer warnings)', () => {
        return make().search({ query: 'x' }).then(res => {
            assert.strictEqual(res.results.length, 4);
            assert.strictEqual(res.meta.kind, 'jackett');
            const a = res.results[0];
            assert.strictEqual(a.providerId, 'jackett:j1');
            assert.strictEqual(a.sourceId, 'btih:' + H1);
            assert.strictEqual(a.seeders, 120);
            assert.strictEqual(a.leechers, 15);
            assert.strictEqual(a.quality.resolution, '1080p');
            assert.strictEqual(a.confidence.quality, 'title');
            const linkOnly = res.results[1];
            assert.strictEqual(linkOnly.uri.infohash, null);
            assert.ok(linkOnly.uri.torrentUrl.indexOf(mock.origin + '/dl/') === 0);
            assert.ok(/^url:/.test(linkOnly.sourceId));
            assert.ok(JSON.stringify(publicView(linkOnly)).indexOf(JACKETT_KEY) < 0, 'public view hides the proxy key');
            assert.strictEqual(res.results[3].uri.infohash, H1, 'infohash from magnet when InfoHash is null');
            assert.strictEqual(res.results[3].publishDate, null, '0001-01-01 dropped');
            assert.deepStrictEqual(res.warnings, [{ indexer: 'Fixture Broken', error: 'FIXTURE indexer failure' }]);
        });
    });

    it('auto-detects JacRed by "jacred": true', () => {
        const res = make().parseResults(JSON.parse(fixture('jacred/results_ok.json', 'http://127.0.0.1:1')), {});
        assert.strictEqual(res.meta.kind, 'jacred');
        assert.strictEqual(res.results[0].quality.resolution, '2160p');
    });

    it('wrong key → AUTH; key never in errors or logs', () => {
        const a = make({ apiKey: 'FIXTURE-wrong-key' });
        return rejects(a.search({ query: 'x' }), 'AUTH').then(e => {
            assert.ok(e.message.indexOf('FIXTURE-wrong-key') < 0);
            assert.ok(log.lines.join('\n').indexOf('FIXTURE-wrong-key') < 0);
            assert.ok(log.lines.length > 0);
        });
    });

    it('success logs carry no key either', () => make().search({ query: 'x' }).then(() => {
        assert.ok(log.lines.join('\n').indexOf(JACKETT_KEY) < 0, log.lines.join('\n'));
    }));

    it('unknown indexer → HTTP 404', () => rejects(make({ indexer: 'nope' }).search({ query: 'x' }), 'HTTP').then(e => assert.strictEqual(e.status, 404)));

    it('malformed JSON → BAD_JSON', () => {
        mock.override({ match: /results$/, status: 200, body: fixture('jackett/results_malformed.txt'), times: 1 });
        return rejects(make().search({ query: 'x' }), 'BAD_JSON');
    });

    it('wrong shape → BAD_RESPONSE', () => {
        mock.override({ match: /results$/, status: 200, body: '{"Nope":[]}', times: 1 });
        return rejects(make().search({ query: 'x' }), 'BAD_RESPONSE');
    });

    it('oversize body → TOO_BIG', () => rejects(make({ maxBytes: 512 }).search({ query: 'x' }), 'TOO_BIG'));

    it('slow server → TIMEOUT', () => {
        mock.override({ match: /results$/, delayMs: 600, times: 1 });
        return rejects(make({ timeoutMs: 100 }).search({ query: 'x' }), 'TIMEOUT');
    });

    it('cancel → CANCELED', () => {
        mock.override({ match: /results$/, delayMs: 600, times: 1 });
        const c = createCancelSource();
        const p = make().search({ query: 'x' }, { signal: c.signal });
        setTimeout(() => c.cancel(), 50);
        return rejects(p, 'CANCELED');
    });

    it('same-origin redirect is followed with the key', () => {
        mock.reset();
        mock.override({ match: /^\/moved\//, redirect: '/api/v2.0/indexers/all/results?apikey=' + JACKETT_KEY + '&Query=x', status: 302 });
        const a = createJackettAdapter({ id: 'j1', baseUrl: mock.base + '/moved', apiKey: JACKETT_KEY }, { http: createNodeHttpAdapter() });
        return a.search({ query: 'x' }).then(res => assert.strictEqual(res.results.length, 4));
    });

    it('cross-origin redirect → REDIRECT, nothing sent to the other origin', () => {
        other.reset();
        mock.override({ match: /results$/, redirect: other.base + '/api/v2.0/indexers/all/results', status: 307, times: 1 });
        return rejects(make().search({ query: 'x' }), 'REDIRECT').then(e => {
            assert.strictEqual(other.requests.length, 0);
            assert.ok(e.message.indexOf(JACKETT_KEY) < 0);
            assert.ok(http.seen.every(s => s.url.indexOf(other.origin) !== 0));
        });
    });

    it('empty result set', () => make().search({ query: 'nothing' }).then(r => assert.deepStrictEqual(r.results, [])));
    it('empty query is a CONFIG error without a request', () => rejects(make().search({ query: '' }), 'CONFIG'));
    it('rejects base URLs with credentials', () => assert.throws(() => make({ baseUrl: 'http://u:p@127.0.0.1:1' }), e => e.code === 'CONFIG'));
});

describe('contract: JacRed adapter', () => {
    let mock;
    before(() => startMock('jacred', { apiKey: JACRED_KEY }).then(m => { mock = m; }));
    after(() => mock.close());
    const make = (extra) => createJacredAdapter(Object.assign({ id: 'r1', baseUrl: mock.base, apiKey: JACRED_KEY }, extra || {}), { http: createNodeHttpAdapter() });

    it('sends key as X-Api-Key, is_serial always, own UA (§7.3)', () => {
        mock.reset();
        return make().search({ query: 'Фикстура', title: 'Фикстура', titleOriginal: 'The General', year: 1926 }).then(() => {
            const r = mock.requests[0];
            assert.strictEqual(r.path, '/api/v2.0/indexers/all/results');
            assert.strictEqual(r.headers['x-api-key'], JACRED_KEY);
            assert.strictEqual(r.query.apikey, undefined, 'key not in the URL');
            assert.strictEqual(r.query.is_serial, '-1');
            assert.strictEqual(r.query.query, 'Фикстура');
            assert.strictEqual(r.query.title_original, 'The General');
            assert.strictEqual(r.query.year, '1926');
            assert.ok(!/Chrome\/106/.test(r.headers['user-agent']));
        });
    });

    it('probe-derived fields win over title guesses', () => make().search({ query: 'x', isSerial: true }).then(res => {
        const a = res.results[0];
        assert.strictEqual(res.meta.kind, 'jacred');
        assert.strictEqual(a.tracker, 'fixture-a, fixture-b');
        assert.strictEqual(a.quality.resolution, '2160p');
        assert.strictEqual(a.confidence.resolution, 'provider');
        assert.strictEqual(a.vcodec, 'hevc');
        assert.strictEqual(a.confidence.vcodec, 'probe');
        assert.strictEqual(a.confidence.codec, 'probe');
        assert.deepStrictEqual(a.acodec, ['ac3', 'aac']);
        assert.strictEqual(a.audioChannels, 6);
        assert.deepStrictEqual(a.languages, ['rus', 'eng']);
        assert.deepStrictEqual(a.voices, ['FIXTURE Voice']);
        assert.strictEqual(a.size, 8589934592);
        const b = res.results[1];
        assert.deepStrictEqual(b.season, [1, 2]);
        assert.strictEqual(b.confidence.season, 'provider');
        assert.strictEqual(b.quality.resolution, '720p');
    }));

    it('wrong key → AUTH', () => rejects(make({ apiKey: 'FIXTURE-bad' }).search({ query: 'x' }), 'AUTH'));
    it('conf probe ok', () => make().probe().then(r => assert.deepStrictEqual(r, { ok: true, kind: 'jacred', configured: true, version: 'FIXTURE-1.0' })));
    it('conf probe with a bad key → AUTH', () => rejects(make({ apiKey: 'FIXTURE-bad' }).probe(), 'AUTH'));
    it('conf probe sends the key in the header only when the server accepts it there (§8 decision 5)', () => {
        mock.reset();
        return make().probe().then(() => {
            assert.strictEqual(mock.requests.length, 1);
            assert.strictEqual(mock.requests[0].headers['x-api-key'], JACRED_KEY);
            assert.strictEqual(mock.requests[0].query.apikey, undefined, 'key not in the URL');
        });
    });
    it('conf probe falls back to the documented ?apikey= form for a server that reads only the query', () => {
        let m2;
        return startMock('jacred', { apiKey: JACRED_KEY, confQueryOnly: true }).then(m => {
            m2 = m;
            return createJacredAdapter({ id: 'r2', baseUrl: m2.base, apiKey: JACRED_KEY }, { http: createNodeHttpAdapter() }).probe();
        }).then(r => {
            assert.strictEqual(r.ok, true);
            assert.strictEqual(m2.requests.length, 2);
            assert.strictEqual(m2.requests[0].query.apikey, undefined);
            assert.strictEqual(m2.requests[1].query.apikey, JACRED_KEY);
        }).then(() => m2.close(), e => m2.close().then(() => { throw e; }));
    });
    it('empty results', () => make().search({ query: 'nothing' }).then(r => assert.strictEqual(r.results.length, 0)));
    it('classic JacRed conf ({"apikey": bool} only) is JacRed too: open server ok, keyed via ?apikey=, bad key AUTH', () => {
        let m3;
        return startMock('jacred', { confLegacy: true }).then(m => {
            m3 = m;
            return createJacredAdapter({ id: 'r3', baseUrl: m3.base }, { http: createNodeHttpAdapter() }).probe();
        }).then(r => {
            assert.deepStrictEqual(r, { ok: true, kind: 'jacred', configured: null, version: null });
            return m3.close();
        }).then(() => startMock('jacred', { apiKey: JACRED_KEY, confLegacy: true, confQueryOnly: true })).then(m => {
            m3 = m;
            return createJacredAdapter({ id: 'r4', baseUrl: m3.base, apiKey: JACRED_KEY }, { http: createNodeHttpAdapter() }).probe();
        }).then(r => {
            assert.strictEqual(r.ok, true);
            assert.strictEqual(m3.requests.length, 2, 'header first, then the documented ?apikey= form');
            return rejects(createJacredAdapter({ id: 'r5', baseUrl: m3.base, apiKey: 'FIXTURE-bad' }, { http: createNodeHttpAdapter() }).probe(), 'AUTH');
        }).then(() => m3.close(), e => m3.close().then(() => { throw e; }));
    });
    it('a server whose conf is neither shape is UNSUPPORTED', () => {
        const http = { request: () => Promise.resolve({ status: 200, headers: {}, body: Buffer.from('{"hello":"FIXTURE"}'), url: 'http://fake-jacred.invalid/api/v1.0/conf' }) };
        return rejects(createJacredAdapter({ id: 'r6', baseUrl: 'http://fake-jacred.invalid' }, { http: http }).probe(), 'UNSUPPORTED');
    });
});

describe('contract: Prowlarr adapter', () => {
    let mock;
    before(() => startMock('prowlarr', { apiKey: PROWLARR_KEY }).then(m => { mock = m; }));
    after(() => mock.close());
    const make = (extra) => createProwlarrAdapter(Object.assign({ id: 'p1', baseUrl: mock.base, apiKey: PROWLARR_KEY }, extra || {}), { http: createNodeHttpAdapter() });

    it('X-Api-Key header, no key in URL, repeated categories, type (§7.3)', () => {
        mock.reset();
        return make().search({ query: 'Fixture Show', isSerial: true, categories: [5000, 5070] }).then(() => {
            const r = mock.requests[0];
            assert.strictEqual(r.path, '/api/v1/search');
            assert.strictEqual(r.headers['x-api-key'], PROWLARR_KEY);
            assert.ok(r.rawUrl.indexOf(PROWLARR_KEY) < 0);
            assert.ok(/categories=5000&categories=5070/.test(r.rawUrl));
            assert.strictEqual(r.query.type, 'tvsearch');
            assert.strictEqual(r.query.limit, '100');
        });
    });

    it('drops usenet, builds magnet from infoHash, keeps proxy URL secret', () => make().search({ query: 'x' }).then(res => {
        assert.strictEqual(res.results.length, 3);
        assert.strictEqual(res.meta.droppedNonTorrent, 1);
        const a = res.results[0];
        assert.strictEqual(a.uri.infohash, H2);
        assert.strictEqual(a.uri.magnet, 'magnet:?xt=urn:btih:' + H2);
        assert.ok(a.uri.torrentUrl.indexOf(PROWLARR_KEY) > 0, 'downloadUrl kept as secret torrentUrl');
        assert.ok(JSON.stringify(publicView(a)).indexOf(PROWLARR_KEY) < 0);
        assert.strictEqual(a.leechers, 4);
        assert.deepStrictEqual(a.categories, [5000]);
        assert.strictEqual(res.results[2].uri.infohash, H1, 'upper-case infoHash normalized');
        assert.strictEqual(res.results[1].uri.infohash, null);
    }));

    it('empty array → no results, flagged as possibly hiding an error', () => make().search({ query: 'nothing' }).then(r => {
        assert.strictEqual(r.results.length, 0);
        assert.strictEqual(r.meta.emptyMayHideError, true);
    }));

    it('400 → HTTP with the server message', () => rejects(make().search({ query: 'fail400' }), 'HTTP').then(e => {
        assert.strictEqual(e.status, 400);
        assert.ok(/FIXTURE search failed/.test(e.message));
    }));

    it('wrong key → AUTH', () => rejects(make({ apiKey: 'FIXTURE-nope' }).search({ query: 'x' }), 'AUTH'));
    it('400 text that quotes another service\'s key is scrubbed before it reaches the message', () => {
        mock.override({ match: /search$/, status: 400, times: 1,
            body: '{"message":"indexer error: GET http://jackett.invalid/api?apikey=FIXTURE-third-party&t=search failed; Authorization: Bearer FIXTURE-tok"}' });
        return rejects(make().search({ query: 'x' }), 'HTTP').then(e => {
            assert.ok(/indexer error/.test(e.message), e.message);
            assert.ok(e.message.indexOf('FIXTURE-third-party') < 0, e.message);
            assert.ok(e.message.indexOf('FIXTURE-tok') < 0, e.message);
            assert.ok(e.message.indexOf(PROWLARR_KEY) < 0);
        });
    });
    it('not an array → BAD_RESPONSE', () => {
        mock.override({ match: /search$/, status: 200, body: '{"results":[]}', times: 1 });
        return rejects(make().search({ query: 'x' }), 'BAD_RESPONSE');
    });
});
