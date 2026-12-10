// SPDX-License-Identifier: MIT
'use strict';
// FIXTURE source results and torrent file lists for the FAKE Core, plus an illustrative verdict
// function in the shape of the Source Selection Engine (docs/CORE_API.md §6). The real engine is
// Core/provider work; this one only exercises every verdict level and the main reason codes.
// Release names are invented ("...-FAKE"); no tracker names, links or hashes of real torrents.

const crypto = require('crypto');
const { rng } = require('./fixture_catalog');
const { detectDubbing } = require('../../packages/providers/common/dubbing');

const VARIANTS = [
    { res: '1080p', src: 'WEB-DL', v: 'h264', a: ['aac'], ch: 2, hdr: null, gb: 2.1 },
    { res: '720p', src: 'WEBRip', v: 'h264', a: ['aac'], ch: 2, hdr: null, gb: 0.9 },
    { res: '1080p', src: 'BDRip', v: 'h264', a: ['ac3'], ch: 6, hdr: null, gb: 4.4 },
    { res: '2160p', src: 'WEB-DL', v: 'hevc', a: ['eac3'], ch: 6, hdr: 'HDR10', gb: 14.2 },
    { res: '1080p', src: 'WEB-DL', v: 'hevc', a: ['aac'], ch: 2, hdr: null, gb: 1.6 },
    { res: '1080p', src: 'BluRay', v: 'h264', a: ['dts', 'aac'], ch: 6, hdr: null, gb: 9.8 },
    { res: '480p', src: 'DVDRip', v: 'xvid', a: ['mp3'], ch: 2, hdr: null, gb: 0.7 },
    { res: '1080p', src: 'HDTV', v: 'h264', a: ['aac'], ch: 2, hdr: null, gb: 1.2 },
    { res: '2160p', src: 'Remux', v: 'hevc', a: ['truehd'], ch: 8, hdr: 'DV', gb: 58.0 },
    { res: '720p', src: 'HDTV', v: 'h264', a: ['aac'], ch: 2, hdr: null, gb: 0.6 },
    { res: null, src: null, v: null, a: [], ch: null, hdr: null, gb: null },
    { res: '1080p', src: 'WEB-DL', v: 'h264', a: ['aac'], ch: 6, hdr: null, gb: 3.0, keyed: true }
];
// what the FIXTURE titles say about their sound, per variant (read by the real detector)
const SOUND = ['Dub (Rus) + Original (Eng)', 'MVO (Rus)', 'Dub (Rus)', 'Dub (Rus)', '', 'Original (Eng) + Sub (Rus)', 'AVO (Rus)', 'DVO (Rus)', 'Original (Eng)', '', '', 'Dub (Ukr)'];

function sid(parts) { return 'fk' + crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 30); }

/**
 * Illustrative verdict (shape = types.VERDICT). Real rules: ADR-0003 (HEVC gated), ADR-0004 (AAC files to the
 * car's MediaPlayer) with ADR-0033 (other sound turned into AAC), PLAYER.md (≤ 1080p SW H.264 in the PoC).
 */
function verdict(s, prefs) {
    const reasons = [];
    let score = 0, level = 'ok';
    const worse = l => { const order = ['ok', 'unknown', 'warn', 'unsupported']; if (order.indexOf(l) > order.indexOf(level)) level = l; };
    const add = (code, severity, detail, d) => { reasons.push(detail ? { code: code, severity: severity, detail: detail } : { code: code, severity: severity }); score += d; };
    if (s.vcodec === 'h264') add('h264_ok', 'plus', null, 30);
    else if (s.vcodec === 'hevc') { if (prefs.allowHevc) { add('hevc_gated', 'minus', 'hevc', -20); worse('warn'); } else { add('hevc_gated', 'block', 'hevc', -200); worse('unsupported'); } }
    else if (s.vcodec) { add(s.vcodec === 'xvid' ? 'xvid' : 'codec_unknown', 'block', s.vcodec, -200); worse('unsupported'); }
    else { add('codec_unknown', 'minus', null, -10); worse('unknown'); }
    if (s.quality.resolution === '2160p') { add('res_over_1080', prefs.maxResolution === '2160p' ? 'minus' : 'block', '2160p', -50); worse(prefs.maxResolution === '2160p' ? 'warn' : 'unsupported'); }
    else if (s.quality.resolution) add('res_ok', 'info', s.quality.resolution, 5);
    if (s.quality.hdr) { add(s.quality.hdr === 'DV' ? 'dolby_vision' : 'hdr', 'minus', s.quality.hdr, -30); worse('warn'); }
    if (s.acodec.indexOf('aac') >= 0) add('aac_ok', 'plus', null, 20);
    else if (s.acodec.length) {
        // ADR-0033: the player (dev/fake_player.js too) turns these into AAC; anything else would be refused
        const c = s.acodec[0], code = { ac3: 'audio_ac3', eac3: 'audio_eac3', dts: 'audio_dts', truehd: 'audio_truehd' }[c];
        if (code || c === 'mp3' || c === 'flac') { if (code) add(code, 'info', 'transcode', -40); else score -= 40; }   // AAC stays first
        else { add('audio_unknown', 'block', c, -150); worse('unsupported'); }
    }
    else { add('audio_unknown', 'minus', null, -10); worse('unknown'); }
    if (s.seeders === 0) { add('no_seeders', 'minus', null, -80); worse('warn'); }
    else if (s.seeders !== null && s.seeders < 3) add('low_seeders', 'minus', null, -20);
    if (s.size === null) add('size_unknown', 'info', null, 0);
    else if (s.size > 30 * 1073741824) { add('size_huge', 'minus', null, -20); worse('warn'); }
    if (prefs.audioLang !== 'any' && s.dub) { const ok = prefs.audioLang === 'original' ? s.dub.original : s.dub.langs.indexOf(prefs.audioLang || 'ru') >= 0; add(ok ? 'lang_match' : s.dub.langs.length ? 'lang_other' : 'lang_unknown', ok ? 'plus' : 'info', null, ok ? 40 : 0); }
    if (s._keyed) add('keyed_link', 'info', null, 0);
    score += Math.min(50, Math.floor((s.seeders || 0) / 4));
    return { level: level, score: Math.max(-1000, Math.min(1000, score)), reasons: reasons.slice(0, 16) };
}

/**
 * @param {Object} media movie/show fixture, @param {{season?, episode?}} want, @param {Object[]} parsers enabled parser entries
 * @returns {Object<string, Object[]>} providerId -> internal source records (view + files)
 */
function sourcesFor(media, want, parsers, prefs) {
    const out = {};
    const r = rng(media.tmdbId * 31 + (want.season || 0) * 7 + (want.episode || 0));
    parsers.forEach((p, pi) => {
        const list = [];
        VARIANTS.forEach((v, vi) => {
            if ((vi + pi) % 2 === 1 && vi !== 11) return;                   // each provider gets about half
            const isTv = media.tmdbType === 'tv';
            const pack = isTv && vi % 3 === 0;
            const season = isTv ? (want.season || 1) : null;
            const tag = isTv ? (pack ? 'S' + pad(season) : 'S' + pad(season) + 'E' + pad(want.episode || 1)) : String(media.year);
            const name = [media.originalTitle.replace(/[^A-Za-z0-9 ]/g, '').replace(/ /g, '.'), tag, v.res, v.src, v.v && v.v.toUpperCase(), v.a[0] && v.a[0].toUpperCase()].filter(Boolean).join('.') + '-FAKE';
            const seeders = vi === 6 || vi === 7 ? 0 : 3 + Math.floor(r() * 400);   // 7: playable but dead (warn)
            const size = v.gb === null ? null : Math.round(v.gb * (pack ? 8 : 1) * 1073741824);
            const view = {
                sourceId: sid([p.entryId, media.tmdbType, media.tmdbId, want.season || 0, want.episode || 0, vi]),
                providerId: p.entryId, title: name + (SOUND[vi] ? ' | ' + SOUND[vi] : ''), tracker: 'fixture-tracker-' + (1 + (vi + pi) % 3),
                size: size, sizeText: size === null ? undefined : (size / 1073741824).toFixed(1) + ' GB',
                seeders: seeders, leechers: Math.floor(r() * 50), publishDate: (2015 + vi % 10) + '-0' + (1 + vi % 9) + '-12',
                quality: { resolution: v.res, source: v.src, hdr: v.hdr, is3d: false },
                vcodec: v.v, acodec: v.a.slice(), audioChannels: v.ch, languages: [],
                voices: [], season: isTv ? [season] : [],
                episode: isTv && !pack ? String(want.episode || 1) : undefined, rank: 0
            };
            view.dub = detectDubbing({ title: view.title });
            view._keyed = !!v.keyed;
            view.verdict = verdict(view, prefs);
            delete view._keyed;
            list.push({ view: view, keyed: !!v.keyed, files: filesFor(media, name, v, pack, season, vi), media: media });
        });
        out[p.entryId] = list;
    });
    return out;
}

function pad(n) { return (n < 10 ? '0' : '') + n; }

function filesFor(media, name, v, pack, season, vi) {
    const ext = v.v === 'xvid' ? '.avi' : '.mkv', size = v.gb === null ? 1073741824 : Math.round(v.gb * 1073741824);
    if (pack) {
        const count = Math.min(30, media.seasons[Math.max(0, Math.min(media.seasons.length, season) - 1)].episodes.length);
        const files = [];
        for (let e = 1; e <= count; e++) files.push({ fileIndex: e, name: name + '/' + name.replace('.S' + pad(season), '.S' + pad(season) + 'E' + pad(e)) + ext, size: Math.round(size / count), isVideo: true, season: season, episode: e });
        files.push({ fileIndex: count + 1, name: name + '/info.nfo', size: 2048, isVideo: false });
        return files;
    }
    if (vi === 2) {   // a two-part movie: the UI must choose
        return [{ fileIndex: 1, name: name + '/CD1' + ext, size: Math.round(size / 2), isVideo: true },
            { fileIndex: 2, name: name + '/CD2' + ext, size: Math.round(size / 2), isVideo: true }];
    }
    return [{ fileIndex: 1, name: name + ext, size: size, isVideo: true },
        { fileIndex: 2, name: 'Sample/sample' + ext, size: 30000000, isVideo: true },
        { fileIndex: 3, name: name + '.nfo', size: 1500, isVideo: false }];
}

module.exports = { sourcesFor: sourcesFor, verdict: verdict };
