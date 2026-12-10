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
// - API keys, passwords, logins, the TMDB key (built-in or stored), tokens, cookies: the log redactor
//   (packages/log/redact.js) runs again over every line, and every secret setting value and login is
//   masked as a literal. Values of STRONG_MIN (8) or more characters, or with unusual symbols, and the
//   pair login:password (plain and base64) are masked wherever they appear. Shorter ones ("weak") are
//   masked only where they can be the credential, or they would cut up ordinary words and show the
//   login by what is left:
//     free text (errors, notes, unknown log fields): whole words;
//     our own text (UI log lines, stacks, the message on screen): whole words, but OWN_WORDS and
//       numbers under 5 digits only next to user/login/password... or in user:pass@;
//     a Core log line's `msg` (constants in our code): the same, and any value of letters only counts
//       as one of our words;
//     JSON keys, fixed code/enum fields, the title, `sound:` / `snd` lines (SOUND_RE): never;
// - magnet links (whole), urn:btih / urn:btmh, info-hashes (64 / 40 hex, 32 base32, any case), URL
//   userinfo and queries; secrets also in their JSON-escaped, percent- and form-encoded forms;
// - addresses of the user's parsers and TorrServers: in `status.services` only scheme, host kind
//   (lan / ip / name) and port; in free text every URL becomes scheme://<kind>[:port]/… and the
//   configured host names, IPv4 and IPv6 addresses, and host names the text marks as hosts (DNS
//   errors, host= fields, redirects, name:port) become [lan] / [ip] / [host]. Only the official TMDB
//   hosts keep host and path (public, and useful to tell DNS from TLS problems);
// - library contents or watch history: only counts (diag.status). The title of the failing item
//   is kept when the UI passes it (the user sees it in the preview);
// - stream URLs, session or relay tokens: `status.player` is a whitelist of codes, flags and timings
//   (playerPart), and its strings also lose every hex run of 32 or more characters. `status.relay`
//   (ADR-0034: relay process, TLS protocol/cipher, gaps, loop stalls) is a whitelist too (relayPart).
// Size: body <= MAX_BODY_BYTES; the oldest log lines go first (core log down to its newest 50 lines,
// UI log down to 20 or to the sound summary, then the rest) until it fits,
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
const MIN_LITERAL = 3;              // shortest configured host[:port] masked everywhere
const STRONG_MIN = 8;               // secrets this long are masked everywhere, shorter ones see "weak" above
const MIN_WORD = 2;                 // a 1-character credential is not masked (it would hide every such letter/digit)
const KEEP_CORE = 50;               // trimmed last: the newest core lines and UI lines
const KEEP_UI = 20;                 // ... or the whole sound summary at the end of the UI log (up to 2 x 13 lines)

// words of our own log texts and ids that a short login or a one-label host name can also be
const OWN_WORDS = {};
('about active after again aside at aac app api apps audio auto back bad beside build busy cache canceled car cdn cinema cinedrive ' +
 'claims close closed code cold connect connected connection core ctl dir dns done down drive driving drop dropped emu error exit expired ' +
 'failed file files film focus for frame from front gate get h264 height hevc hid hmi home host http https image images in info init input ' +
 'ipc is jackett jacred js keeps kept key keys kit knob lan last lease light link list listener live local localhost lock log ' +
 'magnet main media message mgu midnight mode module movie ms net network new next no node not null object of off ok old on onpress ' +
 'open opened our out packages park parked parser path pause picture pictures platform play player playfile playing pressed prepare process progress prowlarr ready ' +
 'refresh relay render renderd renderer reply report resume retry root route run running safe save scan scene scr screen search seek server session ' +
 'setting settings showing socket sock sound source sources start started state status stop stopped store stream stuck the theme tick time timeout timer tls tmdb to ' +
 'torrent torrents torrserver touch touched true tv type ui undefined unknown update upstream us user video view was watch with without ' + 'clock cut far gap given len rot start sync ticks until up').split(' ').forEach(w => { OWN_WORDS[w] = true; });
// log fields that hold a fixed code, name or version from our own code (only when the value looks like one)
const CODE_FIELDS = {};
('t lvl name api builtin cause cmd code collection ev field from kind keys method migratedFrom node openssl op origin platform ' +
 'preload providers reason recovered result setting signal snapshot source stage status tail to version what why').split(' ').forEach(w => { CODE_FIELDS[w] = true; });
const CODE_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;
// the UI's sound summary (media_audio_bridge summaryLines): a closed grammar without free text
const SOUND_RE = /^(?:\d\d:\d\d:\d\d [A-Z] )?(?:sound: state=|snd a-\d+ \w+ len=)[A-Za-z0-9_ =:,.\/%+\u2026?()-]*$/;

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

// letters and digits (Latin, Cyrillic): a weak literal must not touch one on either side
const W = '0-9A-Za-z\\u00c0-\\u024f\\u0400-\\u052f';
const EDGE_RE = new RegExp('[' + W + ']');
// characters that ordinary words, versions and codes do not have: such a short secret is masked everywhere
const ODD_RE = new RegExp('[^' + W + '\\s._:/=,()+-]');

/**
 * A literal masked only as a whole word. `word`: anywhere; `auth`: only in a position of a credential
 * (isHost: of a host name). $1 is the text before it. An escape before it (%20, \n) is a border too.
 */
function weakLiteral(v, to, isHost) {
    const e = escapeRe(v);
    const pre = EDGE_RE.test(v[0]) ? '(^|[^' + W + ']|%[0-9A-Fa-f]{2}|\\\\[nrt])' : '()';
    const post = EDGE_RE.test(v[v.length - 1]) ? '(?![' + W + '])' : '';
    const auth = isHost
        ? ['(\\/\\/|(?:ENOTFOUND|EAI_AGAIN|ESERVFAIL|ENODATA|ECONNREFUSED|getaddrinfo|hostname|host)["\'\\s:=]{1,4})' + e + post, pre + e + '(?=:\\d)']
        : ['((?:user|username|login|account|password|passwd|pass|pwd)(?:["\']?\\s*[:=]\\s*["\']?|\\s+["\']?)|(?:auth|credentials?|key|token)["\']?\\s*[:=]\\s*["\']?)' + e + post,
            pre + e + '(?=@)', '(\\/\\/)' + e + '(?=:)'];
    return {
        v: v, to: to, own: OWN_WORDS[v.toLowerCase()] === true || /^\d{1,4}$/.test(v), letters: !/[^A-Za-z]/.test(v),
        word: new RegExp(pre + e + post, 'gi'), auth: auth.map(x => new RegExp(x, 'gi'))
    };
}

/**
 * The report's redaction. scrub(text) is for free text; the other modes differ only in where weak
 * literals are masked (see the top of this file):
 *   scrub.strong(text)  nowhere (JSON keys, the title)      scrub.own(text)   our own text
 *   scrub.code(value)   strong for a code-like value, else own
 *   scrub.line(line)    one Core log line (JSON, parsed field by field)      scrub.ui(line)  one UI log line
 * @param {string[]} secrets literal secret values (keys, passwords, logins)
 * @param {string[]} hosts configured host names / addresses: replaced by their kind
 * @returns {function(*): string}
 */
function scrubber(secrets, hosts) {
    const lits = [];
    const weak = [];
    const addLit = (f, to) => { if (!lits.some(l => l.v.toLowerCase() === f.toLowerCase())) lits.push({ v: f, re: new RegExp(escapeRe(f), 'gi'), to: to }); };
    const addWeak = (f, to, isHost) => { if (!weak.some(l => l.v.toLowerCase() === f.toLowerCase())) weak.push(weakLiteral(f, to, isHost)); };
    (secrets || []).forEach(v => {
        const raw = typeof v === 'string' ? v : '';
        const s = raw.trim();
        if (s.length >= STRONG_MIN || (s.length >= 4 && ODD_RE.test(s))) [raw, s].forEach(x => secretForms(x).forEach(f => addLit(f, MASK)));
        else if (s.length >= MIN_WORD) secretForms(s).forEach(f => addWeak(f, MASK, false));
    });
    (hosts || []).forEach(h => {
        const s = typeof h === 'string' ? h.replace(/^\[|\]$/g, '').trim() : '';
        if (OFFICIAL_HOST_RE.test(s)) return;
        // a one-label name ("nas", "torrserver") can be part of ordinary words and of our own keys
        if (/^[^.:]{2,}$/.test(s)) addWeak(s, kindTag(s), true);
        else if (s.length >= MIN_LITERAL) addLit(s, kindTag(s));
    });
    lits.sort((a, b) => b.v.length - a.v.length);
    weak.sort((a, b) => b.v.length - a.v.length);
    function maskLits(t) {
        for (let i = 0; i < lits.length; i++) t = t.replace(lits[i].re, lits[i].to);
        return t;
    }
    /** mode: 'free' whole words; 'own' whole words except our own; 'msg' also except letters only */
    function maskWeak(t, mode) {
        weak.forEach(l => {
            const res = (mode !== 'free' && l.own) || (mode === 'msg' && l.letters) ? l.auth : [l.word];
            res.forEach(re => { t = t.replace(re, (m, pre) => pre + l.to); });
        });
        return t;
    }
    function strong(text) {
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
    }
    // strong literals go first, so that a weak one inside them does not break them up
    const withWeak = (text, mode) => {
        const t = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text);
        return maskWeak(strong(maskWeak(maskLits(unescapeU(t)), mode)), mode);
    };
    /** the weak literals in one parsed log field; `key` is the field name ('' inside an unknown one) */
    function walkField(v, key) {
        if (typeof v === 'string') {
            if (CODE_FIELDS[key] === true && CODE_RE.test(v)) return v;
            return maskWeak(maskLits(unescapeU(v)), key === 'msg' ? 'msg' : key === 'stack' ? 'own' : 'free');
        }
        // a longer number that is exactly a configured value (a numeric password)
        if (typeof v === 'number') return weak.some(l => l.v.length >= 5 && l.v === String(v)) ? MASK : v;
        if (Array.isArray(v)) return v.map(x => walkField(x, key));
        if (v && typeof v === 'object') {
            const out = {};
            Object.keys(v).forEach(k => { out[k] = walkField(v[k], k); });
            return out;
        }
        return v;
    }
    const scrub = text => withWeak(text, 'free');
    scrub.strong = strong;
    scrub.own = text => withWeak(text, 'own');
    scrub.code = v => (CODE_RE.test(String(v)) ? strong(v) : scrub.own(v));
    scrub.line = line => {
        let doc = null;
        if (weak.length && typeof line === 'string' && line[0] === '{') { try { doc = JSON.parse(line); } catch (e) { doc = null; } }
        if (doc) return strong(JSON.stringify(walkField(doc, '')));
        // a line cut by the log ring is no JSON any more: our own words and keys stay
        return /^\{"t":"/.test(String(line)) ? scrub.own(line) : scrub(line);
    };
    scrub.ui = line => (SOUND_RE.test(String(line)) ? strong(line) : scrub.own(line));
    return scrub;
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
        (settings.torrservers() || []).forEach(t => {
            push(t.password); push(t.user);
            // the pair as in a URL or a Basic header: long enough to be masked everywhere
            if (t.user && t.password) { const pair = t.user + ':' + t.password; push(pair); push(Buffer.from(pair, 'utf8').toString('base64')); }
        });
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
    } catch (e) { /* none */ }
    return out;
}

/** Non-secret scalar settings (bool / enum / int values). */
function settingsOptions(settings, specs) {
    const out = {};
    Object.keys(specs || {}).forEach(k => {
        const s = specs[k];
        if (!s || s.secret || s.consent) return;
        let v;
        try { v = settings.value(k); } catch (e) { return; }
        if (s.type === 'bool' || s.type === 'enum' || s.type === 'int') {
            if (typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && v.length <= 32)) out[k] = v;
        }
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
    const str = (v, n, f) => (typeof v === 'string' && v ? cut((f || scrub.code)(v), n) : null);
    let message = str(err.message, 400, scrub.own);
    // detail and cause can be an exception's text, so one word may be a short password or a host; errno names stay
    const detail = str(err.detail, 90, scrub.own);
    if (detail) message = (message ? message + ' ' : '') + '[' + detail + ']';
    return {
        code: str(err.code, 64) || 'unknown',
        cause: str(err.cause, 200, /^E[A-Z_]{4,}$/.test(err.cause) ? scrub.code : scrub.own),
        message: message,
        screen: str(err.screen, 64),
        operation: str(err.op, 64),
        at: iso(typeof err.at === 'number' ? err.at : now),
        title: str(err.title, 200, scrub.strong)          // catalogue text
    };
}

/** JSON-safe copy of a part Core built from codes, with every string (and key) scrubbed; bounded like the relay's free-form parts. */
function scrubDeep(v, scrub, depth) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return cut(scrub.code(v), FREE_STRING);
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'boolean') return v;
    if (depth >= FREE_DEPTH - 1 || typeof v !== 'object') return null;
    if (Array.isArray(v)) return v.slice(0, 50).map(x => scrubDeep(x, scrub, depth + 1));
    const out = {};
    Object.keys(v).slice(0, 100).forEach(k => { out[cut(scrub.strong(k), 60)] = scrubDeep(v[k], scrub, depth + 1); });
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
    const str = (v, n) => (typeof v === 'string' && v ? cut(scrub.code(v).replace(HEX_TOKEN_RE, MASK), n) : null);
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

/**
 * `status.relay` (1.4, ADR-0034): where the https relay runs, the last relay's TLS facts and pacing, and
 * event-loop stalls (Core, relay process) and slow progress saves. Copied field by field from
 * diag.status.relay: codes, counts and timings only, never a URL, token or header.
 */
function relayPart(r) {
    if (!r || typeof r !== 'object') return null;
    const n = v => (typeof v === 'number' && isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    const code = (v, re) => (typeof v === 'string' && re.test(v) ? v : null);
    const stalls = s => {
        const o = { count: n(s && s.count), maxMs: n(s && s.maxMs) };
        if (s && s.lastMs > 0) { o.lastMs = n(s.lastMs); o.lastAgoS = n(s.lastAgoS); }
        return o;
    };
    const out = { mode: r.mode === 'child' ? 'child' : 'core', restarts: n(r.restarts), relays: n(r.relays), tls12: r.tls12 === true,
        loop: stalls(r.loop), relayLoop: stalls(r.relayLoop), slowSaves: { count: n(r.slowSaves && r.slowSaves.count), maxMs: n(r.slowSaves && r.slowSaves.maxMs) } };
    const why = code(r.why, /^[a-z_]{1,24}$/);
    if (why) out.why = why;
    if (r.rssMB > 0) out.rssMB = n(r.rssMB);
    const l = r.last;
    if (l && typeof l === 'object') {
        out.last = { result: code(l.result, /^[a-z_]{1,24}$/) || 'error', status: n(l.status), bytes: n(l.bytes), ms: n(l.ms), maxGapMs: n(l.maxGapMs),
            kbps: n(l.kbps), tls: code(l.tls, /^[A-Za-z0-9.]{1,16}$/), cipher: code(l.cipher, /^[A-Za-z0-9_-]{1,64}$/), resumed: l.resumed === true, agoS: n(l.agoS) };
    }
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
    const appText = (v, n) => (typeof v === 'string' && v ? cut(scrub.code(v), n) : null);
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
        relay: relayPart(d.relay),
        reportRelay: input.relay === 'configured' ? 'configured' : 'none'
    };
    const coreLines = (input.logLines || []).slice(-CORE_LOG_LINES).map(l => cut(scrub.line(l), LOG_LINE_CHARS));
    const uiLines = (Array.isArray(input.uiLog) ? input.uiLog : []).slice(-UI_LOG_LINES).map(l => cut(scrub.ui(l), UI_LINE_CHARS));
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
    let sound = 0;
    while (sound < uiLines.length && SOUND_RE.test(uiLines[uiLines.length - 1 - sound])) sound++;
    const keepUi = Math.max(KEEP_UI, sound);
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
        // order: core log down to its newest KEEP_CORE lines, UI log down to keepUi, then the rest
        const list = logs.core.length > KEEP_CORE ? logs.core : logs.ui.length > keepUi ? logs.ui
            : logs.core.length ? logs.core : logs.ui.length ? logs.ui : null;
        if (!list) {
            // nothing left to drop: cut the free-form parts (never happens with sane inputs)
            payload.status = { cut: true }; payload.net = null; payload.lastErrors = null;
            if (payload.error) payload.error.message = null;
            body = JSON.stringify(payload);
            break;
        }
        const floor = list === logs.core ? (logs.core.length > KEEP_CORE ? KEEP_CORE : 0) : (logs.ui.length > keepUi ? keepUi : 0);
        let freed = 0;
        while (list.length > floor && freed < over) freed += byteLen(JSON.stringify(list.shift())) + 1;
        body = JSON.stringify(payload);
    }
    return { payload: payload, body: body, bytes: byteLen(body), truncated: truncated, logLines: logs.core.length, uiLines: logs.ui.length };
}

module.exports = { relayPart: relayPart,
    composeReport: composeReport, scrubber: scrubber, hostKind: hostKind, addressSummary: addressSummary,
    settingsSecrets: settingsSecrets, settingsHosts: settingsHosts,
    REPORT_SCHEMA: REPORT_SCHEMA, REPORT_KIND: REPORT_KIND, ORIGINS: ORIGINS, MAX_BODY_BYTES: MAX_BODY_BYTES, CORE_LOG_LINES: CORE_LOG_LINES, UI_LOG_LINES: UI_LOG_LINES
};
