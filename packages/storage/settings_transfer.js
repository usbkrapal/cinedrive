// SPDX-License-Identifier: MIT
'use strict';
// Settings export/import WITHOUT secrets (ARCHITECTURE §8 "Export/import").
//
//   exportSettings(values, defs, clock?) -> {format:'cinedrive-settings', version:1, exportedAt, settings}
//       only keys whose def is not secret; secrets never leave Core this way.
//   importSettings(doc, defs, check) -> {values, skipped:[{key, reason}]}
//       reason: 'secret' (secrets are never imported), 'unknown', 'invalid'.
//       check(def, value) -> true when the value is acceptable (the caller's schema validator).
//   defs: {key: {secret?: boolean, ...}} (the settings schema table, packages/core/settings_schema.js)

const FORMAT = 'cinedrive-settings';
const VERSION = 1;
const MAX_KEYS = 200;

function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

function exportSettings(values, defs, clock) {
    const out = {};
    Object.keys(defs).forEach(k => {
        if (defs[k].secret) return;
        if (values && own(values, k)) out[k] = values[k];
    });
    const now = typeof clock === 'function' ? clock() : Date.now();
    return { format: FORMAT, version: VERSION, exportedAt: new Date(now).toISOString(), settings: out };
}

function importSettings(doc, defs, check) {
    if (!doc || typeof doc !== 'object' || doc.format !== FORMAT) throw Object.assign(new Error('not a CINEDRIVE settings file'), { code: 'EFORMAT' });
    if (doc.version !== VERSION) throw Object.assign(new Error('unsupported settings file version'), { code: 'EFORMAT' });
    const src = doc.settings;
    if (!src || typeof src !== 'object' || Array.isArray(src)) throw Object.assign(new Error('settings missing'), { code: 'EFORMAT' });
    const keys = Object.keys(src);
    if (keys.length > MAX_KEYS) throw Object.assign(new Error('too many settings'), { code: 'EFORMAT' });
    const values = {}, skipped = [];
    keys.forEach(k => {
        if (!own(defs, k)) { skipped.push({ key: k.slice(0, 64), reason: 'unknown' }); return; }
        if (defs[k].secret) { skipped.push({ key: k, reason: 'secret' }); return; }
        if (!check(defs[k], src[k])) { skipped.push({ key: k, reason: 'invalid' }); return; }
        values[k] = src[k];
    });
    return { values: values, skipped: skipped };
}

module.exports = { exportSettings: exportSettings, importSettings: importSettings, FORMAT: FORMAT };
