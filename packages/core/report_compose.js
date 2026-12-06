// SPDX-License-Identifier: MIT
'use strict';
// Error report composition and redaction (ADR-0028, docs/CORE_API.md §9.2).
//
//   composeReport(input) -> {payload, body, bytes, truncated, logLines, uiLines}
//     body: the exact UTF-8 JSON text that report.send POSTs to the relay (compact JSON). The user
//     sees this text in the preview before anything is sent.
//   scrubber(secrets, hosts) -> function(text) -> text   (the report's redaction for free text)
//   hostKind(hostname) -> 'lan' | 'ip' | 'name'
//   addressSummary(url) -> {scheme, host: 'lan'|'ip'|'name', port} | null
//
// What a report never contains (tests in packages/core/test/report.test.js):
// - API keys, passwords, logins, the TMDB key (built-in or stored), tokens, cookies: every secret
//   setting value and every login is masked as a literal wherever it appears, after the log
//   redactor (packages/log/redact.js) ran again over every line;
// - magnet links (whole), urn:btih / urn:btmh, info-hashes (64 / 40 hex, 32 base32, any case), URL
//   userinfo and queries; secrets also in their JSON-escaped, percent- and form-encoded forms, and
//   logins shorter than 3 characters as whole words;
// - addresses of the user's parsers and TorrServers: in `status.services` only scheme, host kind
//   (lan / ip / name) and port; in free text every URL becomes scheme://<kind>[:port]/… and the
//   configured host names, IPv4 and IPv6 addresses, and host names the text marks as hosts (DNS
//   errors, host= fields, redirects, name:port) become [lan] / [ip] / [host]. Only the official TMDB
//   hosts keep host and path (public, and useful to tell DNS from TLS problems);
// - library contents or watch history: only counts (diag.status). The title of the failing item
//   is kept when the UI passes it (the user sees it in the preview);
// - stream URLs, session or relay tokens: `status.player` is a whitelist of codes, flags and timings
//   (playerPart), and its strings also lose every hex run of 32 or more characters.
// Size: body <= MAX_BODY_BYTES; the oldest log lines go first (core log down to its newest 50 lines,
// UI log down to 20, then the rest) until it fits,
// and the preview reply (the body as a JSON string) stays under the IPC line limit.

const URL = require('url').URL;
const isIP = require('net').isIP;
const { redactString, MASK } = require('../log/redact');

// relay/report-worker/src/validate.js (schema.md): top-level keys, origins and limits must match
const REPORT_SCHEMA = 1;
const REPORT_KIND = 'cinedrive-report';
const ORIGINS = ['sources', 'player', 'settings', 'diagnostics'];
const FREE_DEPTH = 6;               // relay free-form parts (status, net, lastErrors, drive): depth 6
const FREE_STRING = 1000;           // ... and strings <= 1000 characters
const MAX_BODY_BYTES = 48 * 1024;
const CORE_LOG_LINES = 200;
const UI_LOG_LINES = 80;
const LOG_LINE_CHARS = 1000;
const UI_LINE_CHARS = 400;
const MIN_LITERAL = 3;              // shorter values are masked only as a whole word (MIN_WORD..MIN_LITERAL-1)
const MIN_WORD = 2;                 // a 1-character credential is not masked (it would hide every such letter/digit)
const KEEP_CORE = 50;               // trimmed last: the newest core lines and UI lines
const KEEP_UI = 20;

const OFFICIAL_HOST_RE = /(^|\.)(themoviedb\.org|tmdb\.org)$/i;

/** @param {string} h @returns {'lan'|'ip'|'name'} */
function hostKind(h) {
    const host = String(h || '').replace(/^\[|\]$/g, '').toLowerCase();
    const v = isIP(host);
    if (v === 4) {
        const p = host.split('.').map(Number);
        if (p[0] === 10 || p[0] === 127 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) ||
            (p[0] === 169 && p[1] === 254) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127)) return 'lan';
        return 'ip';
    }
    if (v === 6) return /^(::1$|fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:)/.test(host) ? 'lan' : 'ip';
    if (!host || host === 'localhost' || host.indexOf('.') < 0 || /\.(local|lan|home|internal|localdomain|home\.arpa)$/.test(host)) return 'lan';
    return 'name';
}

/** @param {string} url @returns {?{scheme: string, host: string, port: number}} */
function addressSummary(url) {
    let u;
    try { u = new URL(String(url)); } catch (e) { return null; }
    const scheme = u.protocol.replace(/:$/, '');
    const port = u.port ? Number(u.port) : scheme === 'https' ? 443 : scheme === 'http' ? 80 : 0;
    return { scheme: /^[a-z][a-z0-9+.-]{0,15}$/.test(scheme) ? scheme : 'other', host: hostKind(u.hostname), port: port };
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&'); }

/** JSON string escaping without the quotes (a value as it appears inside a JSON log line). */
function jsonEsc(s) { return JSON.stringify(s).slice(1, -1); }

/**
 * Every form a secret can take in a log line or a URL: as is, JSON-escaped once and twice (a JSON log
 * line inside another JSON string), percent-encoded (the regexes are case-insensitive, so %2f and %2F
 * both match) and form-encoded ('+' for a space).
 */
function secretForms(s) {
    const forms = [s, jsonEsc(s), jsonEsc(jsonEsc(s)), s.replace(/ /g, '+')];
    let enc = '';
    try { enc = encodeURIComponent(s); } catch (e) { enc = ''; }   // lone surrogates
    if (enc) {
        forms.push(enc, enc.replace(/%20/g, '+'));
        // encodeURIComponent leaves !'()* alone; strict encoders (and URLSearchParams) escape them
        const strict = enc.replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
        forms.push(strict, strict.replace(/%20/g, '+'));
    }
    return forms.filter((f, i) => f && forms.indexOf(f) === i);
}

/** Decodes \uXXXX escapes (a JSON writer may escape any character that way); control characters become a space. */
function unescapeU(t) {
    return t.replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => {
        const c = parseInt(h, 16);
        return c < 32 || c === 127 ? ' ' : String.fromCharCode(c);
    });
}

// hex hashes: not inside a longer hex run, but caught when glued to '_', '-' or non-hex letters
const HEX_HASH_RE = /(^|[^0-9a-f])([0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/gi;
// base32 hashes: only as a whole token (letters around would make any long word a "hash")
const B32_HASH_RE = /(^|[^0-9A-Za-z])([a-z2-7]{32})(?![0-9A-Za-z])/gi;
// IPv6 candidates: hex groups with ':' (at least two colons), optionally in brackets with a port
const V6_RE = /(^|[^0-9A-Za-z:.\[])(\[)?((?:[0-9a-f]{0,4}:){2,8}[0-9a-f]{0,4})(\])?(?::(\d{1,5}))?(?![0-9A-Za-z.:])/gi;
// a dotted host name where the text says it is one (DNS errors, host fields, redirects) or with a port
const HOSTCTX_RE = /((?:ENOTFOUND|EAI_AGAIN|ESERVFAIL|ENODATA|ECONNREFUSED|getaddrinfo|resolve|lookup|hostname|host|servername|redirect(?:ed)?(?: to)?|location)["']?\s*[:=]?\s*["']?)([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?![a-z0-9-]*\.?[a-z0-9])/gi;
const HOSTPORT_RE = /(^|[^0-9A-Za-z.@\/\[-])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z][a-z0-9-]{1,62}):(\d{1,5})(?![0-9])/gi;

/** '[lan]' / '[ip]' / '[host]' for a host name or address. */
function kindTag(h) { const k = hostKind(h); return '[' + (k === 'name' ? 'host' : k) + ']'; }

/** Bare IPv6 addresses (with or without brackets and port) → [kind][:port]. */
function maskV6(t) {
    return t.replace(V6_RE, (all, pre, ob, addr, cb, port) => {
        if (!!ob !== !!cb) {
            // unbalanced bracket: only the plain address form
            if (ob) return all;
        }
        let a = addr, p = port || '';
        if (isIP(a) !== 6 && !ob && !p) {
            // "2001:db8::5:9117": the last group may be a port
            const m = a.match(/^(.*):(\d{1,5})$/);
            if (m && isIP(m[1]) === 6) { a = m[1]; p = m[2]; }
        }
        if (isIP(a) !== 6) return all;
        return pre + kindTag(a) + (p ? ':' + p : '');
    });
}

/**
 * @param {string[]} secrets literal secret values (keys, passwords, logins): masked everywhere
 * @param {string[]} hosts configured host names / addresses: replaced by their kind
 * @returns {function(*): string}
 */
function scrubber(secrets, hosts) {
    const lits = [];
    const words = [];
    (secrets || []).forEach(v => {
        const raw = typeof v === 'string' ? v : '';
        [raw, raw.trim()].forEach(s => {
            if (s.length >= MIN_LITERAL) {
                secretForms(s).forEach(f => {
                    if (!lits.some(l => l.v.toLowerCase() === f.toLowerCase())) lits.push({ v: f, re: new RegExp(escapeRe(f), 'gi'), to: MASK });
                });
            } else if (s.length >= MIN_WORD) {
                // short logins ("ab"): only as a whole word, or they would cut up ordinary words
                secretForms(s).forEach(f => {
                    if (!words.some(w => w.v.toLowerCase() === f.toLowerCase())) {
                        words.push({ v: f, re: new RegExp('(^|[^0-9A-Za-z])' + escapeRe(f) + '(?![0-9A-Za-z])', 'gi') });
                    }
                });
            }
        });
    });
    (hosts || []).forEach(h => {
        const s = typeof h === 'string' ? h.replace(/^\[|\]$/g, '').trim() : '';
        if (s.length >= MIN_LITERAL && !OFFICIAL_HOST_RE.test(s)) lits.push({ v: s, re: new RegExp(escapeRe(s), 'gi'), to: '[' + (hostKind(s) === 'name' ? 'host' : hostKind(s)) + ']' });
    });
    lits.sort((a, b) => b.v.length - a.v.length);
    function maskLits(t) {
        for (let i = 0; i < lits.length; i++) { lits[i].re.lastIndex = 0; t = t.replace(lits[i].re, lits[i].to); }
        for (let i = 0; i < words.length; i++) { words[i].re.lastIndex = 0; t = t.replace(words[i].re, (m, pre) => pre + MASK); }
        return t;
    }
    return function scrub(text) {
        let t = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text);
        // control characters out (the IPC string check refuses them; JSON keeps DEL unescaped)
        t = t.replace(/[\u0000-\u001f\u007f]/g, ' ');
        // \uXXXX escapes decoded, so a secret written that way is seen in its plain form
        t = unescapeU(t);
        // literals first: a secret in a URL path or in free text that no rule recognises
        t = maskLits(t);
        t = redactString(t);
        t = t.replace(/\bmagnet:\?\S*/gi, 'magnet:?' + MASK);
        t = t.replace(/\bmagnet(?::|%3A)(?:\?|%3F)\S*/gi, 'magnet:?' + MASK);
        t = t.replace(/(urn(?::|%3A)bt(?:ih|mh)(?::|%3A))[^\s"'&<>]+/gi, '$1' + MASK);
        // URLs: official TMDB hosts keep host + path; every other host is reduced to its kind
        t = t.replace(/\b([a-z][a-z0-9+.-]{1,15}):\/\/(\[(?:lan|ip|host)\]|\[[0-9a-fA-F:.]+\]|[^\s"'<>\/?#:@\[\]]+)(?::(\d{1,5}))?([^\s"'<>]*)/gi, (all, scheme, host, port, rest) => {
            if (OFFICIAL_HOST_RE.test(host)) return all;
            if (/^\[(lan|ip|host)\]$/.test(host)) return scheme + '://' + host + (port ? ':' + port : '') + (rest && rest !== '/' ? '/…' : '');
            return scheme + '://[' + hostKind(host) + ']' + (port ? ':' + port : '') + (rest && rest !== '/' ? '/…' : '');
        });
        // bare IPv6 addresses ("connect ECONNREFUSED 2001:db8::5:9117", "[2001:db8::5]:9117")
        t = maskV6(t);
        // host names the text marks as hosts (DNS errors, host fields, redirects) or that carry a port
        t = t.replace(HOSTCTX_RE, (all, pre, host) => (OFFICIAL_HOST_RE.test(host) ? all : pre + kindTag(host)));
        t = t.replace(HOSTPORT_RE, (all, pre, host, port) => (OFFICIAL_HOST_RE.test(host) ? all : pre + kindTag(host) + ':' + port));
        // bare IPv4 addresses (error messages: "connect ECONNREFUSED 10.0.0.1:9117")
        t = t.replace(/(^|[^0-9A-Za-z.])((?:\d{1,3}\.){3}\d{1,3})(?![0-9A-Za-z.]*[0-9A-Za-z])/g, (all, pre, ip) => pre + '[' + hostKind(ip) + ']');
        // info-hashes: 64 hex (v2), 40 hex (v1) or 32 base32 characters, in any case, also when glued to
        // '_' or '-' (no \b: '_' is a word character)
        t = t.replace(HEX_HASH_RE, (all, pre) => pre + '[HASH]').replace(B32_HASH_RE, (all, pre) => pre + '[HASH]');
        // a second pass: a URL rewrite above never re-introduces a secret, but a host literal may
        // have hidden part of a secret from the first pass
        return maskLits(t);
    };
}

/** at most n characters, '…' included */
function cut(s, n) { return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s; }

function iso(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0 || ms > 8640000000000000) return null;
    return new Date(ms).toISOString();
}

/** Every value that must never appear in a report: secrets and logins from settings. */
function settingsSecrets(settings) {
    const out = [];
    const push = v => { if (typeof v === 'string' && v) out.push(v); };
    try {
        push(settings.value('tmdb.key'));
        push(typeof settings.tmdbKey === 'function' ? settings.tmdbKey() : '');
        (settings.parsers() || []).forEach(p => { push(p.apiKey); });
        (settings.torrservers() || []).forEach(t => { push(t.password); push(t.user); });
    } catch (e) { /* a broken settings object gives no secrets to mask: the log redactor still runs */ }
    return out;
}

/** Host names and addresses of the user's servers (masked in free text). */
function settingsHosts(settings) {
    const out = [];
    const add = url => { try { const u = new URL(String(url)); if (u.hostname) out.push(u.hostname); if (u.host && u.host !== u.hostname) out.push(u.host); } catch (e) { /* not a URL */ } };
    try {
        (settings.parsers() || []).forEach(p => add(p.url));
        (settings.torrservers() || []).forEach(t => add(t.url));
        add(settings.value('tmdb.apiBase'));
        add(settings.value('tmdb.imageBase'));
    } catch (e) { /* none */ }
    return out;
}

/** Non-secret scalar settings (bool / enum / int values) plus "custom" markers for base URLs. */
function settingsOptions(settings, specs) {
    const out = {};
    Object.keys(specs || {}).forEach(k => {
        const s = specs[k];
        if (!s || s.secret || s.consent) return;
        let v;
        try { v = settings.value(k); } catch (e) { return; }
        if (s.type === 'bool' || s.type === 'enum' || s.type === 'int') {
            if (typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && v.length <= 32)) out[k] = v;
        } else if (s.type === 'url') out[k] = v ? 'custom' : 'default';
    });
    return out;
}

function services(settings) {
    const parsers = [], torrservers = [];
    try {
        (settings.parsers() || []).forEach(p => {
            const a = addressSummary(p.url) || { scheme: 'other', host: 'name', port: 0 };
            parsers.push({ type: String(p.type || ''), enabled: !!p.enabled, scheme: a.scheme, host: a.host, port: a.port, apiKeySet: !!p.apiKey });
        });
        (settings.torrservers() || []).forEach(t => {
            const a = addressSummary(t.url) || { scheme: 'other', host: 'name', port: 0 };
            torrservers.push({ primary: !!t.primary, scheme: a.scheme, host: a.host, port: a.port, authSet: !!(t.user || t.password) });
        });
    } catch (e) { /* settings unreadable: empty lists */ }
    return { parsers: parsers, torrservers: torrservers };
}

/** The error being reported (relay schema: strict keys, strings or null), scrubbed; null when none. */
function errorPart(err, scrub, now) {
    if (!err || typeof err !== 'object') return null;
    const str = (v, n) => (typeof v === 'string' && v ? cut(scrub(v), n) : null);
    let message = str(err.message, 400);
    const detail = str(err.detail, 90);
    if (detail) message = (message ? message + ' ' : '') + '[' + detail + ']';
    return {
        code: str(err.code, 64) || 'unknown',
        cause: str(err.cause, 200),
        message: message,
        screen: str(err.screen, 64),
        operation: str(err.op, 64),
        at: iso(typeof err.at === 'number' ? err.at : now),
        title: str(err.title, 200)
    };
}

/** JSON-safe copy with every string (and key) scrubbed; bounded like the relay's free-form parts. */
function scrubDeep(v, scrub, depth) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return cut(scrub(v), FREE_STRING);
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'boolean') return v;
    if (depth >= FREE_DEPTH - 1 || typeof v !== 'object') return null;
    if (Array.isArray(v)) return v.slice(0, 50).map(x => scrubDeep(x, scrub, depth + 1));
    const out = {};
    Object.keys(v).slice(0, 100).forEach(k => { out[cut(scrub(k), 60)] = scrubDeep(v[k], scrub, depth + 1); });
    return out;
}

// token-shaped text (session tokens: 32 hex, relay tokens: 64 hex) inside a player code or reason
const HEX_TOKEN_RE = /[0-9a-f]{32,}/gi;

/**
 * `status.player`: what the player and the last playback.prepare said (diag.status.player, CORE_API §12).
 * Whitelisted fields only, strings scrubbed and short. lastPrepare / lastPlayerError are null when there
 * was none since Core started; hw is null until the player's hello was seen. decoder, degraded and
 * degradedReason (player-ctl `status`) are included only when the caller has them.
 * @param {Object} dp diag.status.player @param {Object} info playback.info() @param {function(*): string} scrub
 */
function playerPart(dp, info, scrub) {
    const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
    const p = obj(dp) || {};
    const str = (v, n) => (typeof v === 'string' && v ? cut(scrub(v).replace(HEX_TOKEN_RE, MASK), n) : null);
    const num = v => (typeof v === 'number' && isFinite(v) && v >= 0 ? Math.floor(v) : null);
    const putStr = (o, k, v, n) => { const s = str(v, n); if (s) o[k] = s; };
    const out = { ctl: str(p.ctl, 16) || str(info.ctl, 16) || 'unknown', hevc: !!info.hevc, hw: null, lastPrepare: null, lastPlayerError: null };
    const hw = obj(p.hw), lp = obj(p.lastPrepare), le = obj(p.lastPlayerError);
    if (hw) {
        out.hw = { ok: hw.ok === true };
        putStr(out.hw, 'reason', hw.reason, 64);
        ['api', 'h264', 'hevc'].forEach(k => putStr(out.hw, k, hw[k], 16));
        if (num(hw.openTimeouts) !== null) out.hw.openTimeouts = num(hw.openTimeouts);
    }
    putStr(out, 'decoder', p.decoder, 16);
    if (typeof p.degraded === 'boolean') out.degraded = p.degraded;
    putStr(out, 'degradedReason', p.degradedReason, 64);
    if (lp) {
        const o = out.lastPrepare = { stage: str(lp.stage, 16), code: str(lp.code, 64), cause: str(lp.cause, 64), ms: num(lp.ms), at: iso(lp.at), relay: lp.relay === true, retried: lp.retried === true };
        putStr(o, 'preload', lp.preload, 16);
        putStr(o, 'tail', lp.tail, 16);
        o.stages = (Array.isArray(lp.stages) ? lp.stages : []).filter(obj).slice(0, 8).map(s => ({ name: str(s.name, 16), ms: num(s.ms) }));
    }
    if (le) out.lastPlayerError = { code: str(le.code, 64), op: str(le.op, 32), at: iso(le.at) };
    return out;
}

function byteLen(s) { return Buffer.byteLength(s, 'utf8'); }

/**
 * Builds the relay request body (relay/report-worker/schema.md, schema 1).
 * @param {{reportId: string, kind: 'error'|'manual', origin?: string, error?: Object, app?: Object,
 *          uiLog?: string[], version: string, api: string, proto: number, now: number, diag: Object,
 *          settings: Object, settingSpecs?: Object, logLines?: string[], player?: Object,
 *          relay: 'configured'|'none', secrets?: string[], maxBodyBytes?: number, maxEncodedBytes?: number}} input
 */
function composeReport(input) {
    const now = input.now;
    const settings = input.settings;
    const scrub = scrubber(settingsSecrets(settings).concat(input.secrets || []), settingsHosts(settings));
    const app = input.app && typeof input.app === 'object' ? input.app : {};
    const appText = (v, n) => (typeof v === 'string' && v ? cut(scrub(v), n) : null);
    const d = input.diag || {};
    const player = input.player || {};
    const net = d.net && typeof d.net === 'object' ? Object.assign({}, d.net) : null;
    const lastErrors = net && net.errors ? net.errors : null;
    if (net) delete net.errors;
    const status = {
        reportKind: input.kind === 'error' ? 'error' : 'manual',
        api: String(input.api || ''), proto: input.proto | 0,
        ok: !!d.ok, uptimeS: d.uptimeS | 0, arch: process.arch,
        settings: d.settings || null,
        options: settingsOptions(settings, input.settingSpecs),
        services: services(settings),
        storage: d.storage || null,
        cache: d.cache || null,
        player: playerPart(d.player, player, scrub),
        reportRelay: input.relay === 'configured' ? 'configured' : 'none'
    };
    const coreLines = (input.logLines || []).slice(-CORE_LOG_LINES).map(l => cut(scrub(l), LOG_LINE_CHARS));
    const uiLines = (Array.isArray(input.uiLog) ? input.uiLog : []).slice(-UI_LOG_LINES).map(l => cut(scrub(l), UI_LINE_CHARS));
    const payload = {
        schema: REPORT_SCHEMA,
        kind: REPORT_KIND,
        reportId: input.reportId,
        createdAt: iso(now),
        origin: ORIGINS.indexOf(input.origin) >= 0 ? input.origin : 'diagnostics',
        versions: {
            app: appText(app.version, 64), core: cut(String(input.version || '0'), 64) || '0', player: appText(player.version, 64),
            platform: d.platform ? cut(String(d.platform), 32) : null,
            node: cut(String((d.runtime && d.runtime.node) || process.version), 32),
            openssl: cut(String((d.runtime && d.runtime.openssl) || (process.versions && process.versions.openssl) || ''), 64) || null
        },
        error: input.kind === 'error' ? errorPart(input.error || {}, scrub, now) : errorPart(input.error, scrub, now),
        // the diag parts carry no URLs or secrets at their source (diag.status); every string in them
        // is scrubbed once more anyway (value by value: redactString cuts long text)
        status: scrubDeep(status, scrub, 0),
        net: scrubDeep(net, scrub, 0),
        lastErrors: scrubDeep(lastErrors, scrub, 0),
        drive: scrubDeep({ park: appText(app.park, 16) || 'unknown', drivingMode: appText(app.drivingMode, 32), screen: appText(app.screen, 64) }, scrub, 0),
        logs: { core: coreLines, ui: uiLines },
        truncated: false
    };
    const logs = payload.logs;
    const maxBody = input.maxBodyBytes || MAX_BODY_BYTES;
    const maxEnc = input.maxEncodedBytes || 0;
    let body = JSON.stringify(payload);
    let truncated = false;
    const fits = b => byteLen(b) <= maxBody && (!maxEnc || byteLen(JSON.stringify(b)) <= maxEnc);
    let guard = 0;
    while (!fits(body) && guard++ < 1000) {
        truncated = true;
        payload.truncated = true;
        const over = Math.max(byteLen(body) - maxBody, maxEnc ? byteLen(JSON.stringify(body)) - maxEnc : 0, 1);
        // order: core log down to its newest KEEP_CORE lines, UI log down to KEEP_UI, then the rest
        const list = logs.core.length > KEEP_CORE ? logs.core : logs.ui.length > KEEP_UI ? logs.ui
            : logs.core.length ? logs.core : logs.ui.length ? logs.ui : null;
        if (!list) {
            // nothing left to drop: cut the free-form parts (never happens with sane inputs)
            payload.status = { cut: true }; payload.net = null; payload.lastErrors = null;
            if (payload.error) payload.error.message = null;
            body = JSON.stringify(payload);
            break;
        }
        const floor = list === logs.core ? (logs.core.length > KEEP_CORE ? KEEP_CORE : 0) : (logs.ui.length > KEEP_UI ? KEEP_UI : 0);
        let freed = 0;
        while (list.length > floor && freed < over) freed += byteLen(JSON.stringify(list.shift())) + 1;
        body = JSON.stringify(payload);
    }
    return { payload: payload, body: body, bytes: byteLen(body), truncated: truncated, logLines: logs.core.length, uiLines: logs.ui.length };
}

module.exports = {
    composeReport: composeReport, scrubber: scrubber, hostKind: hostKind, addressSummary: addressSummary,
    settingsSecrets: settingsSecrets, settingsHosts: settingsHosts,
    REPORT_SCHEMA: REPORT_SCHEMA, REPORT_KIND: REPORT_KIND, ORIGINS: ORIGINS, MAX_BODY_BYTES: MAX_BODY_BYTES, CORE_LOG_LINES: CORE_LOG_LINES, UI_LOG_LINES: UI_LOG_LINES
};
