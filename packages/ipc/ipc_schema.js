// SPDX-License-Identifier: MIT
'use strict';
// Strict, hand-written schema validation for IPC messages (ARCHITECTURE §4.2). No coercion:
// "1" is not an int, 1 is not a string. Unknown fields are dropped (or refused with strict:true).
//
//   validate(fields, input) -> {ok:true, value} | {ok:false, field, reason}
//       fields: {name: spec}; value contains only declared fields (defaults filled in).
//   checkValue(spec, v) -> {ok:true, value} | {ok:false, field, reason}   (one value)
//
// spec: {type, optional?, default?, ...}
//   'string'  max (256), min (0), pattern (RegExp; patternReason: the refusal text), allowControl (false: C0/DEL except \t refused)
//   'int'     min, max (default the u32/s53 range); 'uint32' 0..4294967295
//   'number'  finite, min, max
//   'bool'
//   'enum'    values: [...] (strict equality)
//   'url'     http/https only, no userinfo, max (2048); allowEmpty: '' accepted;
//             noQuery: refuse "?..." (base URLs: keys belong in their own secret field);
//             noFragment: refuse "#..." 
//   'object'  fields: {...} (nested), strict (refuse unknown keys)
//   'array'   of: spec, max (100)
// Limits from ARCHITECTURE §4.2: URLs ≤ 2048, titles ≤ 512, queries ≤ 256.

const URL = require('url').URL;
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

function fail(field, reason) { return { ok: false, field: field, reason: reason }; }
function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function cloneDefault(d) { return d !== null && typeof d === 'object' ? JSON.parse(JSON.stringify(d)) : d; }

function checkValue(spec, v, field) {
    field = field || 'value';
    switch (spec.type) {
        case 'string': {
            if (typeof v !== 'string') return fail(field, 'not a string');
            const max = spec.max >= 0 ? spec.max : 256;
            if (v.length > max) return fail(field, 'longer than ' + max);
            if (spec.min > 0 && v.length < spec.min) return fail(field, 'shorter than ' + spec.min);
            if (!spec.allowControl && CONTROL.test(v)) return fail(field, 'control characters');
            if (spec.pattern && !spec.pattern.test(v)) return fail(field, spec.patternReason || 'bad format');
            return { ok: true, value: v };
        }
        case 'int': case 'uint32': {
            if (typeof v !== 'number' || !Number.isInteger(v)) return fail(field, 'not an integer');
            const min = spec.type === 'uint32' ? Math.max(0, spec.min === undefined ? 0 : spec.min) : (spec.min === undefined ? Number.MIN_SAFE_INTEGER : spec.min);
            const max = spec.type === 'uint32' ? Math.min(4294967295, spec.max === undefined ? 4294967295 : spec.max) : (spec.max === undefined ? Number.MAX_SAFE_INTEGER : spec.max);
            if (v < min || v > max) return fail(field, 'out of range');
            return { ok: true, value: v };
        }
        case 'number':
            if (typeof v !== 'number' || !isFinite(v)) return fail(field, 'not a number');
            if ((spec.min !== undefined && v < spec.min) || (spec.max !== undefined && v > spec.max)) return fail(field, 'out of range');
            return { ok: true, value: v };
        case 'bool':
            return typeof v === 'boolean' ? { ok: true, value: v } : fail(field, 'not a boolean');
        case 'enum':
            return (spec.values || []).indexOf(v) >= 0 ? { ok: true, value: v } : fail(field, 'not one of the allowed values');
        case 'url': {
            if (typeof v !== 'string') return fail(field, 'not a string');
            if (v === '' && spec.allowEmpty) return { ok: true, value: v };
            const max = spec.max > 0 ? spec.max : 2048;
            if (v.length > max) return fail(field, 'longer than ' + max);
            if (CONTROL.test(v) || /\s/.test(v)) return fail(field, 'whitespace or control characters');
            let u;
            try { u = new URL(v); } catch (e) { return fail(field, 'not a URL'); }
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail(field, 'only http and https');
            if (spec.httpsOnly && u.protocol !== 'https:') return fail(field, 'https required');
            if (u.username || u.password) return fail(field, 'credentials in the URL are not allowed');
            if (!u.hostname) return fail(field, 'no host');
            // checked on the raw text too: URL drops an empty "?" / "#"
            if (spec.noQuery && (u.search || v.indexOf('?') >= 0)) return fail(field, 'query not allowed (put the key in the key field)');
            if (spec.noFragment && (u.hash || v.indexOf('#') >= 0)) return fail(field, 'fragment not allowed');
            return { ok: true, value: v };
        }
        case 'object': {
            if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(field, 'not an object');
            const r = validate(spec.fields || {}, v, field + '.', spec.strict);
            return r;
        }
        case 'array': {
            if (!Array.isArray(v)) return fail(field, 'not an array');
            const max = spec.max >= 0 ? spec.max : 100;
            if (v.length > max) return fail(field, 'more than ' + max + ' items');
            const out = [];
            for (let i = 0; i < v.length; i++) {
                const r = checkValue(spec.of || { type: 'string' }, v[i], field + '[' + i + ']');
                if (!r.ok) return r;
                out.push(r.value);
            }
            return { ok: true, value: out };
        }
        default:
            return fail(field, 'schema error: unknown type');
    }
}

function validate(fields, input, prefix, strict) {
    prefix = prefix || '';
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(prefix || 'message', 'not an object');
    if (strict) {
        const extra = Object.keys(input).filter(k => !own(fields, k));
        if (extra.length) return fail(prefix + extra[0].slice(0, 64), 'unknown field');
    }
    const value = {};
    const names = Object.keys(fields);
    for (let i = 0; i < names.length; i++) {
        const name = names[i], spec = fields[name];
        const present = own(input, name) && input[name] !== undefined && input[name] !== null;
        if (!present) {
            if (spec.optional || spec.default !== undefined) {
                if (spec.default !== undefined) value[name] = cloneDefault(spec.default);
                continue;
            }
            return fail(prefix + name, 'required');
        }
        const r = checkValue(spec, input[name], prefix + name);
        if (!r.ok) return r;
        value[name] = r.value;
    }
    return { ok: true, value: value };
}

module.exports = { validate: function (fields, input, opts) { return validate(fields, input, '', opts && opts.strict); }, checkValue: checkValue };
