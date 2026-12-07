// SPDX-License-Identifier: MIT
'use strict';
// Core's settings + secrets in <stateDir>/config.json (0600, atomic; ADR-0005, ARCHITECTURE §9.2),
// keys and rules of the UI <-> Core contract v1 (packages/core_api/core_api_settings.js,
// docs/CORE_API.md §4).
//
//   const s = new Settings({ dir, log });  s.load();
//   s.publicView()        -> {key: value}: `tmdb.key` as {set}, list secrets as apiKeySet/passwordSet
//   s.set({key: value})   -> {values: publicView(), changed: [keys]}; all-or-nothing; throws
//                            ipcError('bad_args' | 'bad_state' | 'read_only', '<field>: <reason>')
//   s.value(key)          -> stored value incl. secrets (Core-internal; never send it to the UI or a log)
//   s.tmdbKey(), s.parsers(), s.torrservers(), s.primaryTorrServer()
//   s.tmdbKeySource()     -> 'builtin' | 'user' | 'none' (ADR-0026)
//   s.tmdbKeyError()      -> null | 'invalid' | 'unreadable': the built-in key file is damaged (only when no built-in key)
//   s.exportDoc() / s.importDoc(doc) -> settings file without secrets, consent or arming (ADR-0020)
//   s.status              -> {loaded, error: null | 'corrupt' | 'too_big' | 'unreadable' | 'newer_schema',
//                            readOnly, migratedFrom}
// File: {"schema":2,"values":{...}}; only non-default values are stored. Schema 1 (the flat keys of
// ADR-0012: jackett.*, jacred.*, prowlarr.*, torrserver.url/login/password, playback.resume) is
// migrated on load into the list model and written back once. A file with an integer schema newer
// than this code (a downgrade) is NOT moved aside: the keys this version knows and can validate are
// served, error 'newer_schema', and set() refuses with 'read_only' so the newer file stays intact.
// Fail closed: playback.drivingMode / vimConsent / vimArmed are never served from a newer file (their
// defaults are: pause, no consent, not armed), because set() could not switch them off (ADR-0020).
// A corrupt or oversized file is moved aside (atomic_file.moveAside: chmod 0600 first, name
// config.json.corrupt-<ms>-<hex>, newest 2 kept) and defaults are used; when set() changes or clears
// any secret, every aside copy is deleted so an old key/password does not outlive its rotation.
// A file that exists but cannot be read is NOT moved aside: defaults are served and set() refuses
// with 'read_only' until a restart can read it.
// ADR-0031: `tmdb.apiBase` / `tmdb.imageBase` of versions up to 0.1.4 are no settings any more: never served,
// and the file is rewritten without them on load (a newer-schema file is left alone, as above).
// Logs carry key names only, never values.
// ADR-0026 (built-in TMDB key): opts.builtinTmdbKey is the build's own key (packages/core/
// builtin_tmdb_key.js). tmdbKey() returns it when present; a stored `tmdb.key` (an earlier 0.1.0
// install, or a client that still sets it) is used only when the build has none. The stored value
// stays readable as {set} and is never exported (secret). The built-in key is never stored, never
// exported and never part of publicView().
// ADR-0020 (acceptance is asked again after an app reinstall): opts.appUid is the UI app's uid
// (CINEDRIVE_APP_UID; a reinstall gets a new one). The file records it next to an accepted consent
// ("consentUid"); on load with a known appUid, a consent recorded under another uid, or under none,
// is dropped together with arming, and mode 3 falls back to «Пауза». Without opts.appUid (desk / emu)
// nothing is checked. importDoc() always revokes the consent and the arming (ADR-0020: after an import).

const fs = require('fs'), path = require('path');
const A = require('../storage/atomic_file');
const T = require('../storage/settings_transfer');
const { checkValue } = require('../ipc/ipc_schema');
const { ipcError } = require('../ipc/ipc_server');
const S = require('../core_api/core_api_settings');
const logSilent = require('../log/log').silent;

const FILE_SCHEMA = 2;
const MAX_BYTES = 64 * 1024;
const LIST_KEYS = ['parsers', 'torrservers'];

/** scheme://host:port of a base URL (default ports made explicit), or null. */
function originOf(u) {
    if (typeof u !== 'string' || !u) return null;
    const m = /^(https?):\/\/([^\/?#]+)/i.exec(u.trim());
    if (!m) return null;
    const scheme = m[1].toLowerCase();
    let host = m[2].toLowerCase();
    if (host.indexOf('@') >= 0) return null;
    if (!/:\d+$/.test(host) || /^\[[^\]]*\]$/.test(host)) host += ':' + (scheme === 'https' ? '443' : '80');
    return scheme + '://' + host.replace(/:0*(\d+)$/, ':$1');
}
function sameOrigin(a, b) { const x = originOf(a); return x !== null && x === originOf(b); }
const NOT_EXPORTED = ['playback.vimConsent', 'playback.vimArmed'];
const REMOVED_KEYS = ['tmdb.apiBase', 'tmdb.imageBase'];
const DRIVING_KEYS = ['playback.drivingMode', 'playback.vimConsent', 'playback.vimArmed'];

function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function clone(v) { return v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)); }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

/** Stored-value spec: the contract spec without UI-only fields (consent keeps acceptedAt). */
function storedSpec(key) {
    const s = Object.assign({}, S.SETTINGS[key]);
    delete s.default;
    return s;
}

/**
 * Schema 1 (ADR-0012 flat keys) -> contract v1 values. Invalid pieces are dropped.
 * @param {Object} old @returns {Object} new values (only keys that had a value)
 */
function migrateV1(old) {
    const out = {};
    const copy = ['ui.language', 'tmdb.key', 'tmdb.language', 'parser.timeoutS', 'torrserver.saveToDb'];
    copy.forEach(k => { if (own(old, k)) out[k] = old[k]; });
    if (own(old, 'playback.resume')) out['player.resume'] = old['playback.resume'];
    const parsers = [];
    ['jackett', 'jacred', 'prowlarr'].forEach((type, i) => {
        const url = old[type + '.url'];
        if (typeof url !== 'string' || !url) return;
        const p = { entryId: type, type: type, name: type === 'jacred' ? 'JacRed' : type === 'jackett' ? 'Jackett' : 'Prowlarr', url: url, enabled: old[type + '.enabled'] === true, priority: i };
        if (typeof old[type + '.key'] === 'string' && old[type + '.key']) p.apiKey = old[type + '.key'];
        parsers.push(p);
    });
    if (parsers.length) out.parsers = parsers;
    if (typeof old['torrserver.url'] === 'string' && old['torrserver.url']) {
        const t = { entryId: 'ts1', name: 'TorrServer', url: old['torrserver.url'], primary: true };
        if (old['torrserver.login']) t.user = old['torrserver.login'];
        if (old['torrserver.password']) t.password = old['torrserver.password'];
        out.torrservers = [t];
    }
    return out;
}

class Settings {
    constructor(opts) {
        opts = opts || {};
        if (!opts.dir) throw new TypeError('Settings needs dir');
        this.dir = opts.dir;
        this.file = path.join(this.dir, opts.file || 'config.json');
        this.log = opts.log || logSilent;
        this.clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
        this.appUid = Number.isInteger(opts.appUid) && opts.appUid >= 0 ? opts.appUid : null;
        this.builtinTmdbKey = typeof opts.builtinTmdbKey === 'string' ? opts.builtinTmdbKey.trim() : '';
        this.builtinTmdbKeyError = !this.builtinTmdbKey && (opts.builtinTmdbKeyError === 'invalid' || opts.builtinTmdbKeyError === 'unreadable') ? opts.builtinTmdbKeyError : null;
        this.consentUid = null;         // app uid the stored consent was given under (file field)
        this.values = {};               // non-default values only (secrets included)
        this.status = { loaded: false, error: null, readOnly: false, migratedFrom: null };
    }

    load() {
        A.mkdirPrivate(this.dir);
        A.cleanTempFiles(this.file);
        let doc = null;
        try {
            doc = A.readJsonSync(this.file, { maxBytes: MAX_BYTES });
        } catch (e) {
            if (e.code === 'ETOOBIG' || e.code === 'EBADJSON') {
                this.status.error = e.code === 'ETOOBIG' ? 'too_big' : 'corrupt';
                this._aside();
            } else if (e.code !== 'ENOENT') {
                this.status.error = 'unreadable';
                this.status.readOnly = true;
                this.log.warn('config.json cannot be read; using defaults, changes refused', { code: String(e.code || 'error').slice(0, 20) });
            }
        }
        this.values = {};
        const newer = !!(doc && typeof doc === 'object' && Number.isInteger(doc.schema) && doc.schema > FILE_SCHEMA &&
            doc.values && typeof doc.values === 'object' && !Array.isArray(doc.values));
        if (newer) {
            this.status.error = 'newer_schema';
            this.status.readOnly = true;
            this.log.warn('config.json is from a newer version; known keys served, changes refused', { schema: doc.schema });
        } else if (doc && (typeof doc !== 'object' || (doc.schema !== 1 && doc.schema !== FILE_SCHEMA) || !doc.values || typeof doc.values !== 'object' || Array.isArray(doc.values))) {
            this.status.error = 'corrupt';
            this._aside();
            doc = null;
        }
        if (doc) {
            this.consentUid = Number.isInteger(doc.consentUid) ? doc.consentUid : null;
            let src = doc.values;
            if (doc.schema === 1) { src = migrateV1(src); this.status.migratedFrom = 1; }
            Object.keys(src).forEach(k => {
                if (!own(S.SETTINGS, k)) return;                        // keys from a newer/older version
                // fail closed (ADR-0020): a newer file cannot be changed here, so a driving mode or arming
                // it holds could not be switched off; serve the safe defaults for those keys instead
                if (newer && DRIVING_KEYS.indexOf(k) >= 0) return;
                const r = checkValue(storedSpec(k), src[k], k);
                if (r.ok) this.values[k] = r.value;
                else this.log.warn('setting dropped: invalid stored value', { setting: k });
            });
            const removed = REMOVED_KEYS.filter(k => own(doc.values, k));
            if (removed.length) this.log.warn('setting removed: TMDB is asked only at its official hosts', { count: removed.length });
            const reinstalled = this._dropForeignConsent();
            this._repair();                    // memory only; a newer file is never rewritten
            A.ensurePrivate(this.file);
            if ((reinstalled || removed.length) && !this.status.readOnly) {
                try { this._write(this.values); } catch (e) {
                    this.log.warn(reinstalled ? 'consent drop not written; kept in memory' : 'removed setting still in the file; not used', { code: String(e.code || 'error').slice(0, 20) });
                }
            }
            if (this.status.migratedFrom) {
                try { this._write(this.values); this.log.info('settings migrated', { from: 1, to: FILE_SCHEMA, keys: Object.keys(this.values) }); } catch (e) {
                    this.log.warn('settings migration not written; kept in memory', { code: String(e.code || 'error').slice(0, 20) });
                }
            }
        }
        this.status.loaded = true;
        return this.publicView();
    }

    /** ADR-0020 reinstall rule: a consent from another app uid (or none recorded) is not this app's. */
    _dropForeignConsent() {
        if (this.appUid === null || this.consentUid === this.appUid) return false;
        if (!own(this.values, 'playback.vimConsent') && !own(this.values, 'playback.vimArmed')) return false;
        delete this.values['playback.vimConsent'];
        delete this.values['playback.vimArmed'];
        if (this.values['playback.drivingMode'] === 'videoForPassengers') delete this.values['playback.drivingMode'];
        this.consentUid = null;
        this.log.warn('driving consent dropped: given under another app install', { setting: 'playback.vimConsent' });
        return true;
    }

    /** Stored values that break the cross-key rules (an older/edited file) are reset, not served. */
    _repair() {
        for (let i = 0; i < 8; i++) {
            const all = this._all();
            S.normalize(all, []);
            ['playback.drivingMode', 'playback.vimArmed'].forEach(k => {
                if (same(all[k], S.SETTINGS[k].default)) delete this.values[k]; else this.values[k] = all[k];
            });
            const bad = S.crossCheck(this._all());
            if (!bad) return;
            const key = bad.field.split(/[.[]/)[0] === 'playback' ? bad.field : bad.field.split('[')[0];
            this.log.warn('setting dropped: breaks a cross-key rule', { setting: key });
            delete this.values[key];
        }
    }

    _aside() {
        A.moveAside(this.file, { keep: 2, clock: this.clock });
        this.log.warn('config.json unreadable; kept aside, using defaults', { reason: this.status.error });
    }

    /** True when any secret (scalar or list-item field) differs between two full value sets. */
    static secretsDiffer(a, b) {
        return Object.keys(S.SETTINGS).some(k => {
            const spec = S.SETTINGS[k];
            if (spec.secret) return !same(a[k] || null, b[k] || null);
            if (LIST_KEYS.indexOf(k) < 0) return false;
            const pick = list => (list || []).map(it => {
                const o = { id: it.entryId };
                Object.keys(spec.of.fields).forEach(f => { if (spec.of.fields[f].secret) o[f] = it[f] || null; });
                return o;
            });
            return !same(pick(a[k]), pick(b[k]));
        });
    }

    /** Full values (defaults filled in), deep copy, secrets included. */
    _all() {
        const out = {};
        Object.keys(S.SETTINGS).forEach(k => { out[k] = clone(own(this.values, k) ? this.values[k] : S.SETTINGS[k].default); });
        return out;
    }

    value(key) {
        if (!own(S.SETTINGS, key)) return undefined;
        return clone(own(this.values, key) ? this.values[key] : S.SETTINGS[key].default);
    }

    tmdbKey() { return this.builtinTmdbKey || this.value('tmdb.key') || ''; }
    tmdbKeySource() { return this.builtinTmdbKey ? 'builtin' : this.value('tmdb.key') ? 'user' : 'none'; }
    tmdbKeyError() { return this.builtinTmdbKeyError; }
    parsers() { return this.value('parsers') || []; }
    torrservers() { return this.value('torrservers') || []; }
    primaryTorrServer() { return this.torrservers().filter(t => t.primary)[0] || null; }

    publicView() {
        return Settings.publicOf(this._all());
    }

    static publicOf(v) {
        const out = {};
        Object.keys(S.SETTINGS).forEach(k => {
            const spec = S.SETTINGS[k];
            if (spec.secret) out[k] = { set: typeof v[k] === 'string' && v[k].length > 0 };
            else if (LIST_KEYS.indexOf(k) >= 0) {
                out[k] = (v[k] || []).map(it => {
                    const o = {};
                    Object.keys(spec.of.fields).forEach(f => {
                        const fs2 = spec.of.fields[f];
                        if (fs2.secret) o[f + 'Set'] = typeof it[f] === 'string' && it[f].length > 0;
                        else if (it[f] !== undefined && it[f] !== null) o[f] = it[f];
                    });
                    return o;
                });
            } else if (v[k] !== null && v[k] !== undefined) out[k] = clone(v[k]);
        });
        return out;
    }

    /**
     * @param {Object} patch {key: value} in the settings.set shape (S.SET_SPEC)
     * @returns {{values: Object, changed: string[]}}
     */
    set(patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw ipcError('bad_args', 'values: not an object');
        if (this.status.readOnly) throw ipcError('read_only', this.status.error === 'newer_schema' ? 'config.json is from a newer version; not overwriting it' : 'config.json could not be read; not overwriting it');
        const keys = Object.keys(patch).filter(k => patch[k] !== undefined && patch[k] !== null);
        if (!keys.length) throw ipcError('bad_args', 'values: empty');
        for (const k of keys) if (!own(S.SETTINGS, k)) throw ipcError('bad_args', k.slice(0, 64) + ': unknown setting');
        const v = checkValue(S.SET_SPEC, patch, 'values');
        if (!v.ok) throw ipcError('bad_args', v.field.replace(/^values\./, '') + ': ' + v.reason);
        const before = this._all();
        const merged = this._all();
        keys.forEach(k => {
            const val = v.value[k];
            if (k === 'playback.vimConsent') merged[k] = val.version > 0 ? { version: val.version, acceptedAt: this.clock() } : null;
            else if (LIST_KEYS.indexOf(k) >= 0) {
                const fields = S.SETTINGS[k].of.fields;
                const old = new Map((before[k] || []).map(it => [it.entryId, it]));
                merged[k] = val.map(it => {
                    const o = clone(it), prev = old.get(it.entryId);
                    Object.keys(fields).forEach(f => {
                        if (!fields[f].secret) return;
                        // a stored secret follows its entry only while the server origin stays the same:
                        // retargeting an entry to another host must not forward the old key/password there
                        if (o[f] === undefined && prev && prev[f] && sameOrigin(prev.url, o.url)) o[f] = prev[f];
                        if (o[f] === '') delete o[f];
                    });
                    Object.keys(o).forEach(f => { if (o[f] === undefined || o[f] === null) delete o[f]; });
                    return o;
                });
            } else merged[k] = clone(val);
        });
        S.normalize(merged, keys);
        const bad = S.crossCheck(merged);
        if (bad) throw ipcError(bad.code, bad.field + ': ' + bad.reason);
        const next = {};
        Object.keys(S.SETTINGS).forEach(k => {
            if (merged[k] === null || merged[k] === undefined || same(merged[k], S.SETTINGS[k].default)) return;
            next[k] = merged[k];
        });
        const consentUid = next['playback.vimConsent'] ? (keys.indexOf('playback.vimConsent') >= 0 ? this.appUid : this.consentUid) : null;
        try { this._write(next, consentUid); } catch (e) { this._offInMemory(next); throw e; }
        this.values = next;
        this.consentUid = consentUid;
        this.status.error = null;          // the file on disk is good again
        if (Settings.secretsDiffer(before, merged)) {
            const n = A.purgeAside(this.file);
            if (n) this.log.info('old config copies removed after a secret change', { files: n });
        }
        const pubBefore = Settings.publicOf(before), after = this.publicView();
        const changed = Object.keys(S.SETTINGS).filter(k => !same(pubBefore[k], after[k]) ||
            (keys.indexOf(k) >= 0 && (S.SETTINGS[k].secret || LIST_KEYS.indexOf(k) >= 0) && !same(before[k], merged[k])));
        this.log.info('settings changed', { keys: changed });          // names only, never values
        return { values: after, changed: changed };
    }

    /**
     * A change that cannot be written is refused as a whole, except the off direction (ADR-0020): a driving
     * key that goes back to its safe default (pause, no consent, not armed) is off in memory at once.
     */
    _offInMemory(next) {
        const gone = DRIVING_KEYS.filter(k => own(this.values, k) && !own(next, k));
        if (!gone.length) return;
        this.values = Object.assign({}, this.values);
        gone.forEach(k => { delete this.values[k]; });
        this._repair();
        if (!own(this.values, 'playback.vimConsent')) this.consentUid = null;
        this.log.warn('driving mode off not written; kept in memory', { keys: gone });
    }

    _write(values, consentUid) {
        const doc = { schema: FILE_SCHEMA, values: values };
        const cu = consentUid === undefined ? this.consentUid : consentUid;
        if (values['playback.vimConsent'] && Number.isInteger(cu)) doc.consentUid = cu;
        A.writeJsonAtomicSync(this.file, doc);
    }

    /** Export without secrets (scalar and list), consent or arming. */
    exportDoc() {
        const all = this._all();
        LIST_KEYS.forEach(k => {
            const fields = S.SETTINGS[k].of.fields;
            all[k] = all[k].map(it => { const o = clone(it); Object.keys(fields).forEach(f => { if (fields[f].secret) delete o[f]; }); return o; });
        });
        return T.exportSettings(all, exportDefs(), this.clock);
    }

    importDoc(doc) {
        let r;
        try { r = T.importSettings(doc, exportDefs(), (def, val) => checkValue(Object.assign({}, S.SET_SPEC.fields[def.key], { optional: false }), val).ok); } catch (e) { throw ipcError('bad_args', e.message); }
        // ADR-0020: an import never carries the acceptance and asks for it again: the consent and the
        // arming are revoked in the same set(); an imported mode 3 becomes «Пауза» (it needs the consent)
        const applied = Object.keys(r.values);
        if (!applied.length) return { applied: applied, skipped: r.skipped };
        const values = Object.assign({}, r.values);
        if (values['playback.drivingMode'] === 'videoForPassengers') {
            values['playback.drivingMode'] = 'pause';
            r.skipped.push({ key: 'playback.drivingMode', reason: 'consent' });
            applied.splice(applied.indexOf('playback.drivingMode'), 1);
        }
        values['playback.vimConsent'] = { version: 0 };
        values['playback.vimArmed'] = false;
        // list items arrive without secrets: set() keeps the stored ones of the same entryId
        this.set(values);
        return { applied: applied, skipped: r.skipped };
    }
}

function exportDefs() {
    const defs = {};
    Object.keys(S.SETTINGS).forEach(k => {
        defs[k] = { key: k, secret: !!S.SETTINGS[k].secret || NOT_EXPORTED.indexOf(k) >= 0 };
    });
    return defs;
}

module.exports = { Settings: Settings, migrateV1: migrateV1, FILE_SCHEMA: FILE_SCHEMA };
