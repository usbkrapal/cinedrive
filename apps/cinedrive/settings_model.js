// SPDX-License-Identifier: MIT
'use strict';
// Settings helpers shared by the settings screen, the editors and the first-run wizard: saving through
// Core (settings.set is all-or-nothing; Core validates again), list edits that keep stored secrets
// (an item without its secret keeps it, docs/CORE_API.md §4), cycling enum values from the contract's
// table, URL checks, new entry ids, settings.test with a readable result.
const crypto = require('crypto');
const S = require('../../packages/core_api/core_api_settings');
const kit = require('./screen_kit');

/** Next value of an enum key (wraps). */
function cycle(key, current) {
    const vals = S.SETTINGS[key].values;
    const i = vals.indexOf(current);
    return vals[(i + 1) % vals.length];
}
function value(app, key) {
    const v = app.settings && app.settings[key];
    return v === undefined || v === null ? S.SETTINGS[key].default : v;
}

/** http(s), host, optional port/path; no userinfo, query, fragment or spaces (ARCHITECTURE §9.4). */
function urlProblem(u, httpsOnly) {
    const s = String(u || '');
    if (!s) return 'empty';
    if (s.length > 2048 || /\s/.test(s)) return 'invalid';
    const m = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(s);
    if (!m) return 'invalid';
    if (m[2].indexOf('@') >= 0) return 'userinfo';
    if (!/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/.test(m[2])) return 'invalid';
    if (httpsOnly && m[1].toLowerCase() !== 'https') return 'https';
    return '';
}
/** A TorrServer login HTTP Basic can carry (no ':'; Core's settings.set refuses it too). */
function tsUserOk(u) { return S.TS_USER.test(String(u || '')); }
/** The host of a URL for display (never the path or anything after it). */
function hostOf(u) { const m = /^https?:\/\/([^/?#@]+)/i.exec(String(u || '')); return m ? m[1] : ''; }

function newEntryId(prefix) { return prefix + '-' + crypto.randomBytes(4).toString('hex'); }

/** A list item as read (with *Set flags) -> what settings.set takes back (secrets omitted = kept). */
function writable(item) {
    const o = {};
    Object.keys(item).forEach(k => { if (!/Set$/.test(k)) o[k] = item[k]; });
    return o;
}

/**
 * Core's public view leaves out keys whose value is null (e.g. a revoked `playback.vimConsent`). A key
 * named in `keys` (the changed list of settings.set / settings.changed; every contract key for a full
 * settings.get snapshot) but missing from `values` is therefore null now: say so explicitly, or the
 * UI and the drive lock keep the old value (a revoked consent would stay "accepted").
 * @param {Object} values public values from Core @param {string[]|'all'} keys
 * @returns {Object} a copy with the missing keys set to null
 */
function withCleared(values, keys) {
    const out = Object.assign({}, values || {});
    (keys === 'all' ? Object.keys(S.SETTINGS) : (Array.isArray(keys) ? keys : [])).forEach(k => {
        if (Object.prototype.hasOwnProperty.call(S.SETTINGS, k) && !Object.prototype.hasOwnProperty.call(out, k)) out[k] = null;
    });
    return out;
}

/** settings.set; toasts the outcome; resolves to true on success. */
function save(app, patch, opts) {
    const o = opts || {};
    return app.call('settings.set', { values: patch }).then(r => {
        const cleared = withCleared(r.values, r.changed), values = app.drive && app.drive.accept ? app.drive.accept(cleared) : cleared;
        if (app.settings) Object.keys(values).forEach(k => { app.settings[k] = values[k]; });
        if (app.drive) app.drive.update(values);
        if (!o.quiet) app.toast(app.t('settings.saved'));
        return true;
    }, e => {
        kit.toastError(app, e, 'settings.set', app.t('settings.saveFailed', { msg: kit.errorText(app, e) + (e && e.detail && e.code === 'bad_args' ? ' (' + String(e.detail).split(':')[0] + ')' : '') }), 4000);
        return false;
    });
}

// contract 1.1: cause is a low-level code (ENOTFOUND, CERT_HAS_EXPIRED, ...), never a URL
const CAUSE_RE = /^[A-Z0-9_]{1,40}$/;
/** A key of `app.t` or null when the table has no such key. */
function known(app, key) { const s = app.t(key); return s !== key ? s : null; }
/** Core's English detail -> localized words, or '' when it only repeats the cause / is not safe to show. */
function detailText(app, r) {
    const d = typeof r.detail === 'string' ? r.detail.trim() : '';
    if (!d || d === r.cause || CAUSE_RE.test(d)) return '';
    if (/^not TorrServer MatriX$/i.test(d)) return app.t('settings.test.detail.notMatrix');
    if (/^unsupported server$/i.test(d)) return app.t('settings.test.detail.unsupported');
    if (/^redirect to another host$/i.test(d)) return app.t('settings.test.detail.redirect');
    if (/^HTTP \d{3}$/.test(d)) return d;
    // anything else only when it cannot be a URL or a key (short words, no ':' '/' '@' '=' '?')
    return /^[A-Za-z0-9 ._-]{1,40}$/.test(d) && /[a-z] [a-z]/i.test(d) ? d : '';
}
/** Which DNS the TMDB requests used (1.3: {mode, used?, cause?}); Quad9's failure with its code. '' from an older Core. */
function dnsText(app, d) {
    if (!d) return '';
    if (d.mode === 'quad9' && CAUSE_RE.test(d.cause || '')) return app.t('dns.quad9Fail', { c: d.cause });
    const by = d.used && known(app, 'dns.by.' + d.used);
    return by ? app.t('dns.used', { v: by }) : '';
}
// no route at all: another resolver changes nothing
const NO_ROUTE = { ENETUNREACH: 1, EHOSTUNREACH: 1, ENETDOWN: 1, EADDRNOTAVAIL: 1 };
/**
 * May «Другой DNS для TMDB» fix this TMDB failure (ADR-0031)? DNS errors, sinkhole answers, refused, reset, timeout,
 * and a certificate of another site (the address leads elsewhere). Only while the switch is off; an older
 * Core without the setting: never.
 * @param {string} reason net.state reason, settings.test status or a reply's error code @param {string} [cause]
 */
function dnsMayHelp(app, reason, cause) {
    if (!app.settings || app.settings['tmdb.dns'] !== 'auto' || NO_ROUTE[cause]) return false;
    return reason === 'dns' || reason === 'unreachable' || reason === 'timeout' || (reason === 'tls' && cause === 'ERR_TLS_CERT_ALTNAME_INVALID');
}
/** «Попробовать другой DNS»: turns the switch on (Home reloads on the settings.changed event); true when saved. */
function tryOtherDns(app) {
    if (app.drive.restricted()) { app.toast(app.t('common.movingBlocked')); return Promise.resolve(false); }
    return save(app, { 'tmdb.dns': 'quad9' });
}

/**
 * settings.test reply -> {text, ok, cause}: a short localized line (Settings rows, the wizard). The cause
 * code (1.1) names what really failed (DNS, TLS, refused) instead of a bare «Сервер недоступен»; a 1.0
 * Core sends no cause and gets the plain status text.
 */
function testResult(app, r) {
    const via = dnsText(app, r.dns);
    if (r.status === 'ok') return { ok: true, text: app.t('settings.test.ok', { ms: r.latencyMs != null ? r.latencyMs : '?' }) + (r.version ? ' · ' + r.version : '') + (via ? ' · ' + via : '') };
    const cause = typeof r.cause === 'string' && CAUSE_RE.test(r.cause) ? r.cause : '';
    const byCause = cause && (r.status === 'unreachable' || r.status === 'tls' || r.status === 'timeout' || r.status === 'dns') ? known(app, 'settings.test.cause.' + cause) : null;
    const named = byCause || known(app, 'settings.test.' + r.status);
    // the error rule: a status without its own text is an UNKNOWN error (Settings adds «Сообщить разработчику»)
    const info = named ? null : kit.errorInfo(app, { code: r.status });
    let msg = named || info.text;
    const extra = [];
    const det = detailText(app, r);
    if (det) extra.push(det);
    if (cause) extra.push(app.t('settings.test.code', { c: cause }));
    if (r.clockSuspect === true) extra.push(app.t('settings.test.clock'));
    if (via) extra.push(via);
    if (extra.length) msg += ' · ' + extra.join(' · ');
    return { ok: false, text: app.t('settings.test.fail', { msg: msg }), cause: cause || null, status: r.status, known: info ? info.known : true };
}
/** settings.test of a saved entry -> a short localized result line. */
function testText(app, r) { return testResult(app, r).text; }
/** Runs settings.test; resolves to {text, ok} (never rejects). */
function runTestResult(app, kind, entryId) {
    const a = { kind: kind };
    if (entryId) a.entryId = entryId;
    return app.call('settings.test', a).then(r => testResult(app, r), e => { const info = kit.errorInfo(app, e); return { ok: false, text: app.t('settings.test.fail', { msg: info.text }), status: info.code, known: info.known }; });
}
function runTest(app, kind, entryId) { return runTestResult(app, kind, entryId).then(r => r.text); }

module.exports = { dnsText: dnsText, dnsMayHelp: dnsMayHelp, tryOtherDns: tryOtherDns, withCleared: withCleared, cycle: cycle, value: value, urlProblem: urlProblem, tsUserOk: tsUserOk, hostOf: hostOf, newEntryId: newEntryId, writable: writable, save: save, testText: testText, testResult: testResult, runTest: runTest, runTestResult: runTestResult, SETTINGS: S.SETTINGS, CONSENT_VERSION: S.CONSENT_VERSION };
