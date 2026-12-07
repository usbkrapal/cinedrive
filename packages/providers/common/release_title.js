// SPDX-License-Identifier: MIT
'use strict';
// Release-title heuristics (API_COMPATIBILITY §5.3). Clean-room: written from the behaviour described
// in that section only; no Lampa (GPL-2.0, class D) code, regexes or tables were copied.
// Everything here is a guess from text; callers mark it confidence "title".

const W = 'A-Za-z0-9\\u0400-\\u04FF';          // "word" characters incl. Cyrillic
const PRE = '(?:^|[^' + W + '])';               // left boundary (no lookbehind on Node 8)
const POST = '(?![' + W + '])';                 // right boundary
const A = '(?:^|[^A-Za-z0-9])';                  // ASCII-only left boundary (S01E01 after Cyrillic is fine)

function re(body, flags) { return new RegExp(body, flags || 'i'); }

// Highest first; the first that occurs anywhere wins. `р` is Cyrillic er, seen in Russian titles.
const RESOLUTIONS = [
    ['2160p', re(PRE + '(?:2160[pр]|4K|UHD|ultra\\s?hd)' + POST)],
    ['1080p', re(PRE + '(?:1080[pрi]|full\\s?hd)' + POST)],
    ['720p', re(PRE + '720[pр]' + POST)],
    ['480p', re(PRE + '480[pр]' + POST)],
    ['360p', re(PRE + '360[pр]' + POST)]
];

// Order from §5.3: first match wins. Labels are normalized.
const SOURCES = [
    ['WEB-DLRip', re(PRE + 'WEB-?DL-?Rip(?![a-zA-Z])')],
    ['WEB-DL', re(PRE + 'WEB-?DL(?![a-zA-Z])')],
    ['WEBRip', re(PRE + 'WEB-?Rip(?![a-zA-Z])')],
    ['WEB', re(PRE + 'WEB(?![a-zA-Z])')],
    ['BluRay', re(PRE + 'Blu-?Ray(?![a-zA-Z])')],
    ['BDRip', re(PRE + 'BD-?Rip(?![a-zA-Z])')],
    ['HDRip', re(PRE + 'HD-?Rip(?![a-zA-Z])')],
    ['HDTV', re(PRE + 'HDTV(?:Rip)?(?![a-zA-Z])')],
    ['DVDRip', re(PRE + 'DVD-?Rip(?![a-zA-Z])')],
    ['DVD', re(PRE + 'DVD(?:5|9)?(?![a-zA-Z])')],
    ['CAM', new RegExp(PRE + '(?:CAM|CAMRip)(?![a-zA-Z])')],     // upper case only: "cam" is a common word
    ['TS', new RegExp(PRE + '(?:TS|TeleSync)(?![a-zA-Z])')]
];

const DV = re(PRE + '(?:Dolby\\s?Vision|DoVi|DV)' + POST);
const HDR = re(PRE + 'HDR(?:10\\+?|10Plus)?' + POST);
const THREE_D = re(PRE + '(?:3D|H-?SBS|Half-?SBS|H-?OU|Half-?OU|Anaglyph)' + POST);

const VCODECS = [
    ['hevc', re(PRE + '(?:x\\.?265|h\\.?265|hevc)' + POST)],
    ['h264', re(PRE + '(?:x\\.?264|h\\.?264|avc)' + POST)],
    ['av1', re(PRE + 'av1' + POST)],
    ['vc1', re(PRE + 'vc-?1' + POST)],
    ['mpeg2', re(PRE + 'mpeg-?2' + POST)],
    ['mpeg4', re(PRE + '(?:xvid|divx)' + POST)]
];

// Order matters: E-AC-3 before AC-3, TrueHD before others. Atmos is NOT a codec: it is an object
// layer carried by TrueHD or by E-AC-3 (JOC), so it is reported as the `atmos` flag only
// (ADR-0016; deviation from the API_COMPATIBILITY §5.3 wording "truehd|atmos → truehd").
const ACODECS = [
    ['truehd', re(PRE + 'true-?hd' + POST)],
    ['dts', re(PRE + 'dts(?:-?hd(?:[ .-]?ma)?|-?x|-?es)?' + POST)],
    ['eac3', re(PRE + '(?:e-?ac-?3|ddp(?:\\d\\.\\d)?|dd\\+)')],
    ['ac3', re(PRE + '(?:ac-?3|dd\\s?5\\.1|dd2\\.0|dolby\\s?digital)' + POST)],
    ['aac', re(PRE + 'aac(?:\\d\\.\\d)?' + POST)],
    ['flac', re(PRE + 'flac' + POST)],
    ['mp3', re(PRE + 'mp3' + POST)]
];

const ATMOS = re(PRE + 'atmos' + POST);

// A channel layout counts only next to an audio word: right after a codec name (optionally with
// Atmos/MA/HD/X/ES between) or followed by "ch"/"channels"/"кан". "Part 2.0" or "v1.0" do not count.
const AUDIO_WORD = '(?:true-?hd|atmos|dts(?:-?hd)?|ma|e-?ac-?3|ddp|dd\\+?|ac-?3|aac(?:-?lc)?|flac|mp3|opus|l?pcm|dolby\\s?digital(?:\\s?plus)?|audio)';
const CHANNELS_AFTER_CODEC = new RegExp('(?:^|[^A-Za-z0-9])' + AUDIO_WORD + '(?:[\\s._-]*(?:atmos|ma|hd|x|es))*[\\s._-]*([12579])\\.([01])(?![0-9])', 'gi');
const CHANNELS_WITH_UNIT = /(?:^|[^0-9.])([12579])\.([01])\s?(?:ch(?![a-z])|channels?|кан)/gi;

function firstLabel(list, text) {
    for (let i = 0; i < list.length; i++) if (list[i][1].test(text)) return list[i][0];
    return null;
}

function allLabels(list, text) {
    // e.g. "DD+5.1" must not also count as AC-3; "E-AC-3" contains "AC-3".
    const out = [];
    let rest = text;
    for (let i = 0; i < list.length; i++) {
        if (list[i][1].test(rest)) {
            out.push(list[i][0]);
            rest = rest.replace(new RegExp(list[i][1].source, 'gi'), ' ');
        }
    }
    return out;
}

function maxChannels(text) {
    let best = null, m;
    [CHANNELS_AFTER_CODEC, CHANNELS_WITH_UNIT].forEach(rx => {
        rx.lastIndex = 0;
        while ((m = rx.exec(text))) {
            const n = Number(m[1]) + Number(m[2]);
            if (best === null || n > best) best = n;
        }
    });
    return best;
}

function isYear(n) { return n >= 1900; }

function range(a, b) {
    const out = [];
    for (let i = a; i <= b; i++) out.push(i);
    return out;
}

// Season ranges first, then single forms (§5.3).
const SEASON_RANGES = [
    re(A + 'S(\\d{1,2})\\s?-\\s?S?(\\d{1,2})(?![0-9E])'),
    re('сезон[ыаи]?:?\\s*(\\d{1,2})\\s*-\\s*(\\d{1,2})(?![0-9])(?!\\s*(?:сери|эпизод))'),
    re('(?:^|\\D)(\\d{1,2})\\s*-\\s*(\\d{1,2})\\s*сезон'),
    re('seasons?:?\\s*(\\d{1,2})\\s*-\\s*(\\d{1,2})(?![0-9])')
];
const SEASON_SINGLE = [
    re(A + 'S(\\d{1,2})\\s?E\\d{1,3}'),
    re(A + '(\\d{1,2})x\\d{2,3}(?![0-9])'),
    re('(?:^|\\D)(\\d{1,2})(?:-?(?:й|ой|ий))?\\s*сезон'),
    re('сезон:?\\s*(\\d{1,2})(?![0-9])'),
    re('season:?\\s*(\\d{1,2})(?![0-9])'),
    re(A + '(\\d{1,2})(?:st|nd|rd|th)\\s+season'),
    re(A + 'tv-?(\\d{1,2})(?![0-9])'),
    re(A + 'S(\\d{1,2})(?![0-9A-Za-z])')
];

const EPISODE_RANGES = [
    re(A + 'S\\d{1,2}\\s?E(\\d{1,3})\\s?-\\s?(?:S\\d{1,2})?E?(\\d{1,3})(?![0-9])'),
    re(A + '\\d{1,2}x(\\d{2,3})\\s?-\\s?(?:\\d{1,2}x)?(\\d{2,3})(?![0-9])'),
    re('\\[(\\d{1,4})\\s*-\\s*(\\d{1,4})\\s*из\\s*\\d{1,4}\\]'),
    re('(?:^|\\D)(\\d{1,4})\\s*-\\s*(\\d{1,4})\\s*сери'),
    re('сери[ияй]:?\\s*(\\d{1,4})\\s*-\\s*(\\d{1,4})(?![0-9])'),
    re(A + 'E(\\d{1,3})\\s?-\\s?E?(\\d{1,3})(?![0-9])'),
    re('episodes?:?\\s*(\\d{1,3})\\s*-\\s*(\\d{1,3})(?![0-9])')
];
const EPISODE_SINGLE = [
    re(A + 'S\\d{1,2}\\s?E(\\d{1,3})(?![0-9])'),
    re(A + '\\d{1,2}x(\\d{2,3})(?![0-9])'),
    re(A + 'E(\\d{2,3})(?![0-9A-Za-z])'),
    re('(?:^|\\D)(\\d{1,4})\\s*из\\s*\\d{1,4}'),
    re('(?:^|\\D)(\\d{1,4})(?:-?я)?\\s*сери[яи]'),
    re('episode:?\\s*(\\d{1,3})(?![0-9])')
];

/** @returns {number[]|null} */
function parseSeasons(text) {
    for (let i = 0; i < SEASON_RANGES.length; i++) {
        const m = SEASON_RANGES[i].exec(text);
        if (!m) continue;
        const a = Number(m[1]), b = Number(m[2]);
        if (isYear(a) || isYear(b) || a > b || b - a > 60) continue;
        return range(a, b);
    }
    for (let i = 0; i < SEASON_SINGLE.length; i++) {
        const m = SEASON_SINGLE[i].exec(text);
        if (m) return [Number(m[1])];
    }
    return null;
}

/** @returns {string|null} "5" or "1-7" */
function parseEpisode(text) {
    for (let i = 0; i < EPISODE_RANGES.length; i++) {
        const m = EPISODE_RANGES[i].exec(text);
        if (!m) continue;
        const a = Number(m[1]), b = Number(m[2]);
        if (isYear(a) || isYear(b) || a > b) continue;
        return a === b ? String(a) : a + '-' + b;
    }
    for (let i = 0; i < EPISODE_SINGLE.length; i++) {
        const m = EPISODE_SINGLE[i].exec(text);
        if (m && !isYear(Number(m[1]))) return String(Number(m[1]));
    }
    return null;
}

/** "[Group] Name - 01 [720p]", "- 01-12": how fan groups number episodes. Only for a series request. @returns {string|null} */
function parseGroupEpisode(text) {
    const m = /^\s*\[[^\]]{1,60}\].*?\s[-\u2013]\s?(\d{1,4})(?:v\d)?(?:\s?-\s?(\d{1,4}))?(?:\s+END)?\s*(?=[[(]|$|\.[a-z0-9]{2,4}$)/i.exec(text);
    if (!m || isYear(Number(m[1])) || (m[2] && Number(m[2]) < Number(m[1]))) return null;
    return m[2] && Number(m[2]) !== Number(m[1]) ? Number(m[1]) + '-' + Number(m[2]) : String(Number(m[1]));
}

/** @returns {number|null} the first plausible year 1900..2099 in brackets or between separators */
function parseYear(text) {
    const m = /(?:^|[^0-9])((?:19|20)\d{2})(?![0-9])/.exec(text);
    return m ? Number(m[1]) : null;
}

/**
 * @typedef {{resolution: string|null, source: string|null, hdr: string|null, is3d: boolean,
 *            vcodec: string|null, acodec: string[], atmos: boolean, audioChannels: number|null,
 *            season: number[]|null, episode: string|null, year: number|null}} TitleGuess
 */

/**
 * @param {string} title raw release title
 * @returns {TitleGuess}
 */
function parseReleaseTitle(title) {
    const t = typeof title === 'string' ? title : '';
    let hdr = null;
    if (DV.test(t)) hdr = 'DV';
    else if (HDR.test(t)) hdr = 'HDR';
    return {
        resolution: firstLabel(RESOLUTIONS, t),
        source: firstLabel(SOURCES, t),
        hdr: hdr,
        is3d: THREE_D.test(t),
        vcodec: firstLabel(VCODECS, t),
        acodec: allLabels(ACODECS, t),
        atmos: ATMOS.test(t),
        audioChannels: maxChannels(t),
        season: parseSeasons(t),
        episode: parseEpisode(t),
        year: parseYear(t)
    };
}

module.exports = { parseReleaseTitle: parseReleaseTitle, parseSeasons: parseSeasons, parseEpisode: parseEpisode, parseGroupEpisode: parseGroupEpisode, parseYear: parseYear };
