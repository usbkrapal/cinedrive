// SPDX-License-Identifier: MIT
'use strict';
// TorrServer `file_stats` helpers (API_COMPATIBILITY §1.3, §1.5, §5.3). Clean-room from the behaviour
// described there: keep video files, natural sort, strip the common prefix for display, pair subtitles,
// and parse season/episode per file with a folder-name season fallback. File ids stay 1-based.
const { parseSeasons, parseEpisode } = require('../common/release_title');

const VIDEO_EXT = ['asf', 'wmv', 'divx', 'avi', 'mp4', 'm4v', 'mov', '3gp', '3g2', 'mkv', 'trp', 'tp', 'mts', 'mpg', 'mpeg',
    'dat', 'vob', 'rm', 'rmvb', 'm2ts', 'ts'];
const SUB_EXT = ['srt', 'ass', 'ssa', 'vtt', 'sub'];

function extOf(p) {
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(p || '');
    return m ? m[1].toLowerCase() : '';
}
function baseName(p) { return String(p || '').split('/').pop(); }
function stem(p) { return baseName(p).replace(/\.[A-Za-z0-9]{1,5}$/, ''); }

/**
 * Natural order: digit runs compare as numbers (any length, leading zeros ignored; fewer leading zeros
 * first on a tie), other text case-folded.
 */
function naturalTokens(a) { return String(a).toLowerCase().match(/\d+|\D+/g) || []; }
function naturalCompare(a, b) { return compareTokens(naturalTokens(a), naturalTokens(b)); }
function compareTokens(ta, tb) {
    for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
        const x = ta[i], y = tb[i];
        if (x === y) continue;
        const dx = /^\d/.test(x), dy = /^\d/.test(y);
        if (dx && dy) {
            const nx = x.replace(/^0+(?=\d)/, ''), ny = y.replace(/^0+(?=\d)/, '');
            if (nx.length !== ny.length) return nx.length < ny.length ? -1 : 1;
            if (nx !== ny) return nx < ny ? -1 : 1;
            if (x.length !== y.length) return x.length < y.length ? -1 : 1;
            continue;
        }
        return x < y ? -1 : 1;
    }
    return ta.length === tb.length ? 0 : ta.length < tb.length ? -1 : 1;
}

/** Longest common leading text of the base names, cut back to a separator. */
function commonPrefix(names) {
    if (names.length < 2) return '';
    let p = names[0];
    names.forEach(n => { while (p && n.indexOf(p) !== 0) p = p.slice(0, -1); });
    const cut = Math.max(p.lastIndexOf('.'), p.lastIndexOf(' '), p.lastIndexOf('_'), p.lastIndexOf('-'));
    return cut > 0 ? p.slice(0, cut + 1) : '';
}

/**
 * Season/episode for one file path. Season from the file name, else from the folders, else
 * `defaultSeason` (1 for serials, 0 for movies). Episode from the name, else the leading number of the
 * cleaned name, else 0.
 * @param {string} filePath @param {{isSerial?: boolean}} [opts] @returns {{season: number, episode: number}}
 */
function parseFileEpisode(filePath, opts) {
    const parts = String(filePath || '').split('/');
    const name = stem(parts.pop());
    const defaultSeason = opts && opts.isSerial === false ? 0 : 1;
    let seasons = parseSeasons(name);
    for (let i = parts.length - 1; !seasons && i >= 0; i--) seasons = parseSeasons(parts[i]);
    const epText = parseEpisode(name);
    let episode = epText ? Number(epText.split('-')[0]) : NaN;
    if (!isFinite(episode)) {
        const m = /^\D*?(\d{1,4})(?!\d)/.exec(name.replace(/(?:19|20)\d{2}/g, ' ').replace(/(?:2160|1080|720|480)[pi]/gi, ' '));
        episode = m ? Number(m[1]) : 0;
    }
    return { season: seasons ? seasons[0] : defaultSeason, episode: episode };
}

// file_stats come from torrent metadata anyone can publish: bound the work (sec-providers-2)
const MAX_ENTRIES = 20000, MAX_VIDEOS = 5000;
// below this many (video x subtitle) pairs the old "name contains the video stem" rule runs as is
const MAX_CONTAINS_PAIRS = 200000;
// output bounds for both pairing paths: many videos can share one stem ('d1/x.mkv' … 'd5000/x.mkv'),
// and every subtitle with that prefix would otherwise be paired with each of them (OOM in Core)
const MAX_SUBS_PER_VIDEO = 32, MAX_PAIRS = 200000, MAX_PAIR_STEPS = 2000000;

/**
 * Video files, natural-sorted, with display names and paired subtitles. A subtitle belongs to a
 * video when its base name starts with the video's stem (indexed: O(n log n)); in small torrents
 * (≤ 200 000 video x subtitle pairs) also when the base name contains the stem anywhere. At most
 * 20 000 entries and 5 000 videos are looked at; at most 32 subtitles per video and 200 000 pairs in
 * all are kept (an empty stem pairs nothing); the result has `truncated: true` when entries, videos
 * or the total pair/work budget were cut.
 * @param {Array<{id: number, path: string, length: number}>} fileStats
 * @param {{isSerial?: boolean}} [opts]
 * @returns {Array<{id: number, path: string, length: number, name: string, season: number, episode: number, subtitles: Array<{id: number, path: string}>}>}
 */
function videoFiles(fileStats, opts) {
    const input = Array.isArray(fileStats) ? fileStats : [];
    let truncated = input.length > MAX_ENTRIES;
    const all = input.slice(0, MAX_ENTRIES).filter(f => f && Number.isInteger(f.id) && f.id >= 1 && typeof f.path === 'string' && f.path.length <= 4096);
    let videos = all.filter(f => VIDEO_EXT.indexOf(extOf(f.path)) >= 0);
    if (videos.length > MAX_VIDEOS) { videos = videos.slice(0, MAX_VIDEOS); truncated = true; }
    const keyed = videos.map(v => ({ v: v, k: naturalTokens(v.path) }));
    videos = keyed.sort((a, b) => compareTokens(a.k, b.k) || a.v.id - b.v.id).map(x => x.v);
    const subs = all.filter(f => SUB_EXT.indexOf(extOf(f.path)) >= 0).map(f => ({ id: f.id, path: f.path, base: baseName(f.path) }));
    const prefix = commonPrefix(videos.map(v => baseName(v.path)));
    const stems = videos.map(v => stem(v.path));
    const paired = videos.map(() => []);
    let pairs = 0, steps = 0, cut = false;
    const pair = (i, sb) => {
        if (pairs >= MAX_PAIRS) { cut = true; return; }
        if (paired[i].length >= MAX_SUBS_PER_VIDEO) return;           // per-video cap: not a truncated list
        paired[i].push(sb); pairs++;
    };
    if (videos.length * subs.length <= MAX_CONTAINS_PAIRS) {
        stems.forEach((vs, i) => { if (vs) subs.forEach(sb => { if (sb.base.indexOf(vs) >= 0) pair(i, sb); }); });
    } else {
        const byStem = new Map();
        stems.forEach((vs, i) => { if (!vs) return; if (!byStem.has(vs)) byStem.set(vs, []); byStem.get(vs).push(i); });
        let maxLen = 0;
        stems.forEach(vs => { if (vs.length > maxLen) maxLen = vs.length; });
        for (let s = 0; s < subs.length && pairs < MAX_PAIRS && steps < MAX_PAIR_STEPS; s++) {
            const sb = subs[s];
            const lim = Math.min(sb.base.length, maxLen);
            for (let n = 1; n <= lim && steps < MAX_PAIR_STEPS; n++) {
                const hit = byStem.get(sb.base.slice(0, n));
                if (!hit) continue;
                for (let j = 0; j < hit.length && steps < MAX_PAIR_STEPS; j++) { steps++; pair(hit[j], sb); }
            }
        }
        if (pairs >= MAX_PAIRS || steps >= MAX_PAIR_STEPS) cut = true;
        paired.forEach(list => list.sort((a, b) => a.id - b.id));
    }
    if (cut) truncated = true;
    const out = videos.map((v, i) => {
        const shown = baseName(v.path).slice(prefix.length) || baseName(v.path);
        const ep = parseFileEpisode(v.path, opts);
        return {
            id: v.id, path: v.path, length: typeof v.length === 'number' ? v.length : 0, name: shown,
            season: ep.season, episode: ep.episode,
            subtitles: paired[i].map(sb => ({ id: sb.id, path: sb.path }))
        };
    });
    if (truncated) out.truncated = true;
    return out;
}

module.exports = { videoFiles: videoFiles, parseFileEpisode: parseFileEpisode, naturalCompare: naturalCompare, commonPrefix: commonPrefix,
    VIDEO_EXT: VIDEO_EXT, SUB_EXT: SUB_EXT, MAX_ENTRIES: MAX_ENTRIES, MAX_VIDEOS: MAX_VIDEOS, MAX_SUBS_PER_VIDEO: MAX_SUBS_PER_VIDEO, MAX_PAIRS: MAX_PAIRS };
