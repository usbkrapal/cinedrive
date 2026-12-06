// SPDX-License-Identifier: MIT
'use strict';
// Review fixes sec-providers-2..5: bounded subtitle pairing, crafted items contained, result caps,
// TMDB size lists without a w-size. FIXTURE data, no network (parseResults is called directly).
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { videoFiles, MAX_VIDEOS, MAX_SUBS_PER_VIDEO, MAX_PAIRS } = require('../torrserver/torrserver_files');
const SR = require('../common/source_result');
const { createJackettAdapter } = require('../jackett/jackett_adapter');
const { createProwlarrAdapter } = require('../prowlarr/prowlarr_adapter');
const { createImageUrlBuilder } = require('../tmdb/tmdb_images');

const noHttp = { request: () => Promise.reject(Object.assign(new Error('no network in this test'), { code: 'ENET' })) };
const H = n => ('0000000000000000000000000000000000000000' + n.toString(16)).slice(-40);

describe('provider hardening (sec-providers-2..5)', () => {
    it('videoFiles: 20 000 + 20 000 entries finish fast, subtitles still pair by stem; caps report truncation', () => {
        const fs = [];
        let id = 1;
        for (let i = 0; i < 4000; i++) {
            fs.push({ id: id++, path: 'FIXTURE.Pack/Show.E' + i + '.mkv', length: 1 });
            fs.push({ id: id++, path: 'FIXTURE.Pack/subs/Show.E' + i + '.eng.srt', length: 1 });
        }
        for (let i = 0; i < 12000; i++) fs.push({ id: id++, path: 'FIXTURE.Pack/extra/Note' + i + '.srt', length: 1 });
        const t0 = Date.now();
        const out = videoFiles(fs);
        const ms = Date.now() - t0;
        assert.ok(ms < 3000, 'took ' + ms + ' ms');
        assert.strictEqual(out.length, 4000);
        const e12 = out.filter(v => v.path === 'FIXTURE.Pack/Show.E12.mkv')[0];
        // stem "Show.E12" is a prefix of Show.E12.eng.srt and Show.E120.eng.srt etc. (prefix rule, as before)
        assert.ok(e12.subtitles.some(s => s.path === 'FIXTURE.Pack/subs/Show.E12.eng.srt'));
        assert.ok(!out.truncated);
        const many = [];
        for (let i = 0; i < MAX_VIDEOS + 10; i++) many.push({ id: i + 1, path: 'v' + i + '.mkv', length: 1 });
        const cut = videoFiles(many);
        assert.strictEqual(cut.length, MAX_VIDEOS);
        assert.strictEqual(cut.truncated, true);
        // small torrents keep the old "contains" rule
        const small = videoFiles([{ id: 1, path: 'a/Movie.mkv', length: 1 }, { id: 2, path: 'a/rus.Movie.srt', length: 1 }]);
        assert.deepStrictEqual(small[0].subtitles.map(s => s.id), [2]);
    });

    it('videoFiles: thousands of videos and subtitles sharing one stem (or an empty one) stay bounded', () => {
        const fs = [];
        let id = 1;
        for (let i = 0; i < 5000; i++) fs.push({ id: id++, path: 'FIXTURE/d' + i + '/x.mkv', length: 1 });
        for (let i = 0; i < 15000; i++) fs.push({ id: id++, path: 'FIXTURE/s' + i + '/x.' + i + '.srt', length: 1 });
        const t0 = Date.now();
        const out = videoFiles(fs);
        const ms = Date.now() - t0;
        const total = out.reduce((n, v) => n + v.subtitles.length, 0);
        assert.ok(ms < 3000, 'took ' + ms + ' ms');
        assert.ok(total <= MAX_PAIRS, 'pairs ' + total);
        assert.ok(out.every(v => v.subtitles.length <= MAX_SUBS_PER_VIDEO));
        assert.strictEqual(out.truncated, true);
        // '.mkv' names have an empty stem: they pair with nothing (small and indexed path)
        const empty = [];
        for (let i = 0; i < 600; i++) empty.push({ id: i + 1, path: 'FIXTURE/e' + i + '/.mkv', length: 1 });
        for (let i = 0; i < 600; i++) empty.push({ id: 1000 + i, path: 'FIXTURE/t' + i + '.srt', length: 1 });
        assert.ok(videoFiles(empty).every(v => v.subtitles.length === 0));
        assert.ok(videoFiles(empty.slice(0, 2).concat(empty.slice(600, 602))).every(v => v.subtitles.length === 0));
    });

    it('cleanText/toCount/toIsoDate never throw on objects with a crafted toString/valueOf', () => {
        const evil = JSON.parse('{"toString":1,"valueOf":1}');
        assert.strictEqual(SR.cleanText(evil), '');
        assert.strictEqual(SR.cleanText(['a']), '');
        assert.doesNotThrow(() => SR.makeSourceResult({ providerId: 'p', title: 'FIXTURE ok', tracker: evil, size: evil, seeders: evil, publishDate: evil, now: 1 }));
    });

    it('one crafted Jackett/Prowlarr item is skipped and counted; the rest survive', () => {
        const evil = JSON.parse('{"toString":1}');
        const j = createJackettAdapter({ id: 'j', baseUrl: 'http://127.0.0.1:1/', apiKey: 'FIXTURE' }, { http: noHttp });
        const good = { Title: 'FIXTURE.Movie.2001.1080p', InfoHash: H(1), Seeders: 5, Size: 1000 };
        const r = j.parseResults({ Results: [good, { Title: 'x', InfoHash: H(2), Categories: evil, Category: [evil], Languages: [evil], TrackerId: evil, Size: evil }, Object.assign({}, good, { InfoHash: H(3) })] }, { isSerial: false });
        assert.strictEqual(r.results.length + r.meta.droppedInvalid, 3);
        assert.ok(r.results.length >= 2);
        const p = createProwlarrAdapter({ id: 'p', baseUrl: 'http://127.0.0.1:1', apiKey: 'FIXTURE' }, { http: noHttp });
        const pr = p.parseResults([{ protocol: 'torrent', title: 'FIXTURE.Movie.2001', infoHash: H(4), seeders: 1 },
            { protocol: 'torrent', title: evil, infoHash: H(5), indexer: evil, size: evil }], {});
        assert.strictEqual(pr.results.length, 1, 'the crafted item (no usable title) is dropped, the good one kept');
        assert.strictEqual(pr.results[0].uri.infohash, H(4));
    });

    it('Jackett/JacRed and Prowlarr map at most 1000 results and report truncation', () => {
        const items = [];
        for (let i = 0; i < 3000; i++) items.push({ Title: 'FIXTURE.Movie.' + i + '.1080p', InfoHash: H(i + 10), Seeders: i });
        const j = createJackettAdapter({ id: 'j', baseUrl: 'http://127.0.0.1:1/', apiKey: 'FIXTURE' }, { http: noHttp });
        const r = j.parseResults({ Results: items }, {});
        assert.strictEqual(r.results.length, 1000);
        assert.strictEqual(r.meta.received, 3000);
        assert.strictEqual(r.meta.truncated, true);
        const p = createProwlarrAdapter({ id: 'p', baseUrl: 'http://127.0.0.1:1', apiKey: 'FIXTURE' }, { http: noHttp });
        const pr = p.parseResults(items.map(x => ({ protocol: 'torrent', title: x.Title, infoHash: x.InfoHash })), {});
        assert.strictEqual(pr.results.length, 1000);
        assert.strictEqual(pr.meta.truncated, true);
    });

    it('TMDB size list without w-sizes or original falls back; never "wundefined"', () => {
        const b = createImageUrlBuilder({ configuration: { images: { poster_sizes: ['h632'] } } });
        const u = b.url('/a.jpg', 'poster');
        assert.ok(u.indexOf('undefined') < 0, u);
        assert.strictEqual(u, 'https://image.tmdb.org/t/p/original/a.jpg');
        assert.strictEqual(b.url('/a.jpg', 'poster', 300), 'https://image.tmdb.org/t/p/w342/a.jpg');
        const only = createImageUrlBuilder({ configuration: { images: { poster_sizes: ['w185', 'w500'] } } });
        assert.strictEqual(only.url('/a.jpg', 'poster'), 'https://image.tmdb.org/t/p/w500/a.jpg');
    });
});
