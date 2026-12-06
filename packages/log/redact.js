// SPDX-License-Identifier: MIT
'use strict';
// Redaction for logs (CLAUDE.md "Never log secrets", ARCHITECTURE §9.2, ADR-0008).
//
//   redactString(s)   -> s with secrets in free text removed:
//                        URLs keep scheme://host[:port]/path; userinfo is dropped and a query becomes
//                        "?[REDACTED]" (keys travel in queries: api_key, apikey, jackett_apikey, ...);
//                        magnet links become "magnet:?[REDACTED]" (tracker URLs carry passkeys);
//                        "Authorization: ...", "Cookie: ...", "Bearer x", "key=value" pairs with a
//                        secret-looking name (also "name: value"), and "secret": "..." / "key": "..."
//                        JSON pairs (string, number or bare values) are masked. Names may carry an
//                        identifier prefix (TMDB_API_KEY=, torrserver_password:, prowlarrApiKey=).
//                        "scheme://user:pass@host" and scheme-less "user:pass@host" lose the userinfo
//                        up to the last '@'. Redaction runs before the 4096-char cut.
//   redactValue(v)    -> a JSON-safe copy of v: values under secret-looking keys become "[REDACTED]",
//                        keys themselves go through redactString (maps keyed by URL or magnet),
//                        strings go through redactString, Buffers become "[Buffer n bytes]", Errors
//                        become {name, message, code, stack}; depth, array and string sizes are capped.
//   isSecretKey(name) -> true for names such as password, pass, apiKey, api_key, tmdbKey (any
//                        "...Key"/"..._key"), token, authorization, cookie, secret, passkey,
//                        session, login, user, username, "tmdb.key", "torrserver.login" (last
//                        dotted segment). Every `secret: true` setting name matches (tested).
//   addSecret(value)  -> registers a literal secret (e.g. the build's TMDB key, ADR-0026): every
//                        occurrence in any redacted string becomes "[REDACTED]", wherever it appears
//                        (free text, URL path or query, JSON). Values shorter than 8 chars are ignored
//                        (too likely to match ordinary text). Process-wide; clearSecrets() is for tests.
//
// Node 8 compatible. No dependencies.

const MASK = '[REDACTED]';
const MAX_STRING = 4096;
const MAX_DEPTH = 6;
const MAX_ARRAY = 50;
const MAX_KEYS = 100;

const SECRET_NAME_RE = /pass(word|wd|key|phrase)?$|^pwd$|secret|token|api[-_]?key|apikey|authori[sz]ation|cookie|credential|session|private[-_]?key|^key$|^auth$|^login$|^user(name)?$|[-_]key$/i;
// camelCase "...Key" (tmdbKey, apiKey): case-sensitive on purpose, so "monkey" does not match
const SECRET_SUFFIX_RE = /[a-z0-9]Key$/;

/** @param {string} name @returns {boolean} */
function isSecretKey(name) {
    if (typeof name !== 'string' || !name) return false;
    if (SECRET_NAME_RE.test(name) || SECRET_SUFFIX_RE.test(name)) return true;
    const dot = name.lastIndexOf('.');
    if (dot < 0) return false;
    const last = name.slice(dot + 1);
    return SECRET_NAME_RE.test(last) || SECRET_SUFFIX_RE.test(last);
}

const SECRET_PARAM = '(?:api[_-]?key|apikey|jackett_apikey|passkey|access[_-]?token|refresh[_-]?token|token|password|passwd|pass|pwd|secret|session|sig|signature|key|login)';
// names for the "name: value" form (free text such as "password: x"); no "key"/"login"/"session"
// here: "key: movie:603" style text is too common to mask
const SECRET_COLON = '(?:api[_-]?key|apikey|jackett_apikey|passkey|access[_-]?token|refresh[_-]?token|token|password|passwd|pass|pwd|secret)';

// JSON pair value: a string, or a bare number/word other than null/true/false
const JSON_VALUE = '(?:"(?:[^"\\\\\\n]|\\\\.)*"|(?!(?:null|true|false)\\b)[^\\s,}\\]"]+)';
// identifier prefix before a secret word: "TMDB_", "torrserver.", "jacred-" (separator form)
const SEP_PREFIX = '(?:[A-Za-z0-9]{1,40}[_.-]){0,6}';         // bounded: linear on 'a-a-a-...'
// camelCase prefix + capitalised secret word: prowlarrApiKey, tmdbKey, torrserverPass, sessionToken
// value forms: quoted (whole quoted text) or bare
const EQ_VALUE = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|[^&\\s"\'<>;,]+)';
const COLON_VALUE = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|[^\\s"\',;}][^\\r\\n"\',;}]*)';
const CAMEL_NAME = '[A-Za-z0-9]*[a-z0-9](?:Api[_-]?Key|ApiKey|APIKEY|API_KEY|Key|Pass(?:word|wd|key)?|Pwd|Token|Secret)';

const RULES = [
    // magnet links: tracker URLs inside often carry passkeys
    [/\bmagnet:\?[^\s"'<>]*/gi, 'magnet:?' + MASK],
    // userinfo first, up to the LAST '@' of the token, so a password with '/', '?', '#' or ':'
    // never ends up as host or path (an "@" inside a query also cuts everything before it: over-masking is safe)
    // ("'" is a legal userinfo sub-delim, so it does not end the token here)
    [/\b([a-z][a-z0-9+.-]{1,15}):\/\/[^\s"<>]*@/gi, '$1://'],
    // scheme-less "user:pass@host" and "//user:pass@host" (an address typed without http://)
    [/(^|[\s"'<>(\[=,;])(\/\/)?[^\s"'<>@\/:=,;\[(]+:[^\s"<>]*@(?=[A-Za-z0-9\[])/g, '$1$2'],
    // URLs: mask the query, drop the fragment
    [/\b([a-z][a-z0-9+.-]{1,15}):\/\/([^\s"'<>\/?#]*)([^\s"'<>?#]*)(\?[^\s"'<>#]*)?(#[^\s"'<>]*)?/gi, function (all, scheme, authority, pathPart, query) {
        const at = authority.lastIndexOf('@');
        const host = at >= 0 ? authority.slice(at + 1) : authority;
        return scheme + '://' + host + pathPart + (query ? '?' + MASK : '');
    }],
    // header-like text
    [/\b(proxy-authorization|authorization)(["']?\s*[:=]\s*["']?)[^"'\r\n,}]+/gi, '$1$2' + MASK],
    [/\b(set-cookie|cookie)(["']?\s*[:=]\s*["']?)[^"'\r\n}]+/gi, '$1$2' + MASK],
    [/\b(x-api-key)(["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1$2' + MASK],
    [/\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+\/=-]{6,}/g, '$1 ' + MASK],
    // "name":"value" JSON pairs (also number/bare values) with a secret-looking name
    [new RegExp('("[^"\\n]*' + '(?:pass|secret|token|api[_-]?key|apikey|authori[sz]ation|cookie|session|credential)' + '[^"\\n]*"\\s*:\\s*)' + JSON_VALUE, 'gi'), '$1"' + MASK + '"'],
    // "key" / "login" / "user(name)" / "auth" JSON pairs, including dotted and "...Key"/"..._key" names
    [new RegExp('("(?:[^"\\n]*[._-])?(?:key|login|user|username|auth)"\\s*:\\s*)' + JSON_VALUE, 'gi'), '$1"' + MASK + '"'],
    [new RegExp('("[^"\\n]*[a-z0-9]Key"\\s*:\\s*)' + JSON_VALUE, 'g'), '$1"' + MASK + '"'],
    // name=value: plain, separator-prefixed (TMDB_API_KEY=, torrserver_password=) and camelCase;
    // a quoted value ('two words', "two words") is masked whole
    [new RegExp('\\b(' + SEP_PREFIX + SECRET_PARAM + ')=' + EQ_VALUE, 'gi'), '$1=' + MASK],
    [new RegExp('\\b(' + CAMEL_NAME + ')=' + EQ_VALUE, 'g'), '$1=' + MASK],
    // name: value, the same three forms plus prefixed "-key"/"-auth" header names (jackett-key:,
    // x-torrserver-auth:); an unquoted value runs to the end of the line (or , ; }): free text such as
    // "pass: two words" must not keep the second word
    [new RegExp('\\b(' + SEP_PREFIX + SECRET_COLON + ')(\\s*:\\s*)(?!\\[REDACTED\\])' + COLON_VALUE, 'gi'), '$1$2' + MASK],
    [new RegExp('\\b(' + CAMEL_NAME + ')(\\s*:\\s*)(?!\\[REDACTED\\])' + COLON_VALUE, 'g'), '$1$2' + MASK],
    [new RegExp('\\b((?:[A-Za-z0-9]{1,40}[_.-]){1,6}(?:key|auth))(\\s*:\\s*)(?!\\[REDACTED\\])' + COLON_VALUE, 'gi'), '$1$2' + MASK]
];

// after a cut: a secret-named JSON pair whose value is still open at the very end
const OPEN_PAIR_TAIL = new RegExp('("[^"\\n]*(?:pass|secret|token|api[_-]?key|apikey|authori[sz]ation|cookie|session|credential|key|login|user|auth)[^"\\n]*"\\s*:\\s*)"[^"]*$', 'i');
// how much more than MAX_STRING is redacted before the cut (bounds regex cost on huge strings)
const REDACT_SLACK = 1024;

// literal secrets registered at process start (addSecret); longest first so a secret that contains
// another is masked whole
const LITERALS = [];
const MIN_LITERAL = 8;

/** @param {string} value literal secret to mask everywhere @returns {boolean} registered */
function addSecret(value) {
    if (typeof value !== 'string') return false;
    const v = value.trim();
    if (v.length < MIN_LITERAL) return false;
    // matched case-insensitively (a hex key upper-cased by some path is still the key)
    if (!LITERALS.some(l => l.value.toLowerCase() === v.toLowerCase())) {
        LITERALS.push({ value: v, re: new RegExp(v.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&'), 'gi') });
        LITERALS.sort((a, b) => b.value.length - a.value.length);
    }
    return true;
}
function clearSecrets() { LITERALS.length = 0; }

function maskLiterals(out) {
    for (let i = 0; i < LITERALS.length; i++) {
        LITERALS[i].re.lastIndex = 0;
        out = out.replace(LITERALS[i].re, MASK);
    }
    return out;
}

function applyRules(out) {
    out = maskLiterals(out);
    for (let i = 0; i < RULES.length; i++) out = out.replace(RULES[i][0], RULES[i][1]);
    return out;
}

/** Redacts first, then truncates (a cut before redaction would hide a pair's closing quote). @param {string} s @returns {string} */
function redactString(s) {
    let out = String(s);
    const total = out.length;
    if (total > MAX_STRING + REDACT_SLACK) {
        // drop the last, incomplete token of the hard prefix: a URL or pair cut there is half a secret
        out = out.slice(0, MAX_STRING + REDACT_SLACK).replace(/\S*$/, '');
    }
    out = applyRules(out);
    if (out.length > MAX_STRING || total > MAX_STRING + REDACT_SLACK) {
        out = out.slice(0, MAX_STRING).replace(OPEN_PAIR_TAIL, '$1"' + MASK);
        out = applyRules(out) + '…[' + Math.max(0, total - MAX_STRING) + ' more]';
    }
    return LITERALS.length ? maskLiterals(out) : out;
}

function redactError(e, seen, depth) {
    const out = { name: String(e.name || 'Error'), message: redactString(e.message || '') };
    if (e.code !== undefined) out.code = typeof e.code === 'string' ? redactString(e.code) : e.code;
    if (typeof e.stack === 'string') out.stack = redactString(e.stack.split('\n').slice(0, 12).join('\n'));
    if (e.cause !== undefined && depth < MAX_DEPTH) out.cause = walk(e.cause, seen, depth + 1);
    return out;
}

const MAX_KEY = 200;
function redactKey(k) {
    const r = redactString(k);
    return r.length > MAX_KEY ? r.slice(0, MAX_KEY) + '…' : r;
}

function walk(v, seen, depth) {
    if (v === null || v === undefined) return v === null ? null : undefined;
    const t = typeof v;
    if (t === 'string') return redactString(v);
    if (t === 'number') return isFinite(v) ? v : String(v);
    if (t === 'boolean') return v;
    if (t === 'function') return '[Function]';
    if (t === 'symbol' || t === 'bigint') return String(v);
    if (Buffer.isBuffer(v)) return '[Buffer ' + v.length + ' bytes]';
    if (seen.indexOf(v) >= 0) return '[Circular]';
    if (depth >= MAX_DEPTH) return '[Object]';
    seen.push(v);
    let out;
    if (v instanceof Error) out = redactError(v, seen, depth);
    else if (v instanceof Date) out = isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
    else if (Array.isArray(v)) {
        out = v.slice(0, MAX_ARRAY).map(x => walk(x, seen, depth + 1));
        if (v.length > MAX_ARRAY) out.push('…[' + (v.length - MAX_ARRAY) + ' more]');
    } else {
        out = {};
        const keys = Object.keys(v);
        for (let i = 0; i < keys.length && i < MAX_KEYS; i++) {
            const k = keys[i], x = v[k];
            // keys are text too: a map keyed by URL or magnet would carry userinfo, passkeys, apikeys
            const ok = redactKey(k);
            if (isSecretKey(k) && x !== null && x !== undefined && x !== '' && typeof x !== 'boolean') out[ok] = MASK;
            else out[ok] = walk(x, seen, depth + 1);
        }
        if (keys.length > MAX_KEYS) out['…'] = (keys.length - MAX_KEYS) + ' more keys';
    }
    seen.pop();
    return out;
}

/** @param {*} v @returns {*} JSON-safe redacted copy */
function redactValue(v) { return walk(v, [], 0); }

module.exports = { redactString: redactString, redactValue: redactValue, isSecretKey: isSecretKey, addSecret: addSecret, clearSecrets: clearSecrets, MASK: MASK };
