// SPDX-License-Identifier: MIT
'use strict';
// Unit tests: infohash, URL helpers/redaction, SourceResult normalization, merge/sort, rate limiter.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ih = require('../common/infohash');
const U = require('../common/url_util');
const SR = require('../common/source_result');
const { mergeResults, sortResults } = require('../common/merge_results');
const { createRateLimiter } = require('../common/rate_limiter');
const { createCancelSource } = require('../common/cancel');

const H1 = '1'.repeat(40), H2 = '2'.repeat(40);

describe('providers: infohash', () => {
    it('normalizes 40-hex and base32', () => {
        assert.strictEqual(ih.normalizeInfohash('ABCDEF' + '0'.repeat(34)), 'abcdef' + '0'.repeat(34));
        // base32 "CEIRCEIR..." of 0x11 bytes = 40 x "1"
        const b32 = 'CEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIR';
        assert.strictEqual(ih.normalizeInfohash(b32), H1);
        assert.strictEqual(ih.normalizeInfohash('xyz'), null);
        assert.strictEqual(ih.normalizeInfohash(null), null);
    });
    it('extracts from magnets and rejects non-btih', () => {
        assert.strictEqual(ih.infohashFromMagnet('magnet:?dn=x&xt=urn:btih:' + H1.toUpperCase() + '&tr=udp%3A%2F%2Fx.invalid'), H1);
        assert.strictEqual(ih.infohashFromMagnet('magnet:?xt=urn:sha1:' + H1), null);
        assert.strictEqual(ih.infohashFromMagnet('http://x.invalid/?xt=urn:btih:' + H1), null);
        assert.strictEqual(ih.magnetFromInfohash(H2, 'a b'), 'magnet:?xt=urn:btih:' + H2 + '&dn=a%20b');
    });
});

describe('providers: URL helpers', () => {
    it('validates user base URLs', () => {
        assert.strictEqual(U.normalizeBaseUrl(' http://127.0.0.1:9117/jackett/ '), 'http://127.0.0.1:9117/jackett');
        ['', 'ftp://h.invalid', 'http://u:p@h.invalid', 'http://h.invalid/?a=1', 'not a url', 'http://h.invalid/' + 'a'.repeat(3000)]
            .forEach(bad => assert.throws(() => U.normalizeBaseUrl(bad), e => e.code === 'CONFIG', bad));
        assert.throws(() => U.normalizeBaseUrl('http://h.invalid', { requireHttps: true }), e => e.code === 'CONFIG');
    });
    it('redacts query, userinfo and magnets', () => {
        assert.strictEqual(U.redactUrl('http://u:FIXTURE-pw@h.invalid:81/a/b?apikey=FIXTURE-key'), 'http://h.invalid:81/a/b?<redacted>');
        assert.strictEqual(U.redactUrl('magnet:?xt=urn:btih:' + H1), 'magnet:<redacted>');
    });
    it('strips secret params for stable ids', () => {
        const s = U.stripSecretParams('http://h.invalid/dl/x/?jackett_apikey=FIXTURE&path=P&file=F');
        assert.strictEqual(s, 'http://h.invalid/dl/x/?path=P&file=F');
    });
    it('builds repeated and bracket keys', () => {
        assert.strictEqual(U.buildUrl('http://h.invalid', '/s', { a: [1, 2], 'Category[]': '2000,5070', e: '', n: null }),
            'http://h.invalid/s?a=1&a=2&Category[]=2000%2C5070');
    });
});

describe('providers: SourceResult', () => {
    it('builds the §5.1 model with confidence and sourceId', () => {
        const r = SR.makeSourceResult({ providerId: 'jackett:a', rank: 2, now: 5,
            title: 'Fixture\u0007 Show S01E02 1080p WEB-DL x265', tracker: 'T', size: 1073741824, seeders: '5', leechers: -1,
            publishDate: '2024-01-01T00:00:00', magnet: 'magnet:?xt=urn:btih:' + H1, categories: [5000, 'x', 5000], languages: ['rus'],
            extra: { kind: 'fixture' } });
        assert.strictEqual(r.title, 'Fixture Show S01E02 1080p WEB-DL x265');
        assert.strictEqual(r.sourceId, 'btih:' + H1);
        assert.strictEqual(r.uri.infohash, H1);
        assert.strictEqual(r.size, 1073741824);
        assert.strictEqual(r.sizeText, '1.0 GB');
        assert.strictEqual(r.seeders, 5);
        assert.strictEqual(r.leechers, null);
        assert.strictEqual(r.publishDate, '2024-01-01T00:00:00.000Z');
        assert.deepStrictEqual(r.quality, { resolution: '1080p', source: 'WEB-DL', hdr: null, is3d: false });
        assert.strictEqual(r.vcodec, 'hevc');
        assert.deepStrictEqual(r.season, [1]);
        assert.strictEqual(r.episode, '2');
        assert.deepStrictEqual(r.categories, [5000]);
        assert.strictEqual(r.confidence.resolution, 'title');
        assert.strictEqual(r.confidence.quality, 'title');
        assert.strictEqual(r.confidence.codec, 'title');
        assert.strictEqual(r.confidence.languages, 'provider');
        assert.strictEqual(r.confidence.acodec, 'none');
        assert.strictEqual(r.rank, 2);
    });
    it('prefers provided (probe) fields over title guesses', () => {
        const r = SR.makeSourceResult({ providerId: 'p', title: 'Fixture 720p x264', infohash: H2,
            provided: { resolution: '2160p', vcodec: 'hevc', source: 'probe' } });
        assert.strictEqual(r.quality.resolution, '2160p');
        assert.strictEqual(r.vcodec, 'hevc');
        assert.strictEqual(r.confidence.resolution, 'probe');
        assert.strictEqual(r.confidence.codec, 'probe');
    });
    it('season defaults to [1] only for serials', () => {
        assert.deepStrictEqual(SR.makeSourceResult({ providerId: 'p', title: 'Fixture', infohash: H1, isSerial: true }).season, [1]);
        assert.deepStrictEqual(SR.makeSourceResult({ providerId: 'p', title: 'Fixture', infohash: H1 }).season, []);
    });
    it('rejects results without title or link; keeps torrent URL ids secret-free', () => {
        assert.strictEqual(SR.makeSourceResult({ providerId: 'p', title: '', infohash: H1 }), null);
        assert.strictEqual(SR.makeSourceResult({ providerId: 'p', title: 'x' }), null);
        assert.strictEqual(SR.makeSourceResult({ providerId: 'p', title: 'x', torrentUrl: 'javascript:alert(1)' }), null);
        const a = SR.makeSourceResult({ providerId: 'p', title: 'x', torrentUrl: 'http://h.invalid/dl?apikey=FIXTURE-A&f=1' });
        const b = SR.makeSourceResult({ providerId: 'p', title: 'x', torrentUrl: 'http://h.invalid/dl?apikey=FIXTURE-B&f=1' });
        assert.ok(/^url:[0-9a-f]{40}$/.test(a.sourceId));
        assert.strictEqual(a.sourceId, b.sourceId);
        assert.ok(JSON.stringify(SR.publicView(a)).indexOf('FIXTURE-A') < 0);
        assert.strictEqual(SR.publicView(a).uri.hasTorrentUrl, true);
    });
    it('parses sizes and dates', () => {
        assert.strictEqual(SR.parseSizeText('1.5 GB'), 1610612736);
        assert.strictEqual(SR.parseSizeText('700 MiB'), 734003200);
        assert.strictEqual(SR.parseSizeText('1,5 ГБ'), 1610612736);
        assert.strictEqual(SR.parseSizeText('1 PB'), null, 'unknown unit');
        assert.strictEqual(SR.parseSizeText('abc 12'), null, 'anchored');
        assert.strictEqual(SR.parseSizeText('12'), 12);
        assert.strictEqual(SR.toIsoDate('0001-01-01T00:00:00'), null);
        assert.strictEqual(SR.toIsoDate('garbage'), null);
        assert.strictEqual(SR.toIsoDate(1704067200), '2024-01-01T00:00:00.000Z');
    });
});

describe('providers: infohash vs magnet, secret scrubbing', () => {
    it('when InfoHash and magnet disagree the magnet wins and the conflict is recorded', () => {
        const r = SR.makeSourceResult({ providerId: 'p', title: 'Fixture', infohash: 'a'.repeat(40), magnet: 'magnet:?xt=urn:btih:' + 'b'.repeat(40) });
        assert.strictEqual(r.uri.infohash, 'b'.repeat(40));
        assert.strictEqual(r.sourceId, 'btih:' + 'b'.repeat(40));
        assert.strictEqual(r.extra.infohashConflict, 'a'.repeat(40));
        const same = SR.makeSourceResult({ providerId: 'p', title: 'Fixture', infohash: H1, magnet: 'magnet:?xt=urn:btih:' + H1, extra: { k: 1 } });
        assert.deepStrictEqual(same.extra, { k: 1 });
    });
    it('scrubSecrets removes keys of other services, tokens, userinfo and literal values', () => {
        const t = U.scrubSecrets('{"error":"Get \\"http://j.invalid/dl/x/?jackett_apikey=FIXTURE-K1&path=a\\"","apikey":"FIXTURE-K2"} ' +
            'api_key=FIXTURE-K3 Bearer FIXTURE-K4 Basic Zm9vOmJhcg== http://u:FIXTURE-K5@h.invalid/ lit FIXTURE-K6', ['FIXTURE-K6']);
        ['FIXTURE-K1', 'FIXTURE-K2', 'FIXTURE-K3', 'FIXTURE-K4', 'Zm9vOmJhcg', 'FIXTURE-K5', 'FIXTURE-K6'].forEach(k => assert.ok(t.indexOf(k) < 0, k + ' in ' + t));
        assert.ok(t.indexOf('path=a') >= 0, 'non-secret text stays');
        assert.strictEqual(U.hasSecretParams('http://h.invalid/dl/?jackett_apikey=x'), true);
        assert.strictEqual(U.hasSecretParams('http://h.invalid/1/download?apikey=x&link=y'), true);
        assert.strictEqual(U.hasSecretParams('http://h.invalid/a.torrent'), false);
    });
});

describe('providers: merge and sort (§5.4)', () => {
    const mk = (o) => SR.makeSourceResult(Object.assign({ providerId: 'p', title: 'Fixture', now: 1 }, o));
    it('dedupes by infohash and prefers magnet, then lower rank, then newer', () => {
        const urlOnly = mk({ providerId: 'a', rank: 0, torrentUrl: 'http://h.invalid/1', seeders: 3 });
        const lowRankMagnet = mk({ providerId: 'b', rank: 5, infohash: H1, seeders: 9 });
        const highRankMagnet = mk({ providerId: 'c', rank: 1, infohash: H1, seeders: 4 });
        const newer = mk({ providerId: 'd', rank: 1, infohash: H1, seeders: 1, now: 99 });
        const out = mergeResults([urlOnly, lowRankMagnet, highRankMagnet, newer]);
        assert.strictEqual(out.length, 2);
        const m = out.filter(r => r.uri.infohash === H1)[0];
        assert.strictEqual(m.providerId, 'd');
        assert.deepStrictEqual(m.alsoFrom, ['b', 'c', 'd']);
        assert.strictEqual(m.seeders, 9, 'keeps the best seeder count seen');
    });
    it('does not change its input objects (results already sent via onPartial stay as they were)', () => {
        const a = mk({ providerId: 'a', rank: 1, infohash: H1, seeders: 2 });
        const b = mk({ providerId: 'b', rank: 0, infohash: H1, seeders: null, leechers: 7 });
        const snapA = JSON.stringify(a), snapB = JSON.stringify(b);
        const out = mergeResults([a, b]);
        assert.strictEqual(JSON.stringify(a), snapA);
        assert.strictEqual(JSON.stringify(b), snapB);
        assert.strictEqual(a.alsoFrom, undefined);
        assert.strictEqual(out[0].providerId, 'b');
        assert.strictEqual(out[0].seeders, 2);
        assert.deepStrictEqual(out[0].alsoFrom, ['a', 'b']);
        assert.ok(out[0] !== a && out[0] !== b);
    });
    it('falls back to title|size|tracker keys', () => {
        const a = mk({ torrentUrl: 'http://h.invalid/a', title: 'X' }), b = mk({ torrentUrl: 'http://h.invalid/a', title: 'X' });
        assert.strictEqual(mergeResults([a, b]).length, 1);
    });
    it('sorts by seeders, ties by rank, stable', () => {
        const list = [];
        for (let i = 0; i < 30; i++) list.push({ seeders: i % 3, rank: i % 2, size: 0, id: i });
        const s = sortResults(list);
        assert.strictEqual(s[0].seeders, 2);
        assert.strictEqual(s[0].rank, 0);
        const ties = s.filter(r => r.seeders === 2 && r.rank === 0).map(r => r.id);
        assert.deepStrictEqual(ties, ties.slice().sort((x, y) => x - y));
        assert.strictEqual(sortResults(list, 'priority')[0].rank, 0);
    });
});

describe('providers: rate limiter', () => {
    it('caps concurrency and rate', () => {
        const lim = createRateLimiter({ ratePerSec: 5, maxConcurrent: 2 });
        const started = [];
        const t0 = Date.now();
        const jobs = [];
        for (let i = 0; i < 7; i++) jobs.push(lim.schedule(() => { started.push(Date.now() - t0); return new Promise(r => setTimeout(r, 20)); }));
        return Promise.all(jobs).then(() => {
            assert.strictEqual(lim.stats().maxActiveSeen, 2);
            assert.ok(started[5] >= 900, '6th start must wait for the 1 s window (started at ' + started[5] + ' ms)');
        });
    });
    it('pause delays new starts; queued jobs can be cancelled', () => {
        const lim = createRateLimiter({ ratePerSec: 100, maxConcurrent: 1 });
        lim.pause(150);
        const t0 = Date.now();
        const c = createCancelSource();
        const cancelled = lim.schedule(() => Promise.resolve(1), c.signal).then(() => 'ran', e => e.code);
        c.cancel();
        return Promise.all([lim.schedule(() => Date.now() - t0), cancelled]).then(r => {
            assert.ok(r[0] >= 140, 'started after the pause, got ' + r[0]);
            assert.strictEqual(r[1], 'ECANCELED');
        });
    });
});
