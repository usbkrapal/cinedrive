// SPDX-License-Identifier: MIT
'use strict';
// Source Selection Engine (docs/CORE_API.md §6; docs/SELECTION.md). Pure functions: a normalized
// SourceResult (packages/providers/common/source_result.js) in, an explainable verdict out.
//
//   const E = require('../selection/selection_engine');
//   const v = E.evaluate(result, ctx)   -> {level, score, reasons:[{code, severity, detail?}]}
//   E.rankOf(v, result, mode)           -> int 0..100000 (lower = better; stable across batches)
//   E.pickAuto(list, mode)              -> best playable entry or null ('manual' never picks)
//
// ctx = {mode, prefs:{maxResolution:'720p'|'1080p'|'2160p', allowHevc, audioLang, uiLanguage},
//        caps:{hevc:bool, audioTranscode?:bool}, want:{tmdbType, season?, episode?}, historyBonus?:(result)->int}
// Rules (all predictions from release titles; UNVERIFIED ON CAR):
//   - preferred: 720p, H.264, AAC (ADR-0003 SW decode budget; AAC is copied, ADR-0004);
//   - other sound (AC-3, E-AC-3, DTS, TrueHD, FLAC, MP3) plays: the player turns it into AAC (ADR-0033, player-ctl
//     hello cap "audio_transcode"; caps.audioTranscode false = an older player: such sound is a minus, as in 0.1.5);
//   - never auto 4K/HDR: 2160p is `unsupported` unless the user set maxResolution 2160p AND the mode
//     is max_quality, and even then it is only a `warn`; HDR, Dolby Vision and 3D are `unsupported`;
//   - HEVC only when the user allowed it AND the player says it can (player-ctl hello cap "hevc");
//   - AV1, VP9, MPEG-2, Xvid/DivX, VC-1, H.264 10-bit: `unsupported` (the player has no decoder);
//   - the wanted dubbing first (`player.audioLang`; stated by the title or the provider, never guessed): rankOf;
//   - a movie request demotes series releases (SxxEyy, season packs) below every movie match;
//   - modes: auto (balanced, 720p first), compat (max compatibility: H.264+AAC only, unknowns
//     penalized), data_saver (small files, 480p/720p), max_quality (1080p first, bigger files ok),
//     manual (verdicts shown, order by seeders, nothing is ever picked automatically).
// Levels: any `block` reason -> unsupported; else codec or audio unknown -> unknown when nothing
// negative is known; any `minus` -> warn; else ok.

const MODES = ['auto', 'compat', 'data_saver', 'max_quality', 'manual'];
const GiB = 1024 * 1024 * 1024;

// Points per mode for the resolution (720p preferred in auto, 1080p in max_quality).
const RES_POINTS = {
    auto: { '1080p': 90, '720p': 120, '480p': 40, '360p': 0 },
    compat: { '1080p': 40, '720p': 100, '480p': 80, '360p': 20 },
    data_saver: { '1080p': -60, '720p': 100, '480p': 120, '360p': 60 },
    max_quality: { '1080p': 150, '720p': 60, '480p': 0, '360p': -40 },
    manual: { '1080p': 90, '720p': 120, '480p': 40, '360p': 0 }
};
const AUDIO_MINUS = { ac3: ['audio_ac3', -120], eac3: ['audio_eac3', -150], dts: ['audio_dts', -200], truehd: ['audio_truehd', -250] };
// ADR-0033: the player turns this sound into AAC. A small cost each (CPU of the audio thread; DTS and TrueHD releases
// are bigger files), so that AAC stays first among equal releases; the dubbing and the picture count far more.
const AUDIO_TRANSCODED = { ac3: ['audio_ac3', -10], eac3: ['audio_eac3', -10], dts: ['audio_dts', -20], truehd: ['audio_truehd', -40], flac: [null, -10], mp3: [null, -10], mp2: [null, -10], opus: [null, -10], vorbis: [null, -10] };
const SEVERITY_ORDER = { block: 0, minus: 1, plus: 2, info: 3 };
const TEN_BIT = /(?:^|[^A-Za-z0-9])(?:10[\s._-]?bit|hi10p?)(?![A-Za-z0-9])/i;
const REMUX = /(?:^|[^A-Za-z0-9])remux(?![A-Za-z0-9])/i;
// Season-pack evidence beyond a bare "Season N" / "Сезон N" (which is also how movie titles read:
// "Open Season 2", "Сезон охоты 2"): an S-tag, NxNN, TV-N, a "complete"/"seasons"/episode word.
const SERIES_EVIDENCE = /(?:(?:^|[^A-Za-z0-9])(?:S\d{1,2}(?![0-9A-Za-z])|\d{1,2}x\d{2,3}(?![0-9])|tv-?\d{1,2}(?![0-9])|complete(?![A-Za-z])|seasons(?![A-Za-z])|episodes?(?![A-Za-z]))|сезоны|сери[яийю]|эпизод|полный\s+сезон|весь\s+сезон|\d\s*из\s*\d)/i;
// Sound an older player cannot take (AAC only, ADR-0004 rev 2), as the title states it: then a `minus` (a `block` in
// compat). With the player of ADR-0033 the same codes come as `info` and are no reason to rank a release lower.
const DEAF = ['audio_ac3', 'audio_eac3', 'audio_dts', 'audio_truehd'];
const deaf = x => DEAF.indexOf(x.code) >= 0 && x.severity !== 'info';
// A copy filmed in a cinema; the short names in upper case only ("cam", "ts" are words)
const POOR_COPY = [/(?:^|[^A-Za-z0-9])(?:HD-?)?(?:CAM(?:-?Rip)?|TS(?:-?Rip)?|TC)(?![A-Za-z0-9])/, /(?:^|[^A-Za-z0-9])(?:cam-?rip|tele-?sync|tele-?cine)(?![A-Za-z0-9])|экранк/i];
const POOR_POINTS = 200;
const TIER = 25000, SCORE_STEPS = 519;       // rankOf

function heightOf(res) {
    const m = /^(\d{3,4})p$/.exec(res || '');
    return m ? Number(m[1]) : null;
}

/** "5" -> [5,5]; "3-7" -> [3,7]; else null */
function episodeRange(ep) {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(String(ep || ''));
    if (!m) return null;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    return [Math.min(a, b), Math.max(a, b)];
}

function hasSecretQuery(u) {
    return typeof u === 'string' && /[?&](?:apikey|api_key|passkey|jackett_apikey|token|access_token)=/i.test(u);
}

/** True when playing this result needs the indexer-key consent (ADR-0016). */
function needsKeyedConsent(r) {
    const u = r.uri || {};
    return !u.infohash && !u.magnet && hasSecretQuery(u.torrentUrl);
}

/**
 * Does the release have the wanted sound? Only what the title or the provider states (packages/providers/common/dubbing.js).
 * @param {string} pref a two-letter code, 'original' or 'any' @returns {boolean|null} null: not stated
 */
function langMatch(r, pref) {
    const d = r.dub || { langs: [], kinds: [], original: false };
    if (pref === 'any') return true;
    if (pref === 'original' ? d.original : d.langs.indexOf(pref) >= 0) return true;
    return d.langs.length ? false : null;
}

/**
 * @param {Object} r normalized SourceResult
 * @param {Object} ctx see header
 * @returns {{level: string, score: number, reasons: Array<{code: string, severity: string, detail?: string}>}}
 */
function evaluate(r, ctx) {
    const c = ctx || {};
    const mode = MODES.indexOf(c.mode) >= 0 ? c.mode : 'auto';
    const prefs = c.prefs || {};
    const caps = c.caps || {};
    const want = c.want || {};
    const reasons = [];
    let score = 0, unknownCodec = false, unknownAudio = false;
    const add = (code, severity, points, detail) => {
        const o = { code: code, severity: severity };
        if (detail) o.detail = String(detail).slice(0, 64);
        reasons.push(o);
        score += points;
    };
    const q = r.quality || {};
    const title = r.title || '';

    // --- video codec (ADR-0003; player decoders)
    const v = r.vcodec;
    const tenBit = TEN_BIT.test(title);
    const hevcOk = prefs.allowHevc === true && caps.hevc === true;
    if (v === 'h264') {
        if (tenBit) add('codec_unknown', 'block', -600, 'h264_10bit');
        else add('h264_ok', 'plus', mode === 'compat' ? 200 : 150);
    } else if (v === 'hevc') {
        if (!hevcOk) add('hevc_gated', 'block', -600, prefs.allowHevc ? 'player' : 'setting');
        else if (tenBit) add('hevc_10bit', 'minus', -150, '10bit');
        else add('hevc_gated', mode === 'compat' ? 'minus' : 'info', mode === 'compat' ? -150 : -20, 'allowed');
    } else if (v === 'av1') add('av1', 'block', -600);
    else if (v === 'mpeg2') add('mpeg2', 'block', -600);
    else if (v === 'mpeg4') add('xvid', 'block', -600);
    else if (v === 'vc1') add('codec_unknown', 'block', -600, 'vc1');
    else if (/(?:^|[^A-Za-z0-9])vp9(?![A-Za-z0-9])/i.test(title)) add('vp9', 'block', -600);
    else { unknownCodec = true; add('codec_unknown', 'minus', mode === 'compat' ? -250 : -80); }

    // --- resolution (never auto 4K)
    const h = heightOf(q.resolution);
    const maxH = heightOf(prefs.maxResolution) || 1080;
    if (h !== null && h > 1080) {
        if (maxH >= 2160 && mode === 'max_quality') add('res_over_1080', 'minus', -100, q.resolution);
        else add('res_over_1080', 'block', -600, q.resolution);
    } else if (h !== null) {
        const pts = (RES_POINTS[mode] || RES_POINTS.auto)[q.resolution] || 0;
        if (h > maxH) add('res_ok', 'minus', pts - 250, q.resolution + '>' + prefs.maxResolution);
        else add('res_ok', pts >= 60 ? 'plus' : 'info', pts, q.resolution);
    } else add('res_ok', 'info', mode === 'compat' ? -60 : -20, 'unknown');

    if (q.hdr && /dolby|dv/i.test(q.hdr)) add('dolby_vision', 'block', -600, q.hdr);
    else if (q.hdr) add('hdr', 'block', -600, q.hdr);
    if (q.is3d) add('is_3d', 'block', -600);

    // --- audio (ADR-0004: AAC is copied; ADR-0033: the player turns the others into AAC; an older one cannot)
    const ac = (r.acodec || []).map(s => String(s).toLowerCase());
    const made = caps.audioTranscode !== false ? ac.filter(a => AUDIO_TRANSCODED[a]) : [];
    // AAC needs no CPU for its sound: a bonus, smaller when the others play too
    if (ac.indexOf('aac') >= 0) add('aac_ok', 'plus', mode === 'compat' ? 150 : caps.audioTranscode !== false ? 30 : 80);
    else if (made.length) {
        // the cheapest one plays (the player picks the track by language, then AAC); compat: still a minus
        let best = null;
        made.forEach(a => { const m = AUDIO_TRANSCODED[a]; if (!best || m[1] > best[1]) best = m; });
        if (best[0]) add(best[0], mode === 'compat' ? 'minus' : 'info', mode === 'compat' ? -100 : best[1], 'transcode');
        else score += mode === 'compat' ? -100 : best[1];
    } else if (ac.length) {
        let worst = null;
        ac.forEach(a => { const m = AUDIO_MINUS[a]; if (m && (!worst || m[1] < worst[1])) worst = m; });
        if (worst) add(worst[0], mode === 'compat' ? 'block' : 'minus', mode === 'compat' ? -600 : worst[1]);
        else add('audio_unknown', 'minus', -120, ac[0]);
    } else { unknownAudio = true; add('audio_unknown', 'minus', mode === 'compat' ? -150 : -40); }
    if (r.extra && r.extra.atmos) add('audio_atmos', 'info', 0);
    if (typeof r.audioChannels === 'number' && r.audioChannels > 2) add('audio_multichannel', 'info', 0, String(r.audioChannels));

    // --- size
    const size = typeof r.size === 'number' ? r.size : null;
    const episodeLike = want.tmdbType === 'tv' && r.episode;
    if (size === null) add('size_unknown', 'info', -10);
    else if (REMUX.test(title) || (q.source === 'BluRay' && size > 20 * GiB)) add('remux_huge', 'minus', -200, Math.round(size / GiB) + 'GB');
    else {
        const huge = episodeLike ? 6 * GiB : want.tmdbType === 'tv' ? 80 * GiB : 12 * GiB;
        if (size > huge) add('size_huge', 'minus', mode === 'data_saver' ? -250 : mode === 'max_quality' ? -30 : -100, Math.round(size / GiB) + 'GB');
        else if (mode === 'data_saver') score -= Math.round(Math.min(150, size / GiB * (episodeLike ? 60 : 15)));
    }

    if (POOR_COPY.some(re => re.test(title))) score -= POOR_POINTS;

    // --- availability
    const s = typeof r.seeders === 'number' ? r.seeders : null;
    if (s === 0) add('no_seeders', 'minus', -400);
    else if (s !== null && s < 5) add('low_seeders', 'minus', -60, String(s));
    if (s !== null && s > 0) score += Math.min(60, Math.round(Math.log(s + 1) / Math.LN2 * 8));
    if (r.publishDate) {
        const t = Date.parse(r.publishDate);
        if (isFinite(t) && (c.now || Date.now()) - t > 10 * 365 * 24 * 3600 * 1000) add('old_release', 'info', 0, r.publishDate.slice(0, 4));
    }

    // --- season / episode (tv)
    if (want.tmdbType === 'tv' && Number.isInteger(want.season)) {
        const seasons = r.season || [];
        const range = episodeRange(r.episode);
        if (seasons.length && seasons.indexOf(want.season) < 0) add('season_mismatch', 'minus', -500, 'S' + seasons.join(','));
        else if (Number.isInteger(want.episode) && range) {
            if (want.episode >= range[0] && want.episode <= range[1]) add('episode_match', 'plus', 100, r.episode);
            else add('episode_mismatch', 'minus', -500, r.episode);
        } else if (!range) add('season_pack', 'info', 0, seasons.length ? 'S' + seasons.join(',') : undefined);
    }

    // --- a series release for a movie request (title parses as an episode, or as a season pack on
    // strong evidence only: a bare "Сезон охоты 2" / "Open Season 2" is a movie title). Reuses the
    // contract's episode/season_mismatch codes (CORE_API §6 enum). It is no `block` (it can still be
    // picked by hand), but rankOf puts every mismatch in a tier below all matches and pickAuto never
    // picks one, whatever the score.
    if (want.tmdbType === 'movie') {
        const seasons = r.season || [];
        if (r.episode) add('episode_mismatch', 'minus', -600, (seasons.length ? 'S' + seasons[0] : '') + 'E' + r.episode);
        else if (seasons.length && (seasons.length > 1 || SERIES_EVIDENCE.test(title))) add('season_mismatch', 'minus', -600, 'S' + seasons.join(','));
    }

    // --- language
    let pref = prefs.audioLang || 'auto';
    if (pref === 'auto') pref = prefs.uiLanguage === 'en' ? 'en' : 'ru';
    const lm = langMatch(r, pref);
    if (lm === true) add('lang_match', pref === 'any' ? 'info' : 'plus', 40, pref);
    else if (lm === false) add('lang_other', 'info', -40, r.dub.langs.join(','));
    else add('lang_unknown', 'info', 0);

    if (needsKeyedConsent(r)) add('keyed_link', 'info', -5);

    if (typeof c.historyBonus === 'function') {
        const b = Number(c.historyBonus(r)) || 0;
        if (b > 0) score += Math.min(100, Math.round(b));
    }

    // --- level
    let level;
    if (reasons.some(x => x.severity === 'block')) level = 'unsupported';
    else if ((unknownCodec || unknownAudio) && !reasons.some(x => x.severity === 'minus' && x.code !== 'codec_unknown' && x.code !== 'audio_unknown')) level = 'unknown';
    else if (reasons.some(x => x.severity === 'minus')) level = 'warn';
    else level = 'ok';
    reasons.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
    return { level: level, score: Math.max(-1000, Math.min(1000, Math.round(score))), reasons: reasons.slice(0, 16) };
}

/** True when the verdict says the release is another season/episode than requested (or a series for a movie). */
function isMismatch(verdict) {
    return (verdict.reasons || []).some(x => x.code === 'season_mismatch' || x.code === 'episode_mismatch');
}

/**
 * Global order key (lower first). Independent of batches so partial results sort consistently.
 * Tiers: the wanted language in a copy worth watching (sound the player can take or not stated, enough seeders, no huge
 * remux, not filmed in a cinema), other playable matches, season/episode mismatches, unsupported; inside a tier by score, then seeders. Each tier spans TIER values, so the
 * key stays within 0..100000.
 */
function rankOf(verdict, r, mode) {
    const s = typeof r.seeders === 'number' ? Math.max(0, r.seeders) : 0;
    if (mode === 'manual') return 100000 - Math.min(99999, s);
    const seedBucket = 47 - Math.min(47, Math.floor(Math.log(s + 1) / Math.LN2 * 5));
    const has = c => (verdict.reasons || []).some(x => c.indexOf(x.code) >= 0);
    const first = has(['lang_match']) && !(verdict.reasons || []).some(deaf) && !has(['no_seeders', 'low_seeders', 'remux_huge']) && !POOR_COPY.some(re => re.test(r.title || '')) && !(verdict.reasons || []).some(x => x.code === 'audio_unknown' && x.detail);
    const tier = verdict.level === 'unsupported' ? 3 : isMismatch(verdict) ? 2 : first ? 0 : 1;
    const sc = Math.max(-1000, Math.min(1000, verdict.score));
    return Math.min(100000, tier * TIER + Math.round((1000 - sc) / 2000 * SCORE_STEPS) * 48 + seedBucket);
}

/**
 * @param {Array<{verdict: Object, rank: number}>} list views or records with verdict and rank
 * @param {string} mode
 * @returns {Object|null} the best entry that is ok/warn/unknown, never one with a block, without seeders,
 *   or for another season/episode (or a series for a movie request); null in manual
 */
function pickAuto(list, mode) {
    if (mode === 'manual') return null;
    const ok = (list || []).filter(x => x && x.verdict && x.verdict.level !== 'unsupported' && !isMismatch(x.verdict) &&
        !(x.verdict.reasons || []).some(r => r.code === 'no_seeders'));
    ok.sort((a, b) => a.rank - b.rank);
    return ok[0] || null;
}

module.exports = { evaluate: evaluate, rankOf: rankOf, pickAuto: pickAuto, needsKeyedConsent: needsKeyedConsent, episodeRange: episodeRange, MODES: MODES };
