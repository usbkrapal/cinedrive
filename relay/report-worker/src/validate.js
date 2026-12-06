// SPDX-License-Identifier: MIT
// Request schema v1 of the CINEDRIVE report relay (schema.md is the normative text; keep both in step).
// Strict at the top level and in `versions`, `error`, `logs`; bounded free-form JSON in `status`,
// `net`, `lastErrors`, `drive`. Pure functions, no I/O.

export const SCHEMA_VERSION = 1;
export const KIND = 'cinedrive-report';
export const MAX_BODY_BYTES = 65536;
export const ORIGINS = ['sources', 'player', 'settings', 'diagnostics'];
export const REPORT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const TOP_KEYS = ['schema', 'kind', 'reportId', 'createdAt', 'origin', 'versions', 'error', 'status', 'net',
    'lastErrors', 'drive', 'logs', 'truncated'];
const REQUIRED_TOP = ['schema', 'kind', 'reportId', 'createdAt', 'origin', 'versions', 'error', 'logs'];
const VERSION_KEYS = { app: 64, core: 64, player: 64, platform: 32, node: 32, openssl: 64 };
const ERROR_KEYS = { code: 64, cause: 200, message: 500, screen: 64, operation: 64, at: 40, title: 200 };
const LOG_LIMITS = { core: { lines: 250, chars: 1000 }, ui: { lines: 100, chars: 1000 } };
const FREE_FORM = ['status', 'net', 'lastErrors', 'drive'];
export const FREE_LIMITS = { depth: 6, nodes: 3000, string: 1000, array: 200, key: 64 };

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

class SchemaError extends Error {
    constructor(field, reason) { super(field + ': ' + reason); this.field = field; this.reason = reason; }
}
const fail = (field, reason) => { throw new SchemaError(field, reason); };

function str(v, field, max, nullable) {
    if (v === null && nullable) return;
    if (typeof v !== 'string') fail(field, nullable ? 'string_or_null' : 'string');
    if (v.length > max) fail(field, 'too_long');
}

function strictObject(v, field, spec, required) {
    if (!isObj(v)) fail(field, 'object');
    for (const k of Object.keys(v)) if (!own(spec, k)) fail(field + '.' + k, 'unknown_field');
    for (const k of required) if (!own(v, k)) fail(field + '.' + k, 'required');
    for (const k of Object.keys(v)) str(v[k], field + '.' + k, spec[k], required.indexOf(k) < 0);
}

function freeForm(v, field, depth, budget) {
    if (--budget.left < 0) fail(field, 'too_many_nodes');
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'number') { if (!Number.isFinite(v)) fail(field, 'number'); return; }
    if (typeof v === 'string') { if (v.length > FREE_LIMITS.string) fail(field, 'too_long'); return; }
    if (depth >= FREE_LIMITS.depth) fail(field, 'too_deep');
    if (Array.isArray(v)) {
        if (v.length > FREE_LIMITS.array) fail(field, 'too_many_items');
        v.forEach((x, i) => freeForm(x, field + '[' + i + ']', depth + 1, budget));
        return;
    }
    if (!isObj(v)) fail(field, 'json');
    for (const k of Object.keys(v)) {
        if (k.length > FREE_LIMITS.key) fail(field, 'key_too_long');
        freeForm(v[k], field + '.' + k, depth + 1, budget);
    }
}

/**
 * Checks a parsed request body against schema v1.
 * @returns {{ok: true} | {ok: false, field: string, reason: string}}
 */
export function validateReport(r) {
    try {
        if (!isObj(r)) fail('$', 'object');
        for (const k of Object.keys(r)) if (TOP_KEYS.indexOf(k) < 0) fail(k, 'unknown_field');
        for (const k of REQUIRED_TOP) if (!own(r, k)) fail(k, 'required');
        if (r.schema !== SCHEMA_VERSION) fail('schema', 'unsupported');
        if (r.kind !== KIND) fail('kind', 'unsupported');
        if (typeof r.reportId !== 'string' || !REPORT_ID_RE.test(r.reportId)) fail('reportId', 'format');
        str(r.createdAt, 'createdAt', 40, false);
        if (ORIGINS.indexOf(r.origin) < 0) fail('origin', 'enum');
        strictObject(r.versions, 'versions', VERSION_KEYS, ['core']);
        if (r.error !== null) strictObject(r.error, 'error', ERROR_KEYS, ['code']);
        if (r.error !== null && r.error.code === '') fail('error.code', 'empty');
        if (!isObj(r.logs)) fail('logs', 'object');
        for (const k of Object.keys(r.logs)) if (!own(LOG_LIMITS, k)) fail('logs.' + k, 'unknown_field');
        for (const k of Object.keys(LOG_LIMITS)) {
            if (!own(r.logs, k)) fail('logs.' + k, 'required');
            const lines = r.logs[k], lim = LOG_LIMITS[k];
            if (!Array.isArray(lines)) fail('logs.' + k, 'array');
            if (lines.length > lim.lines) fail('logs.' + k, 'too_many_items');
            lines.forEach((l, i) => str(l, 'logs.' + k + '[' + i + ']', lim.chars, false));
        }
        const budget = { left: FREE_LIMITS.nodes };
        for (const k of FREE_FORM) {
            if (!own(r, k) || r[k] === null) continue;
            if (!isObj(r[k])) fail(k, 'object_or_null');
            freeForm(r[k], k, 0, budget);
        }
        if (own(r, 'truncated') && typeof r.truncated !== 'boolean') fail('truncated', 'boolean');
        return { ok: true };
    } catch (e) {
        if (e instanceof SchemaError) return { ok: false, field: e.field, reason: e.reason };
        throw e;
    }
}

// Defence in depth: Core redacts before the user sees the preview; the relay removes what still looks
// like a credential or a torrent identifier before anything reaches Telegram. Order matters.
const SCRUB = [
    [/magnet:\?[^\s"'<>]*/gi, 'magnet:[REDACTED]'],
    [/\b(bot)?\d{5,12}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED]'],                 // Telegram bot token shape
    [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\/\s:@]+:[^\/\s@]+@/gi, '$1[REDACTED]@'],    // URL userinfo
    [/([?&;](?:api_?key|apikey|token|access_token|key|pass(?:word|key)?|secret|sig)=)[^&\s"'<>]*/gi, '$1[REDACTED]'],
    [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/g, '$1 [REDACTED]'],
    [/(urn:bt(?:ih|mh):)[^\s"'&<>]+/gi, '$1[REDACTED]'],                       // BEP 9 / BEP 52 exact topics
    // Hash-shaped runs; the boundaries are "not a letter or digit" so that '_' or '-' glued to a hash
    // (x_<hash>) do not protect it (\b would).
    [/(?<![0-9A-Za-z])[0-9a-f]{64}(?![0-9A-Za-z])/gi, '[REDACTED]'],          // v2 infohash, long keys
    [/(?<![0-9A-Za-z])[0-9a-f]{40}(?![0-9A-Za-z])/gi, '[REDACTED]'],          // v1 infohash
    [/(?<![0-9A-Za-z])[0-9a-f]{32}(?![0-9A-Za-z])/gi, '[REDACTED]'],          // TMDB v3 key shape
    [/(?<![0-9A-Za-z])[a-z2-7]{32}(?![0-9A-Za-z])/gi, '[REDACTED]']           // base32 infohash, any case
];

/** Returns [scrubbed string, number of replacements]. */
export function scrubString(s) {
    let n = 0, out = s;
    for (const pair of SCRUB) {
        out = out.replace(pair[0], function (m, g1) {
            n++;
            return pair[1].replace(/\$1/, () => (typeof g1 === 'string' ? g1 : ''));
        });
    }
    return [out, n];
}

// Fields whose strings are not scrubbed: identifiers and versions the relay itself checked.
const NO_SCRUB_TOP = ['schema', 'kind', 'reportId', 'createdAt', 'origin', 'versions', 'truncated'];

/** Deep copy of a valid report with every other string scrubbed. Returns {report, redactions}. */
export function scrubReport(r) {
    let count = 0;
    const walk = v => {
        if (typeof v === 'string') { const res = scrubString(v); count += res[1]; return res[0]; }
        if (Array.isArray(v)) return v.map(walk);
        if (isObj(v)) { const o = {}; for (const k of Object.keys(v)) o[k] = walk(v[k]); return o; }
        return v;
    };
    const out = {};
    for (const k of Object.keys(r)) out[k] = NO_SCRUB_TOP.indexOf(k) >= 0 ? r[k] : walk(r[k]);
    return { report: out, redactions: count };
}
