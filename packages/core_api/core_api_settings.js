// SPDX-License-Identifier: MIT
'use strict';
// Settings contract v1 (docs/CORE_API.md §4; ADR-0007, ADR-0008, ADR-0020). Every default is empty
// or neutral: no hosts, no keys, nothing enabled. Keys are flat "group.name"; two keys hold lists
// (`parsers`, `torrservers`). Secrets are WRITE-ONLY for the UI:
//   - a scalar secret (`tmdb.key`) reads back as {set: bool}; set "" to clear;
//   - a secret inside a list item (`apiKey`, `password`) reads back as `<field>Set: bool`; in
//     settings.set an item that omits the secret keeps the stored one of the same `entryId`, "" clears.
//     List items are not strict, so the UI may send back what it read (`apiKeySet` is ignored).
// Spec format: packages/ipc/ipc_schema.js plus `secret`, `default`, `group`, `label` (UI hint).

const T = require('./core_api_types');

const KEY_CHARS = /^[A-Za-z0-9._~+\/=-]*$/;                 // API keys, v4 JWT read tokens
const BASE_URL = { type: 'url', allowEmpty: true, noQuery: true, noFragment: true };
const CONSENT_VERSION = 3;                                     // ADR-0020 agreement version (2: rev 4, passengers-only Search/Settings in motion; 3: rev 5, full screen covers the car's status icons)

const PARSER_ITEM_FIELDS = {
    entryId: T.ENTRY_ID,
    type: { type: 'enum', values: ['jackett', 'jacred', 'prowlarr'] },
    name: T.opt({ type: 'string', max: 64 }),
    url: Object.assign({}, BASE_URL, { allowEmpty: false }),
    apiKey: { type: 'string', max: 512, pattern: KEY_CHARS, secret: true, optional: true },
    enabled: { type: 'bool' },
    priority: { type: 'int', min: 0, max: 100 }               // lower = asked/listed first
};
const TORRSERVER_ITEM_FIELDS = {
    entryId: T.ENTRY_ID,
    name: T.opt({ type: 'string', max: 64 }),
    url: Object.assign({}, BASE_URL, { allowEmpty: false }),
    user: { type: 'string', max: 128, optional: true },        // Basic auth login (not secret, shown)
    password: { type: 'string', max: 256, secret: true, optional: true },
    primary: { type: 'bool' }                                  // exactly one primary when the list is non-empty
};

// The last choices of the section «Фильтр» (API 1.3, apps/cinedrive/filter_model.js). yearFrom / yearTo only
// with period 'range'; 'this' / 'last' follow the calendar. No country / language = any.
const FILTER_FIELDS = {
    type: { type: 'enum', values: ['movies', 'series', 'cartoons', 'cartoonSeries', 'animeMovies', 'animeSeries'] },
    genreIds: T.arr({ type: 'int', min: 1, max: 2147483647 }, 7),                          // + the animation genre = the 8 of catalog.discover
    genreMatch: { type: 'enum', values: ['all', 'any'] },
    period: { type: 'enum', values: ['any', 'this', 'last', 'range'] },
    yearFrom: T.opt(T.YEAR), yearTo: T.opt(T.YEAR),
    minRating: { type: 'enum', values: [0, 5, 6, 7, 8] },
    country: T.opt(T.COUNTRY),
    language: T.opt({ type: 'string', max: 3, pattern: /^[a-z]{2,3}$/ }),
    sortBy: { type: 'enum', values: ['popularity', 'rating', 'release', 'votes'] }
};

const SETTINGS = {
    'ui.language': { group: 'ui', type: 'enum', values: ['ru', 'en'], default: 'ru' },
    'tmdb.key': { group: 'tmdb', type: 'string', max: 512, pattern: KEY_CHARS, secret: true, default: '' },
    // ADR-0031: no setting names a TMDB address; `dns` only chooses who is asked for the official hosts'
    // addresses: auto = like every other name (ADR-0027), quad9 = Quad9 (packages/networking/quad9_dns.js)
    'tmdb.dns': { group: 'tmdb', type: 'enum', values: ['auto', 'quad9'], default: 'auto' },
    'tmdb.language': { group: 'tmdb', type: 'enum', values: ['ru-RU', 'en-US'], default: 'ru-RU' },
    'parsers': { group: 'sources', type: 'array', max: 8, of: { type: 'object', fields: PARSER_ITEM_FIELDS }, default: [] },
    'parser.timeoutS': { group: 'sources', type: 'enum', values: [15, 30, 60, 90, 120], default: 15 },
    'torrservers': { group: 'torrserver', type: 'array', max: 4, of: { type: 'object', fields: TORRSERVER_ITEM_FIELDS }, default: [] },
    'torrserver.saveToDb': { group: 'torrserver', type: 'bool', default: false },
    'torrserver.keyedLinkConsent': { group: 'torrserver', type: 'bool', default: false },   // ADR-0016
    // ADR-0034: «TLS 1.2 для TorrServer»: the https relay offers only TLS 1.2 (Node 8 + OpenSSL 1.1.1 with Go TLS 1.3, unproven)
    'torrserver.tls12': { group: 'torrserver', type: 'bool', default: false },
    'player.resume': { group: 'player', type: 'bool', default: true },
    'player.autoNext': { group: 'player', type: 'bool', default: true },
    'player.seekStepS': { group: 'player', type: 'enum', values: [5, 10, 15, 30, 60], default: 10 },
    'player.audioLang': { group: 'player', type: 'enum', values: ['auto', 'ru', 'en', 'original', 'any'], default: 'auto' },
    'player.maxResolution': { group: 'player', type: 'enum', values: ['720p', '1080p', '2160p'], default: '1080p' },
    'player.fullScreen': { group: 'player', type: 'bool', default: true },                  // ADR-0030
    // legacy since 0.1.7, ignored: the car's media display always gets the title and poster (car_media_tag.js);
    // still accepted and stored so that stored settings and older UIs keep working (docs/CORE_API.md)
    'player.carInfo': { group: 'player', type: 'bool', default: false },
    'player.allowHevc': { group: 'player', type: 'bool', default: false },                  // ADR-0003: gated
    'playback.drivingMode': { group: 'playback', type: 'enum', values: ['pause', 'audioOnly', 'videoForPassengers'], default: 'pause' },
    // Stored with Core's clock; settings.set accepts {version: N} (accept) or {version: 0} (revoke);
    // reads back as {version, acceptedAt} or absent. Never exported/imported (ADR-0020).
    'playback.vimConsent': {
        group: 'playback', type: 'object', optional: true, default: null, consent: true,
        fields: { version: { type: 'int', min: 1, max: 1000 }, acceptedAt: T.opt(T.EPOCH_MS) }
    },
    'playback.vimArmed': { group: 'playback', type: 'bool', default: false },
    // optional: a Core without it (before 1.3) still gives a valid settings.get
    'catalog.filter': {
        group: 'catalog', type: 'object', optional: true, fields: FILTER_FIELDS,
        default: { type: 'movies', genreIds: [], genreMatch: 'all', period: 'any', minRating: 0, sortBy: 'popularity' }
    },
    'cache.maxMB': { group: 'cache', type: 'enum', values: [32, 64, 128, 256, 512], default: 128 }
};

/** Public (read) view specs: what settings.get returns per key. */
function publicSpec(key) {
    const s = SETTINGS[key];
    if (s.secret) return { type: 'object', fields: { set: { type: 'bool' } } };
    if (key === 'parsers' || key === 'torrservers') {
        const fields = {};
        Object.keys(s.of.fields).forEach(f => {
            const fs = s.of.fields[f];
            if (fs.secret) fields[f + 'Set'] = { type: 'bool' };
            else fields[f] = fs;
        });
        return { type: 'array', max: s.max, of: { type: 'object', fields: fields } };
    }
    const out = Object.assign({}, s);
    delete out.group; delete out.default; delete out.secret; delete out.consent;
    return out;
}

const VALUES_SPEC = { type: 'object', fields: {} };
Object.keys(SETTINGS).forEach(k => { VALUES_SPEC.fields[k] = publicSpec(k); });
// vimConsent may be null
VALUES_SPEC.fields['playback.vimConsent'] = Object.assign({}, VALUES_SPEC.fields['playback.vimConsent'], { optional: true });

/** settings.set specs: every key optional; list secrets optional; vimConsent takes {version} or null. */
const SET_SPEC = { type: 'object', strict: true, fields: {} };
Object.keys(SETTINGS).forEach(k => {
    const s = Object.assign({}, SETTINGS[k], { optional: true });
    delete s.default;
    // {version: N} accepts agreement version N (Core stamps acceptedAt); {version: 0} revokes.
    // (null cannot be used: ipc_schema treats null as "absent".)
    if (k === 'playback.vimConsent') s.fields = { version: { type: 'int', min: 0, max: 1000 } };
    SET_SPEC.fields[k] = s;
});
// A login with ':' cannot be sent as HTTP Basic and the player refuses it. Checked on settings.set only:
// a rule in SETTINGS would drop the whole stored TorrServer list when an older config is loaded.
const TS_USER = /^[^:]*$/;
SET_SPEC.fields.torrservers.of = { type: 'object', fields: Object.assign({}, TORRSERVER_ITEM_FIELDS, {
    user: Object.assign({}, TORRSERVER_ITEM_FIELDS.user, { pattern: TS_USER, patternReason: 'login must not contain a colon' })
}) };

/** JSON-safe description for settings.schema (RegExp -> source string). */
function describe() {
    const plain = spec => {
        const o = {};
        Object.keys(spec).forEach(k => {
            const v = spec[k];
            if (v instanceof RegExp) o[k] = v.source;
            else if (k === 'fields') { o.fields = {}; Object.keys(v).forEach(f => { o.fields[f] = plain(v[f]); }); }
            else if (k === 'of') o.of = plain(v);
            else o[k] = v;
        });
        return o;
    };
    return Object.keys(SETTINGS).map(k => Object.assign({ key: k }, plain(SETTINGS[k])));
}

/** Default public view (what a fresh install's settings.get returns). */
function defaults() {
    const v = {};
    Object.keys(SETTINGS).forEach(k => {
        const s = SETTINGS[k];
        v[k] = s.secret ? { set: false } : JSON.parse(JSON.stringify(s.default));
    });
    return v;
}

/**
 * Rules that make "off" always succeed (ADR-0020: switching mode 3 off works at once, even while
 * moving). Applied to the merged values BEFORE crossCheck, by Core and by the fake.
 *   - no valid consent (revoked, null, or an old version) while drivingMode is 'videoForPassengers'
 *     and this set did not itself ask for that mode -> drivingMode 'pause';
 *   - drivingMode not 'videoForPassengers' or no valid consent, and this set did not itself ask
 *     for vimArmed -> vimArmed false.
 * A set that asks for mode 3 or vimArmed:true without the preconditions is refused by crossCheck.
 * @param {Object} merged full values after the set (mutated and returned)
 * @param {string[]} changed keys present in this settings.set
 */
function normalize(merged, changed) {
    const asked = k => (changed || []).indexOf(k) >= 0;
    const consent = merged['playback.vimConsent'];
    const consentOk = !!consent && consent.version === CONSENT_VERSION;
    if (!consentOk && merged['playback.drivingMode'] === 'videoForPassengers' && !asked('playback.drivingMode')) merged['playback.drivingMode'] = 'pause';
    if ((!consentOk || merged['playback.drivingMode'] !== 'videoForPassengers') && !asked('playback.vimArmed')) merged['playback.vimArmed'] = false;
    return merged;
}

/**
 * Semantic checks beyond the per-field specs (both Core and the fake run them; Core may add its own).
 * @param {Object} merged the full stored values after applying a set and normalize() (secrets included)
 * @returns {null|{code: 'bad_args'|'bad_state', field: string, reason: string}}
 */
function crossCheck(merged) {
    const ids = {};
    const dup = (list, name) => {
        for (let i = 0; i < list.length; i++) {
            const id = list[i].entryId;
            if (ids[name + id]) return { code: 'bad_args', field: name + '[' + i + '].entryId', reason: 'duplicate' };
            ids[name + id] = true;
        }
        return null;
    };
    const d = dup(merged.parsers || [], 'parsers') || dup(merged.torrservers || [], 'torrservers');
    if (d) return d;
    const ts = merged.torrservers || [];
    if (ts.length && ts.filter(t => t.primary).length !== 1) return { code: 'bad_args', field: 'torrservers', reason: 'exactly one primary' };
    const consent = merged['playback.vimConsent'];
    const consentOk = !!consent && consent.version === CONSENT_VERSION;
    if (merged['playback.drivingMode'] === 'videoForPassengers' && !consentOk) return { code: 'bad_state', field: 'playback.drivingMode', reason: 'consent required' };
    if (merged['playback.vimArmed'] && (!consentOk || merged['playback.drivingMode'] !== 'videoForPassengers')) return { code: 'bad_state', field: 'playback.vimArmed', reason: 'needs videoForPassengers and consent' };
    return null;
}

module.exports = {
    SETTINGS: SETTINGS, TS_USER: TS_USER, CONSENT_VERSION: CONSENT_VERSION, KEY_CHARS: KEY_CHARS,
    PARSER_ITEM_FIELDS: PARSER_ITEM_FIELDS, TORRSERVER_ITEM_FIELDS: TORRSERVER_ITEM_FIELDS,
    VALUES_SPEC: VALUES_SPEC, SET_SPEC: SET_SPEC, publicSpec: publicSpec, describe: describe,
    defaults: defaults, normalize: normalize, crossCheck: crossCheck
};
