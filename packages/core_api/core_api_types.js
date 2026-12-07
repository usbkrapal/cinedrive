// SPDX-License-Identifier: MIT
'use strict';
// Shared value specs of the UI <-> Core contract (docs/CORE_API.md §3). Specs are the
// packages/ipc/ipc_schema.js format ({type, optional, max, ...}) so the same tables validate
// requests in Core, replies/events in the UI, and both sides in tests.
//
// Names never used as argument fields, because the envelope is flat (ADR-0012 §2):
// `id`, `cmd`, `ev`, `seq`. So TMDB ids are `tmdbId`, settings entries `entryId`, cancel `target`.

/** @returns {Object} a copy of spec marked optional (null or absent accepted) */
function opt(spec) { return Object.assign({}, spec, { optional: true }); }
/** @returns {Object} object spec */
function obj(fields) { return { type: 'object', fields: fields }; }
/** @returns {Object} array spec */
function arr(of, max) { return { type: 'array', of: of, max: max }; }

// Display text from providers/TMDB. Core strips control characters; only "\n" survives in long text.
const NO_CTRL_EXCEPT_NL = /^[^\u0000-\u0009\u000b-\u001f\u007f]*$/;
function text(max) { return { type: 'string', max: max }; }
function longText(max) { return { type: 'string', max: max, allowControl: true, pattern: NO_CTRL_EXCEPT_NL }; }

const TMDB_ID = { type: 'int', min: 1, max: 2147483647 };
const MEDIA_TYPE = { type: 'enum', values: ['movie', 'tv'] };
const CARD_TYPE = { type: 'enum', values: ['movie', 'tv', 'person'] };
const SEASON = { type: 'int', min: 0, max: 1000 };
const EPISODE = { type: 'int', min: 0, max: 100000 };
const YEAR = { type: 'int', min: 1870, max: 2200 };
const DATE = { type: 'string', max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ };         // YYYY-MM-DD
const COUNTRY = { type: 'string', max: 2, pattern: /^[A-Z]{2}$/ };                    // ISO 3166-1 as TMDB uses it (also SU)
const RATING = { type: 'number', min: 0, max: 10 };
const MS = { type: 'int', min: 0, max: 1000 * 3600 * 1000 };                       // ≤ 1000 h
const EPOCH_MS = { type: 'int', min: 0, max: 8640000000000000 };
// TMDB image file path ("/abc123.jpg"); FAKE paths in dev fixtures look the same ("/fake_...png").
const IMAGE_PATH = { type: 'string', max: 256, pattern: /^\/[A-Za-z0-9._-]{1,200}$/ };
const PAGE = { type: 'int', min: 1, max: 500 };                                    // TMDB caps at 500
const ROW_ID = { type: 'string', max: 64, pattern: /^[a-z0-9][a-z0-9_:.-]{0,63}$/ };
const PROVIDER_ID = { type: 'string', max: 64, pattern: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/ };
const ENTRY_ID = { type: 'string', max: 32, pattern: /^[a-z0-9][a-z0-9_-]{0,31}$/ };
const SOURCE_ID = { type: 'string', max: 64, pattern: /^[A-Za-z0-9_-]{8,64}$/ };
const SESSION = { type: 'string', max: 32, pattern: /^[0-9a-f]{32}$/ };            // 128-bit hex
const REQ_ID = { type: 'uint32' };
const CODE = { type: 'string', max: 32, pattern: /^[a-z][a-z0-9_]{0,31}$/ };

/** Library item key (ADR-0005): episode fields only for tv. */
const ITEM = {
    type: 'object',
    strict: true,
    fields: { tmdbType: MEDIA_TYPE, tmdbId: TMDB_ID, season: opt(SEASON), episode: opt(EPISODE) }
};

const GENRE = obj({ id: { type: 'int', min: 1, max: 2147483647 }, name: text(128) });

/** One card in a row, search result or credits list. Persons use profilePath, titles posterPath. */
const CARD = obj({
    tmdbType: CARD_TYPE,
    tmdbId: TMDB_ID,
    title: text(512),
    originalTitle: opt(text(512)),
    year: opt(YEAR),
    posterPath: opt(IMAGE_PATH),
    backdropPath: opt(IMAGE_PATH),
    profilePath: opt(IMAGE_PATH),
    rating: opt(RATING),
    genreIds: opt(arr({ type: 'int', min: 1, max: 2147483647 }, 16)),
    overview: opt(longText(300)),        // cut by Core; full text only in catalog.details
    character: opt(text(256)),           // person credits / cast lists
    knownFor: opt(text(128))             // persons in search
});

const PAGE_REPLY = obj({
    page: PAGE,
    totalPages: { type: 'int', min: 0, max: 500 },
    totalResults: { type: 'int', min: 0, max: 100000000 },
    items: arr(CARD, 40)
});

const PROGRESS = obj({ posMs: MS, durationMs: MS, watched: { type: 'bool' }, updatedAt: opt(EPOCH_MS) });

const ROW = obj({
    rowId: ROW_ID,
    title: text(128),
    kind: { type: 'enum', values: ['poster', 'backdrop', 'continue'] },
    source: { type: 'enum', values: ['tmdb', 'library'] },
    tmdbType: opt({ type: 'enum', values: ['movie', 'tv', 'mixed'] })
});

const CAST = obj({ personId: TMDB_ID, name: text(256), character: opt(text(256)), job: opt(text(128)), profilePath: opt(IMAGE_PATH) });
const SEASON_SUMMARY = obj({ season: SEASON, name: text(256), episodeCount: { type: 'int', min: 0, max: 100000 }, airDate: opt(DATE), posterPath: opt(IMAGE_PATH) });

const DETAILS = obj({
    tmdbType: MEDIA_TYPE,
    tmdbId: TMDB_ID,
    title: text(512),
    originalTitle: opt(text(512)),
    originalLanguage: opt(text(16)),
    year: opt(YEAR),
    releaseDate: opt(DATE),
    runtimeMin: opt({ type: 'int', min: 0, max: 100000 }),
    genres: arr(GENRE, 32),
    overview: longText(2000),
    tagline: opt(text(512)),
    rating: opt(RATING),
    voteCount: opt({ type: 'int', min: 0, max: 100000000 }),
    certification: opt(text(16)),
    status: opt(text(64)),
    posterPath: opt(IMAGE_PATH),
    backdropPath: opt(IMAGE_PATH),
    cast: arr(CAST, 20),
    crew: arr(CAST, 10),                                    // directors / creators
    seasons: opt(arr(SEASON_SUMMARY, 100)),                 // tv only
    numberOfSeasons: opt({ type: 'int', min: 0, max: 1000 }),
    numberOfEpisodes: opt({ type: 'int', min: 0, max: 100000 }),
    collection: opt(obj({ collectionId: TMDB_ID, name: text(256) })),
    recommendations: arr(CARD, 20),
    bookmarked: { type: 'bool' },
    progress: opt(PROGRESS),                                // movie: its timecode
    lastEpisode: opt(obj({ season: SEASON, episode: EPISODE, posMs: MS, durationMs: MS, watched: { type: 'bool' } }))  // tv: the last one played
});

const EPISODE_ENTRY = obj({
    episode: EPISODE,
    name: text(256),
    overview: opt(longText(300)),
    airDate: opt(DATE),
    runtimeMin: opt({ type: 'int', min: 0, max: 10000 }),
    stillPath: opt(IMAGE_PATH),
    rating: opt(RATING),
    progress: opt(PROGRESS)
});

// Source Selection Engine verdict (docs/CORE_API.md §6). Codes are stable, the UI localizes them.
const VERDICT_LEVELS = ['ok', 'warn', 'unsupported', 'unknown'];
const REASON_CODES = [
    'h264_ok', 'hevc_gated', 'hevc_10bit', 'av1', 'vp9', 'mpeg2', 'xvid', 'codec_unknown',
    'res_over_1080', 'res_ok', 'hdr', 'dolby_vision', 'is_3d',
    'aac_ok', 'audio_ac3', 'audio_eac3', 'audio_dts', 'audio_truehd', 'audio_atmos', 'audio_unknown', 'audio_multichannel',
    'container_unknown', 'container_ok', 'remux_huge', 'size_huge', 'size_unknown',
    'no_seeders', 'low_seeders', 'old_release', 'season_pack', 'episode_match', 'episode_mismatch', 'season_mismatch',
    'lang_match', 'lang_unknown', 'lang_other', 'keyed_link'
];
const REASON = obj({
    code: { type: 'enum', values: REASON_CODES },
    severity: { type: 'enum', values: ['info', 'plus', 'minus', 'block'] },
    detail: opt(text(64))                  // e.g. codec name "hevc", "2160p"; never a URL
});
const VERDICT = obj({
    level: { type: 'enum', values: VERDICT_LEVELS },
    score: { type: 'int', min: -1000, max: 1000 },
    reasons: arr(REASON, 16)
});

/** What the title and the provider say about the sound (docs/SELECTION.md §5); empty langs and kinds: not stated. */
const DUB = obj({
    langs: arr(text(8), 8),                                  // two-letter codes, Russian first
    kinds: arr({ type: 'enum', values: ['dub', 'license', 'mvo', 'dvo', 'avo', 'vo'] }, 6),   // best first
    original: { type: 'bool' },
    studio: opt(text(64))
});

/** UI-safe view of a normalized SourceResult (API_COMPATIBILITY §5.1): no links, no keys. */
const SOURCE = obj({
    sourceId: SOURCE_ID,
    providerId: PROVIDER_ID,
    title: text(512),
    tracker: text(128),
    size: opt({ type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }),
    sizeText: opt(text(32)),
    seeders: opt({ type: 'int', min: 0, max: 100000000 }),
    leechers: opt({ type: 'int', min: 0, max: 100000000 }),
    publishDate: opt(DATE),
    quality: obj({
        resolution: opt(text(16)), source: opt(text(32)), hdr: opt(text(32)), is3d: { type: 'bool' }
    }),
    vcodec: opt(text(32)),
    acodec: arr(text(32), 8),
    audioChannels: opt({ type: 'number', min: 0, max: 32 }),
    languages: arr(text(16), 16),
    voices: arr(text(128), 16),
    dub: opt(DUB),
    season: arr(SEASON, 64),
    episode: opt(text(32)),
    verdict: VERDICT,
    rank: { type: 'int', min: 0, max: 100000 }
});

const PROVIDER_STATUS = obj({
    providerId: PROVIDER_ID,
    type: { type: 'enum', values: ['jackett', 'jacred', 'prowlarr'] },
    name: opt(text(64)),
    status: { type: 'enum', values: ['pending', 'ok', 'empty', 'error', 'timeout', 'canceled'] },
    count: { type: 'int', min: 0, max: 100000 },
    ms: opt({ type: 'int', min: 0, max: 3600000 }),
    error: opt(CODE)                       // error code (§8), never a URL or a body
});

// playback.prepare (0.1.5): which torrent plays, so that it can be opened again after a Core restart. No link, no tracker.
// keyed: it came through a keyed tracker link; Core then never adds it by its bare infohash.
const RELEASE = { type: 'object', strict: true, fields: {
    infohash: { type: 'string', max: 40, pattern: /^[0-9a-f]{40}$/ },
    title: { type: 'string', min: 1, max: 512 },
    keyed: opt({ type: 'bool' })
} };
// one run of the Core process; another value: Core was restarted
const RUN_ID = { type: 'string', max: 16, pattern: /^[0-9a-f]{16}$/ };
const FILE = obj({
    fileIndex: { type: 'int', min: 1, max: 100000 },     // TorrServer ids are 1-based (ARCHITECTURE §5.3)
    name: text(512),                                       // display path inside the torrent
    size: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER },
    isVideo: { type: 'bool' },
    season: opt(SEASON),
    episode: opt(EPISODE)
});

module.exports = {
    RELEASE: RELEASE, RUN_ID: RUN_ID, opt: opt, obj: obj, arr: arr, text: text, longText: longText,
    TMDB_ID: TMDB_ID, MEDIA_TYPE: MEDIA_TYPE, CARD_TYPE: CARD_TYPE, SEASON: SEASON, EPISODE: EPISODE,
    YEAR: YEAR, COUNTRY: COUNTRY, DATE: DATE, RATING: RATING, MS: MS, EPOCH_MS: EPOCH_MS, IMAGE_PATH: IMAGE_PATH, PAGE: PAGE,
    ROW_ID: ROW_ID, PROVIDER_ID: PROVIDER_ID, ENTRY_ID: ENTRY_ID, SOURCE_ID: SOURCE_ID, SESSION: SESSION,
    REQ_ID: REQ_ID, CODE: CODE, ITEM: ITEM, GENRE: GENRE, CARD: CARD, PAGE_REPLY: PAGE_REPLY,
    PROGRESS: PROGRESS, ROW: ROW, CAST: CAST, SEASON_SUMMARY: SEASON_SUMMARY, DETAILS: DETAILS,
    EPISODE_ENTRY: EPISODE_ENTRY, VERDICT_LEVELS: VERDICT_LEVELS, REASON_CODES: REASON_CODES,
    REASON: REASON, VERDICT: VERDICT, SOURCE: SOURCE, PROVIDER_STATUS: PROVIDER_STATUS, FILE: FILE
};
