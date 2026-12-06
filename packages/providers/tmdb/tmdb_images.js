// SPDX-License-Identifier: MIT
'use strict';
// TMDB image URLs (FEATURE_PARITY §2 "Image URL pattern", §4 image plan; ADR-0008):
// `{imageBase}/{size}/{file_path}`. Sizes come from `/configuration` (images.*_sizes); the closest
// size at least as wide as the target is used. The image base is TMDB's official host unless the user
// set their own HTTPS image base URL; the host named in the configuration response is not followed.
// Image requests never carry the TMDB key.
const { normalizeBaseUrl } = require('../common/url_util');

const OFFICIAL_IMAGE_BASE = 'https://image.tmdb.org/t/p';
// Used until /configuration has been fetched (the commonly published TMDB size lists).
const FALLBACK_SIZES = {
    poster: ['w92', 'w154', 'w185', 'w342', 'w500', 'w780', 'original'],
    backdrop: ['w300', 'w780', 'w1280', 'original'],
    still: ['w92', 'w185', 'w300', 'original'],
    profile: ['w45', 'w185', 'h632', 'original'],
    logo: ['w45', 'w92', 'w154', 'w185', 'w300', 'w500', 'original']
};
const CONFIG_KEYS = { poster: 'poster_sizes', backdrop: 'backdrop_sizes', still: 'still_sizes', profile: 'profile_sizes', logo: 'logo_sizes' };
const FILE_PATH = /^\/[A-Za-z0-9_\-]{1,128}\.(?:jpg|jpeg|png|svg|webp)$/i;

/**
 * @param {{imageBaseUrl?: string, configuration?: Object}} [opts] imageBaseUrl: user's HTTPS base, empty = official
 */
function createImageUrlBuilder(opts) {
    const o = opts || {};
    const base = o.imageBaseUrl ? normalizeBaseUrl(o.imageBaseUrl, { requireHttps: true, label: 'TMDB image base URL' }) : OFFICIAL_IMAGE_BASE;
    let sizes = FALLBACK_SIZES;

    /** Takes the `/configuration` response; only the size lists are used. */
    function setConfiguration(conf) {
        const images = conf && conf.images;
        if (!images || typeof images !== 'object') return;
        const next = {};
        Object.keys(CONFIG_KEYS).forEach(kind => {
            const list = images[CONFIG_KEYS[kind]];
            // a usable list needs a w-size or 'original' (["h632"] alone would build "wundefined")
            next[kind] = Array.isArray(list) && list.every(s => typeof s === 'string' && /^(?:[wh]\d{1,4}|original)$/.test(s)) && list.length &&
                list.some(s => s === 'original' || /^w\d+$/.test(s)) ? list.slice() : FALLBACK_SIZES[kind];
        });
        sizes = next;
    }
    if (o.configuration) setConfiguration(o.configuration);

    /** Closest size ≥ width (by the number in wNNN), else the largest numeric one, else 'original'. */
    function pickSize(kind, width) {
        const list = sizes[kind] || FALLBACK_SIZES.poster;
        const numeric = list.filter(s => /^w\d+$/.test(s)).map(s => Number(s.slice(1))).sort((a, b) => a - b);
        if (!width || width <= 0) return list.indexOf('original') >= 0 || !numeric.length ? 'original' : 'w' + numeric[numeric.length - 1];
        for (let i = 0; i < numeric.length; i++) if (numeric[i] >= width) return 'w' + numeric[i];
        return numeric.length ? 'w' + numeric[numeric.length - 1] : 'original';
    }

    /**
     * @param {string} filePath e.g. "/abc123.jpg" from a TMDB response
     * @param {'poster'|'backdrop'|'still'|'profile'|'logo'} kind @param {number} [width] target pixel width
     * @returns {string|null} null for missing or unexpected paths
     */
    function url(filePath, kind, width) {
        if (typeof filePath !== 'string' || !FILE_PATH.test(filePath)) return null;
        return base + '/' + pickSize(kind || 'poster', width) + filePath;
    }

    return { url: url, pickSize: pickSize, setConfiguration: setConfiguration, base: base };
}

module.exports = { createImageUrlBuilder: createImageUrlBuilder, OFFICIAL_IMAGE_BASE: OFFICIAL_IMAGE_BASE };
