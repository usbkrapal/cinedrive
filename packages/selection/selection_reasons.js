// SPDX-License-Identifier: MIT
'use strict';
// Human explanations of the Source Selection Engine's reason codes (docs/CORE_API.md §6). Russian
// first (the default UI language), English second. Pure data + one function, no I/O: the UI may
// require this file (it is flat-bundle safe; basename unique) or keep its own copy of the strings.
//
//   explain({code, severity, detail}, 'ru') -> 'Видео H.264: поддерживается'
//   explainVerdict(verdict, 'ru')            -> ['…', '…']   (in verdict order)
//   LEVEL_TEXT.ru.ok                         -> badge text
// All of it describes predictions from release titles: unverified on the car.

const TEXT = {
    h264_ok: ['Видео H.264: поддерживается плеером', 'H.264 video: supported by the player'],
    hevc_gated: ['Видео HEVC (H.265): {d}', 'HEVC (H.265) video: {d}'],
    hevc_10bit: ['HEVC 10 бит: может не воспроизводиться', 'HEVC 10-bit: may not play'],
    av1: ['Видео AV1: не поддерживается', 'AV1 video: not supported'],
    vp9: ['Видео VP9: не поддерживается', 'VP9 video: not supported'],
    mpeg2: ['Видео MPEG-2: не поддерживается', 'MPEG-2 video: not supported'],
    xvid: ['Видео Xvid/DivX: не поддерживается', 'Xvid/DivX video: not supported'],
    codec_unknown: ['Видеокодек {d}', 'Video codec {d}'],
    res_over_1080: ['Разрешение {d}: выше 1080p, автоматически не выбирается', 'Resolution {d}: above 1080p, never picked automatically'],
    res_ok: ['Разрешение {d}', 'Resolution {d}'],
    hdr: ['HDR ({d}): цвета будут искажены, не поддерживается', 'HDR ({d}): colours would be wrong, not supported'],
    dolby_vision: ['Dolby Vision: не поддерживается', 'Dolby Vision: not supported'],
    is_3d: ['3D: не поддерживается', '3D: not supported'],
    aac_ok: ['Звук AAC: идёт в аудиосистему автомобиля', 'AAC audio: goes to the car audio system'],
    audio_ac3: ['Звук AC-3 (Dolby Digital): возможно, без звука', 'AC-3 (Dolby Digital) audio: may play without sound'],
    audio_eac3: ['Звук E-AC-3 (DD+): возможно, без звука', 'E-AC-3 (DD+) audio: may play without sound'],
    audio_dts: ['Звук DTS: возможно, без звука', 'DTS audio: may play without sound'],
    audio_truehd: ['Звук TrueHD: возможно, без звука', 'TrueHD audio: may play without sound'],
    // detail "transcode" (ADR-0033): the player turns this sound into AAC
    'audio_ac3.transcode': ['Звук AC-3 (Dolby Digital): плеер переводит в AAC', 'AC-3 (Dolby Digital) audio: the player turns it into AAC'],
    'audio_eac3.transcode': ['Звук E-AC-3 (DD+): плеер переводит в AAC', 'E-AC-3 (DD+) audio: the player turns it into AAC'],
    'audio_dts.transcode': ['Звук DTS: плеер переводит в AAC', 'DTS audio: the player turns it into AAC'],
    'audio_truehd.transcode': ['Звук TrueHD: плеер переводит в AAC', 'TrueHD audio: the player turns it into AAC'],
    audio_atmos: ['Есть Dolby Atmos (будет без объёмного слоя)', 'Dolby Atmos (the object layer is not played)'],
    audio_unknown: ['Аудиокодек неизвестен{ d}', 'Audio codec unknown{ d}'],
    audio_multichannel: ['Многоканальный звук ({d} кан.)', 'Multichannel audio ({d} ch)'],
    container_unknown: ['Контейнер неизвестен', 'Container unknown'],
    container_ok: ['Контейнер поддерживается', 'Container supported'],
    remux_huge: ['Ремукс ({d}): очень большой файл', 'Remux ({d}): very large file'],
    size_huge: ['Большой файл ({d})', 'Large file ({d})'],
    size_unknown: ['Размер неизвестен', 'Size unknown'],
    no_seeders: ['Нет раздающих: скорее всего не загрузится', 'No seeders: will most likely not load'],
    low_seeders: ['Мало раздающих ({d})', 'Few seeders ({d})'],
    old_release: ['Старая раздача ({d})', 'Old release ({d})'],
    season_pack: ['Весь сезон {d}: серию выберете после загрузки списка файлов', 'Whole season {d}: pick the episode from the file list'],
    episode_match: ['Нужная серия ({d})', 'The right episode ({d})'],
    episode_mismatch: ['Другая серия ({d})', 'A different episode ({d})'],
    season_mismatch: ['Другой сезон ({d})', 'A different season ({d})'],
    lang_match: ['Есть звук на нужном языке', 'Audio in your language'],
    lang_unknown: ['Язык озвучки не указан', 'Audio language not stated'],
    lang_other: ['Озвучка на другом языке', 'Audio in another language'],
    keyed_link: ['Ссылка содержит ключ индексатора: нужно ваше согласие', 'The link contains the indexer key: needs your consent']
};
const DETAIL_WORDS = {
    setting: ['выключено в настройках', 'off in the settings'],
    player: ['плеер не поддерживает', 'the player cannot decode it'],
    allowed: ['разрешено в настройках, не проверено на автомобиле', 'allowed in the settings, unverified on the car'],
    unknown: ['неизвестно', 'unknown'],
    h264_10bit: ['H.264 10 бит: не поддерживается', 'H.264 10-bit: not supported'],
    vc1: ['VC-1: не поддерживается', 'VC-1: not supported']
};
const LEVEL_TEXT = {
    ru: { ok: 'Подходит', warn: 'С оговорками', unsupported: 'Не поддерживается', unknown: 'Неизвестно' },
    en: { ok: 'Suitable', warn: 'With caveats', unsupported: 'Not supported', unknown: 'Unknown' }
};

/**
 * @param {{code: string, detail?: string}} reason @param {'ru'|'en'} [lang]
 * @returns {string}
 */
function explain(reason, lang) {
    const i = lang === 'en' ? 1 : 0;
    const made = reason && reason.detail === 'transcode' && TEXT[reason.code + '.transcode'];
    if (made) return made[i];
    const t = TEXT[reason && reason.code];
    if (!t) return String(reason && reason.code || '');
    const raw = reason.detail ? String(reason.detail) : '';
    const word = DETAIL_WORDS[raw] ? DETAIL_WORDS[raw][i] : raw;
    let s = t[i].replace('{ d}', word ? ' (' + word + ')' : '');
    if (s.indexOf('{d}') >= 0) s = word ? s.replace('{d}', word) : s.replace(/\s*\(?\{d\}\)?/, '').replace(/:\s*$/, '');
    return s;
}

function explainVerdict(verdict, lang) {
    return ((verdict && verdict.reasons) || []).map(r => explain(r, lang));
}

module.exports = { explain: explain, explainVerdict: explainVerdict, LEVEL_TEXT: LEVEL_TEXT, TEXT: TEXT };
