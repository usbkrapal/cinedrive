// SPDX-License-Identifier: MIT
'use strict';
// The dubbing of a source (`source.dub`, docs/SELECTION.md §5) in words, and which source may start by itself for the
// next episode: the same release, or the same language and kind of translation as the episode just watched.
const T = require('./audio_tracks');
const { withoutEpisodeName } = require('../../packages/providers/common/dubbing');

/** «Русский · Дубляж», «Русский · многоголосый + оригинал», «Оригинал · Английский», «Озвучка не указана». */
function dubText(app, d) {
    const t = app.t, x = d || { langs: [], kinds: [], original: false }, lang = x.langs[0], kind = x.kinds[0];
    const name = lang && (t('lang.' + lang) !== 'lang.' + lang ? t('lang.' + lang) : lang.toUpperCase());
    const how = kind ? t('dub.' + kind) : x.studio || '';
    if (x.original && !how && lang !== 'ru' && x.langs.length < 2) return t('dub.original') + (name ? ' · ' + name : '');
    if (!name) return how ? how + ' · ' + t('dub.noLang') : t('dub.unknown');
    if (x.original && !how && x.langs.length === 1) return name + ' · ' + t('dub.originalSmall');
    return name + (how ? ' · ' + how : '') + (x.original ? ' + ' + t('dub.originalSmall') : '');
}
// what Core's engine says of sound an older player cannot take (selection_engine.js DEAF): `info` or detail "transcode"
// means the player turns it into AAC (ADR-0033)
const DEAF = ['audio_ac3', 'audio_eac3', 'audio_dts', 'audio_truehd'];
const MADE = ['ac3', 'eac3', 'dts', 'truehd', 'mp3', 'mp2', 'flac', 'opus', 'vorbis'];    // title / Jackett codecs the player turns into AAC
/**
 * The sound format the title states: {text, ok}; null: not stated. AAC beside others plays; AC3, E-AC3, DTS, TrueHD,
 * MP3 and FLAC play unless the verdict says that this player cannot (an older one, AAC only); any other: no.
 */
function soundText(app, acodec, verdict) {
    if (!acodec || !acodec.length) return null;
    const reasons = (verdict && verdict.reasons) || [];
    const deaf = reasons.some(r => (DEAF.indexOf(r.code) >= 0 && r.severity !== 'info' && r.detail !== 'transcode') || (r.code === 'audio_unknown' && r.detail));
    const aac = acodec.indexOf('aac') >= 0, ok = aac || (!deaf && acodec.some(c => MADE.indexOf(c) >= 0));
    return { ok: ok, text: app.t(ok ? 'dub.soundOk' : 'dub.soundBad', { codec: T.codecName({ codec: aac ? 'aac' : acodec[0] }) }) };
}
const isRussian = s => !!s.dub && s.dub.langs.indexOf('ru') >= 0;

/** A release title without its episode and the episode's name: equal for two episodes of one series of uploads. */
function releaseKey(title) {
    return withoutEpisodeName(String(title || '')).toLowerCase().replace(/(^|[^a-z0-9])(s\d{1,2})[ .]?e\d{1,3}(?:[ .]?-[ .]?e?\d{1,3})?(?![0-9])/g, '$1$2').replace(/(^|[^a-z0-9])(\d{1,2})x\d{2,3}(?![0-9])/g, '$1$2x')
        .replace(/(^|[^0-9])\d{1,4}(?:\s*-\s*\d{1,4})?\s*(?:из\s*\d{1,4}|сери[яи])/g, '$1#').replace(/сери[яи]:?\s*\d{1,4}(?:\s*-\s*\d{1,4})?/g, '#')
        .replace(/^(\s*\[[^\]]{1,60}\].*?\s-\s?)\d{1,4}(?:v\d)?(?=\s*(?:[[(]|$))/, '$1#').replace(/\s+/g, ' ').trim();
}
/** like: {sourceId, fileIndex, title, tracker, dub, lang: the language that was heard, null when it was only a makeshift;
 *  again: the same episode once more (Core lost its sources)} */
function sameVoice(like, s) {
    const w = like.dub, d = s.dub;
    if (!w || !d) return false;
    const lang = like.lang || w.langs[0];
    if (!lang || w.langs.indexOf(lang) < 0 || d.langs.indexOf(lang) < 0) return false;
    // the kind belongs to the first language; a kind neither title states is no match
    if (lang === w.langs[0] && w.kinds.length) return d.langs[0] === lang && d.kinds[0] === w.kinds[0] && (!w.studio || !d.studio || w.studio === d.studio);
    if (lang === w.langs[0] && w.studio) return d.studio === w.studio;
    return w.original && d.original;
}
// a torrent with several episodes, by its title: "S01" without an episode, "сезон", "1-8 из 8", "Complete"
const PACK = /(?:^|[^a-z0-9])(?:s\d{1,2}(?![0-9a-z]|[ .]?e\d)|complete(?![a-z])|seasons?(?![a-z]))|сезон|\d\s*-\s*\d{1,4}\s*(?:из|сери)|все\s+серии/i;
const has = (s, codes) => s.verdict.reasons.some(r => codes.indexOf(r.code) >= 0);
/**
 * The source that goes on like the episode just watched; null: none (the list stays open). The release that has just
 * played may start whatever the engine thinks of it; another one only when it is rated "ok". The torrent just played
 * comes first only when it has several episodes; else behind the release's next upload (the screen and Core see to it
 * that the same file never starts again).
 * @param {Object[]} list @param {function(Object[]): (Object|null)} best the first by rank (and keyed-link rule)
 */
function pickLike(list, like, best) {
    const fit = list.filter(s => s.verdict && !has(s, ['season_mismatch', 'episode_mismatch']));
    const key = releaseKey(like.title), same = fit.filter(s => s.sourceId === like.sourceId)[0], rest = fit.filter(s => s !== same);
    return (same && (like.again || has(same, ['episode_match']) || PACK.test(same.title)) && same)
        || best(rest.filter(s => s.verdict.level !== 'unsupported' && !has(s, ['no_seeders']) && s.tracker === like.tracker && releaseKey(s.title) === key))
        || same || best(rest.filter(s => s.verdict.level === 'ok' && sameVoice(like, s)));
}

module.exports = { dubText: dubText, soundText: soundText, isRussian: isRussian, releaseKey: releaseKey, sameVoice: sameVoice, pickLike: pickLike };
