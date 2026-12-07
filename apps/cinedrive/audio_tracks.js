// SPDX-License-Identifier: MIT
'use strict';
// The audio tracks of the open file (the player's `info.audio`: index, codec, channels, default, selected, lang; since
// 0.1.5 also title). Pure functions: names, what the player can play, which
// track fits the «Язык озвучки» setting.
const { langCode } = require('../../packages/providers/common/lang_codes');

const CODECS = { aac: 'AAC', ac3: 'AC3', eac3: 'E-AC3', dts: 'DTS', truehd: 'TrueHD', mp3: 'MP3', mp2: 'MP2', flac: 'FLAC', opus: 'Opus', vorbis: 'Vorbis' };

/** ADR-0004: the player takes AAC only and refuses the file for any other track (docs/PLAYER.md §4.3). */
function playable(tr) { return !tr.codec || tr.codec === 'aac'; }
function codecName(tr) { return CODECS[tr.codec] || String(tr.codec || '').toUpperCase(); }
/** «Русский»; an unknown code as it is («XYZ»); no tag: «Язык не указан». */
function langName(app, tr) {
    const raw = String(tr.lang || '').trim(), c = langCode(raw);
    return c ? app.t('lang.' + c) : raw && !/^(und|unk|mis|zxx|mul)$/i.test(raw) ? raw.toUpperCase() : app.t('lang.unknown');
}
function channels(app, n) { return n === 1 ? app.t('audio.mono') : n === 2 ? app.t('audio.stereo') : n === 6 ? '5.1' : n === 8 ? '7.1' : n > 0 ? app.t('audio.channels', { n: n }) : ''; }
/** The track that sounds: the one chosen here (info.audio[].index), else the player's own pick; a player that names none: the first playable. */
function current(tracks, chosen) {
    return (chosen != null && tracks.filter(x => x.index === chosen)[0]) || tracks.filter(x => x.selected)[0] || (!tracks.some(x => x.selected === false) && tracks.filter(playable)[0]) || null;
}
/** A playable track in the wanted language (a two-letter code) when the one that sounds is in another; null: stay. */
function choose(tracks, lang) {
    const cur = current(tracks, null), fits = x => playable(x) && langCode(x.lang) === lang;
    if (!lang || (cur && fits(cur))) return null;
    const ok = tracks.filter(fits);
    return ok.filter(x => x.default)[0] || ok[0] || null;
}
/** The setting `player.audioLang` as a two-letter code, 'original' or null (any); auto follows the interface. */
function wantedLang(settings) {
    const s = settings || {}, v = s['player.audioLang'] || 'auto';
    return v === 'any' ? null : v === 'auto' ? (s['ui.language'] === 'en' ? 'en' : 'ru') : v;
}
/** open's audioLangs for a player that picks the track itself (0.1.5); null: an older one, the app looks at `info` (choose). */
function openLangs(client, lang) {
    const caps = client.hello && client.hello.caps;
    return Array.isArray(caps) && caps.indexOf('audio_langs') >= 0 ? (lang ? [lang] : []) : null;
}

module.exports = { playable: playable, codecName: codecName, langName: langName, channels: channels, current: current, choose: choose, wantedLang: wantedLang, openLangs: openLangs, langCode: langCode };
