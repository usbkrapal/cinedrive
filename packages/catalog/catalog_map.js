// SPDX-License-Identifier: MIT
'use strict';
// TMDB v3 JSON -> contract shapes (docs/CORE_API.md §3, §5; packages/core_api/core_api_types.js).
// Everything from TMDB is untrusted: control characters stripped (long texts keep "\n"), texts cut
// to the contract limits, image paths kept only when they match the path pattern, numbers range
// checked. A value that does not fit is dropped (optional fields) or replaced by a neutral one.

const IMG = /^\/[A-Za-z0-9._-]{1,200}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function cut(s, n) { return s.length <= n ? s : n <= 1 ? '' : s.slice(0, n - 1) + '…'; }
/** one-line text */
function text(v, n) {
    if (v === null || v === undefined) return '';
    return cut(String(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s{2,}/g, ' ').trim(), n);
}
/** long text: keeps single "\n" */
function longText(v, n) {
    if (v === null || v === undefined) return '';
    return cut(String(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g, ' ').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim(), n);
}
function img(p) { return typeof p === 'string' && IMG.test(p) ? p : undefined; }
function date(d) { return typeof d === 'string' && DATE.test(d) ? d : undefined; }
function yearOf(d) {
    if (!date(d)) return undefined;
    const y = Number(d.slice(0, 4));
    return y >= 1870 && y <= 2200 ? y : undefined;
}
function int(v, min, max) { return Number.isInteger(v) && v >= min && v <= max ? v : undefined; }
function rating(v) { return typeof v === 'number' && isFinite(v) && v >= 0 && v <= 10 ? Math.round(v * 10) / 10 : undefined; }
function ids(list, max) {
    return Array.isArray(list) ? list.filter(x => Number.isInteger(x) && x >= 1 && x <= 2147483647).slice(0, max) : [];
}
/** sets o[k] = v only when v is not undefined/'' */
function put(o, k, v) { if (v !== undefined && v !== '' && v !== null) o[k] = v; return o; }

/** @param {Object} r TMDB list item @param {'movie'|'tv'|'person'} [type] (default r.media_type) @returns {Object|null} Card */
function card(r, type) {
    if (!r || typeof r !== 'object') return null;
    // TMDB marks mixed lists (trending/all, search/multi) with media_type; infer it when absent
    const t = type || r.media_type || (typeof r.title === 'string' ? 'movie' : typeof r.original_name === 'string' || typeof r.first_air_date === 'string' ? 'tv' : null);
    const id = int(r.id, 1, 2147483647);
    if (!id || ['movie', 'tv', 'person'].indexOf(t) < 0) return null;
    if (t === 'person') {
        const name = text(r.name, 512);
        if (!name) return null;
        const c = { tmdbType: 'person', tmdbId: id, title: name };
        put(c, 'profilePath', img(r.profile_path));
        put(c, 'knownFor', text(r.known_for_department, 128));
        return c;
    }
    const title = text(t === 'movie' ? (r.title || r.original_title) : (r.name || r.original_name), 512);
    if (!title) return null;
    const c = { tmdbType: t, tmdbId: id, title: title };
    const orig = text(t === 'movie' ? r.original_title : r.original_name, 512);
    if (orig && orig !== title) c.originalTitle = orig;
    put(c, 'year', yearOf(t === 'movie' ? r.release_date : r.first_air_date));
    put(c, 'posterPath', img(r.poster_path));
    put(c, 'backdropPath', img(r.backdrop_path));
    put(c, 'rating', rating(r.vote_average));
    const g = ids(r.genre_ids, 16);
    if (g.length) c.genreIds = g;
    put(c, 'overview', longText(r.overview, 300));
    if (typeof r.character === 'string') put(c, 'character', text(r.character, 256));
    return c;
}

/** TMDB paged list -> Page reply */
function page(data, pageNo, type, filter) {
    const items = [];
    (Array.isArray(data && data.results) ? data.results : []).forEach(r => {
        if (items.length >= 20) return;
        const c = card(r, type);
        if (c && (!filter || filter(c))) items.push(c);
    });
    return {
        page: pageNo,
        totalPages: Math.max(0, Math.min(500, int(data && data.total_pages, 0, 1e9) || 0)),
        totalResults: Math.max(0, Math.min(100000000, int(data && data.total_results, 0, 1e12) || 0)),
        items: items
    };
}

function people(list, max, kind) {
    const out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(p => {
        if (out.length >= max || !p) return;
        const id = int(p.id, 1, 2147483647), name = text(p.name, 256);
        if (!id || !name) return;
        const job = kind === 'cast' ? undefined : text(p.job || kind, 128);
        const k = id + '|' + (job || '');
        if (seen[k]) return;
        seen[k] = true;
        const o = { personId: id, name: name };
        if (kind === 'cast') put(o, 'character', text(p.character, 256));
        put(o, 'job', job);
        put(o, 'profilePath', img(p.profile_path));
        out.push(o);
    });
    return out;
}

const CREW_JOBS = ['Director', 'Screenplay', 'Writer', 'Novel', 'Original Music Composer', 'Director of Photography', 'Producer'];

/** details response (append_to_response=credits,recommendations,similar) -> Details without library fields */
function details(d, type) {
    const id = int(d && d.id, 1, 2147483647);
    if (!id) return null;
    const movie = type === 'movie';
    const title = text(movie ? (d.title || d.original_title) : (d.name || d.original_name), 512) || ('#' + id);
    const o = { tmdbType: type, tmdbId: id, title: title };
    const orig = text(movie ? d.original_title : d.original_name, 512);
    if (orig && orig !== title) o.originalTitle = orig;
    put(o, 'originalLanguage', text(d.original_language, 16));
    const rel = date(movie ? d.release_date : d.first_air_date);
    put(o, 'year', yearOf(rel));
    put(o, 'releaseDate', rel);
    const rt = movie ? d.runtime : (Array.isArray(d.episode_run_time) ? d.episode_run_time[0] : undefined);
    put(o, 'runtimeMin', int(rt, 0, 100000));
    o.genres = (Array.isArray(d.genres) ? d.genres : []).filter(g => g && int(g.id, 1, 2147483647) && text(g.name, 128)).slice(0, 32).map(g => ({ id: g.id, name: text(g.name, 128) }));
    o.overview = longText(d.overview, 2000);
    put(o, 'tagline', text(d.tagline, 512));
    put(o, 'rating', rating(d.vote_average));
    put(o, 'voteCount', int(d.vote_count, 0, 100000000));
    put(o, 'status', text(d.status, 64));
    put(o, 'posterPath', img(d.poster_path));
    put(o, 'backdropPath', img(d.backdrop_path));
    const credits = d.credits || {};
    o.cast = people(credits.cast, 20, 'cast');
    if (movie) {
        const crew = (Array.isArray(credits.crew) ? credits.crew : []).filter(p => p && CREW_JOBS.indexOf(p.job) >= 0)
            .sort((a, b) => CREW_JOBS.indexOf(a.job) - CREW_JOBS.indexOf(b.job));
        o.crew = people(crew, 10, 'crew');
    } else o.crew = people((Array.isArray(d.created_by) ? d.created_by : []).map(p => Object.assign({}, p, { job: 'Creator' })), 10, 'crew');
    if (!movie) {
        o.seasons = (Array.isArray(d.seasons) ? d.seasons : []).map(s => {
            const n = int(s && s.season_number, 0, 1000);
            if (n === undefined) return null;
            const x = { season: n, name: text(s.name, 256) || ('Season ' + n), episodeCount: int(s.episode_count, 0, 100000) || 0 };
            put(x, 'airDate', date(s.air_date));
            put(x, 'posterPath', img(s.poster_path));
            return x;
        }).filter(Boolean).slice(0, 100);
        put(o, 'numberOfSeasons', int(d.number_of_seasons, 0, 1000));
        put(o, 'numberOfEpisodes', int(d.number_of_episodes, 0, 100000));
    } else if (d.belongs_to_collection && int(d.belongs_to_collection.id, 1, 2147483647) && text(d.belongs_to_collection.name, 256)) {
        o.collection = { collectionId: d.belongs_to_collection.id, name: text(d.belongs_to_collection.name, 256) };
    }
    const recs = (d.recommendations && Array.isArray(d.recommendations.results) && d.recommendations.results.length) ? d.recommendations.results
        : (d.similar && Array.isArray(d.similar.results) ? d.similar.results : []);
    o.recommendations = recs.map(r => card(r, type)).filter(Boolean).slice(0, 20);
    return o;
}

function season(s, tvId, n) {
    const eps = (Array.isArray(s && s.episodes) ? s.episodes : []).map(e => {
        const num = int(e && e.episode_number, 0, 100000);
        if (num === undefined) return null;
        const x = { episode: num, name: text(e.name, 256) || ('#' + num) };
        put(x, 'overview', longText(e.overview, 300));
        put(x, 'airDate', date(e.air_date));
        put(x, 'runtimeMin', int(e.runtime, 0, 10000));
        put(x, 'stillPath', img(e.still_path));
        put(x, 'rating', rating(e.vote_average));
        return x;
    }).filter(Boolean);
    const o = { tmdbId: tvId, season: n, name: text(s && s.name, 256) || ('Season ' + n) };
    put(o, 'overview', longText(s && s.overview, 1000));
    put(o, 'airDate', date(s && s.air_date));
    put(o, 'posterPath', img(s && s.poster_path));
    o.episodes = eps;
    return o;
}

function person(p) {
    const id = int(p && p.id, 1, 2147483647);
    if (!id) return null;
    const o = { personId: id, name: text(p.name, 256) || ('#' + id) };
    put(o, 'biography', longText(p.biography, 2000));
    put(o, 'birthday', date(p.birthday));
    put(o, 'deathday', date(p.deathday));
    put(o, 'placeOfBirth', text(p.place_of_birth, 256));
    put(o, 'profilePath', img(p.profile_path));
    put(o, 'knownFor', text(p.known_for_department, 128));
    const seen = {};
    const cast = (p.combined_credits && Array.isArray(p.combined_credits.cast) ? p.combined_credits.cast : []).slice()
        .sort((a, b) => (Number(b && b.popularity) || 0) - (Number(a && a.popularity) || 0));
    o.credits = [];
    cast.forEach(r => {
        if (o.credits.length >= 60 || !r || (r.media_type !== 'movie' && r.media_type !== 'tv')) return;
        const c = card(r, r.media_type);
        if (!c || seen[c.tmdbType + c.tmdbId]) return;
        seen[c.tmdbType + c.tmdbId] = true;
        o.credits.push(c);
    });
    return o;
}

function genres(g) {
    return (Array.isArray(g && g.genres) ? g.genres : []).filter(x => x && int(x.id, 1, 2147483647) && text(x.name, 128)).slice(0, 64).map(x => ({ id: x.id, name: text(x.name, 128) }));
}

/** Trims a details object until its reply line fits budgetBytes (recommendations, crew, cast, overview). */
function fitDetails(d, budgetBytes) {
    const size = () => Buffer.byteLength(JSON.stringify({ ev: 'reply', id: 4294967295, ok: true, data: d }), 'utf8') + 1;
    const lists = ['recommendations', 'crew', 'cast'];
    for (let i = 0; i < lists.length; i++) {
        while (size() > budgetBytes && d[lists[i]].length) d[lists[i]].pop();
    }
    while (size() > budgetBytes && d.overview.length > 0) d.overview = cut(d.overview, Math.floor(d.overview.length / 2));
    if (d.seasons) while (size() > budgetBytes && d.seasons.length) d.seasons.pop();
    return d;
}

module.exports = { card: card, page: page, details: details, season: season, person: person, genres: genres, fitDetails: fitDetails, text: text, longText: longText, img: img };
