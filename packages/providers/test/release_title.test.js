// SPDX-License-Identifier: MIT
'use strict';
// Title heuristics (API_COMPATIBILITY §5.3) against synthetic fixtures: ≥ 200 hand-written cases
// (fixtures/providers/titles/titles.json: Latin and Cyrillic forms, season/episode ranges, years,
// audio/channel traps; TASKS R-1) plus a generated grid of synthetic titles as a regression net.
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { describe, it } = require('../../../test/run');
const { parseReleaseTitle } = require('../common/release_title');
const { videoFiles, parseFileEpisode, naturalCompare } = require('../torrserver/torrserver_files');

const FIX = path.resolve(__dirname, '..', '..', '..', 'fixtures', 'providers');
const load = rel => JSON.parse(fs.readFileSync(path.join(FIX, rel), 'utf8'));

describe('release titles: fixture cases', () => {
    const cases = load('titles/titles.json').cases;
    it('has at least 200 hand-written cases (TASKS R-1)', () => assert.ok(cases.length >= 200, 'only ' + cases.length));
    cases.forEach((c, i) => {
        it('#' + i + ' ' + (c.title || '<empty>'), () => {
            const got = parseReleaseTitle(c.title);
            Object.keys(c.expect).forEach(k => assert.deepStrictEqual(got[k], c.expect[k], k + ' of "' + c.title + '"'));
        });
    });
});

describe('release titles: generated grid (FIXTURE titles)', () => {
    const RES = [['2160p', '2160p'], ['4K', '2160p'], ['1080p', '1080p'], ['1080р', '1080p'], ['720p', '720p'], ['480p', '480p']];
    const SRC = [['WEB-DL', 'WEB-DL'], ['WEBRip', 'WEBRip'], ['BluRay', 'BluRay'], ['BDRip', 'BDRip'], ['HDTV', 'HDTV'], ['DVDRip', 'DVDRip']];
    const VC = [['x264', 'h264'], ['H.265', 'hevc'], ['AV1', 'av1'], ['XviD', 'mpeg4']];
    const FORM = [
        (n) => ['Fixture.Show.S0' + n + 'E0' + n, [n], String(n)],
        (n) => ['Fixture Show ' + n + 'x1' + n, [n], String(10 + n)],
        (n) => ['Fixture Movie (19' + (20 + n) + ')', null, null]
    ];
    let count = 0;
    it('has at least 200 generated titles, all parsed as expected', () => {
        const failures = [];
        RES.forEach(r => SRC.forEach(s => VC.forEach((v, vi) => FORM.forEach((f, fi) => {
            const n = 1 + ((vi + fi) % 8);
            const parts = f(n);
            const title = parts[0] + ' ' + r[0] + ' ' + s[0] + ' ' + v[0] + '-FIXTURE';
            const g = parseReleaseTitle(title);
            count++;
            const exp = { resolution: r[1], source: s[1], vcodec: v[1], season: parts[1], episode: parts[2] };
            Object.keys(exp).forEach(k => {
                if (JSON.stringify(g[k]) !== JSON.stringify(exp[k])) failures.push(title + ': ' + k + ' = ' + JSON.stringify(g[k]) + ', want ' + JSON.stringify(exp[k]));
            });
        }))));
        assert.ok(count >= 200, 'only ' + count + ' generated titles');
        assert.deepStrictEqual(failures, []);
    });
});

describe('torrserver file_stats: video filter, natural sort, subtitles, per-file episodes', () => {
    const cases = load('files/file_stats_cases.json').cases;
    cases.forEach((c, i) => {
        it('case ' + i, () => {
            const got = videoFiles(c.files, { isSerial: c.isSerial });
            assert.deepStrictEqual(got.map(v => ({ id: v.id, season: v.season, episode: v.episode, subs: v.subtitles.map(s => s.id) })), c.expect);
        });
    });
    it('keeps ids 1-based and drops invalid entries', () => {
        const got = videoFiles([{ id: 0, path: 'a.mkv', length: 1 }, { id: 2, path: 'b.mkv', length: 1 }, null, { id: 3 }]);
        assert.deepStrictEqual(got.map(v => v.id), [2]);
    });
    it('strips the common prefix for display', () => {
        const got = videoFiles([{ id: 1, path: 'Fixture.Show.E01.mkv', length: 1 }, { id: 2, path: 'Fixture.Show.E02.mkv', length: 1 }]);
        assert.deepStrictEqual(got.map(v => v.name), ['E01.mkv', 'E02.mkv']);
    });
    it('natural order puts 2 before 10', () => {
        assert.ok(naturalCompare('ep2.mkv', 'ep10.mkv') < 0);
        assert.ok(naturalCompare('ep9999.mkv', 'ep10000.mkv') < 0, '5+ digit numbers compare as numbers');
        assert.ok(naturalCompare('ep100000.mkv', 'ep99999.mkv') > 0);
        assert.strictEqual(naturalCompare('Ep 3.mkv', 'ep 3.mkv'), 0);
    });
    it('movies default to season 0, serials to season 1', () => {
        assert.deepStrictEqual(parseFileEpisode('Fixture.mkv', { isSerial: false }), { season: 0, episode: 0 });
        assert.deepStrictEqual(parseFileEpisode('Fixture/05.mkv', { isSerial: true }), { season: 1, episode: 5 });
    });
});
