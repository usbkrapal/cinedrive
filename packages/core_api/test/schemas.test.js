// SPDX-License-Identifier: MIT
'use strict';
// packages/core_api: the contract tables themselves (docs/CORE_API.md).
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const api = require('../schemas');
const S = api.settings, T = api.types;
const { validate } = require('../../ipc/ipc_schema');

const RESERVED = ['id', 'cmd', 'ev', 'seq'];
const CYR = 'Ж';   // 2 bytes in UTF-8

function worstString(spec) { return CYR.repeat(Math.min(spec.max === undefined ? 256 : spec.max, 4096)); }
/** Largest value a spec allows (strings at max length in 2-byte chars, arrays full), for size budgets. */
function worst(spec) {
    switch (spec.type) {
        case 'string': return spec.pattern ? sample(spec) : worstString(spec);
        case 'int': case 'uint32': return spec.max === undefined ? 4294967295 : spec.max;
        case 'number': return spec.max === undefined ? 1e9 : spec.max;
        case 'bool': return true;
        case 'enum': return spec.values.reduce((a, b) => String(b).length > String(a).length ? b : a);
        case 'url': return 'http://h.invalid/' + 'a'.repeat(2000);
        case 'object': { const o = {}; Object.keys(spec.fields).forEach(k => { o[k] = worst(spec.fields[k]); }); return o; }
        case 'array': { const n = spec.max === undefined ? 100 : spec.max, v = worst(spec.of), out = []; for (let i = 0; i < n; i++) out.push(v); return out; }
        default: throw new Error('type ' + spec.type);
    }
}
function sample(spec) {
    // strings with a pattern: a valid value of the maximum useful length
    const src = spec.pattern.source;
    if (src.indexOf('\\d{4}') >= 0) return '2024-01-31';
    if (src.indexOf('[0-9a-f]{32}') >= 0) return 'f'.repeat(32);
    if (src.indexOf('\\.rgba') >= 0) return '/' + 'a'.repeat(1000) + '.rgba';
    if (src.indexOf('\\n') >= 0 || src.indexOf('\\u000b') >= 0) return worstString(spec);
    if (src.indexOf('^\\/[A-Za-z0-9._-]{1,200}$') === 0) return '/' + 'a'.repeat(200);
    const n = Math.min(spec.max || 32, 64);
    return 'a'.repeat(n);
}

describe('core_api: method table', () => {
    const names = Object.keys(api.METHODS);
    it('has the documented families and constants', () => {
        ['settings.get', 'settings.set', 'settings.schema', 'settings.test', 'catalog.home', 'catalog.row', 'catalog.search',
            'catalog.details', 'catalog.season', 'catalog.person', 'catalog.genres', 'catalog.discover', 'image.get', 'sources.find',
            'playback.files', 'playback.prepare', 'library.bookmark.add', 'library.bookmark.remove', 'library.bookmark.list',
            'library.progress.save', 'library.progress.get', 'library.history.list', 'library.history.remove',
            'library.continue.list', 'diag.status', 'cache.clear', 'cancel'].forEach(n => assert.ok(api.METHODS[n], n));
        assert.strictEqual(api.PROTO, 1);
        assert.ok(/^\d+\.\d+\.\d+$/.test(api.API_VERSION));
    });
    names.forEach(n => {
        it(n + ': summary, args, reply; no reserved argument names', () => {
            const m = api.METHODS[n];
            assert.ok(typeof m.summary === 'string' && m.summary.length > 5);
            assert.ok(m.args && typeof m.args === 'object');
            assert.ok(m.reply && m.reply.type === 'object');
            RESERVED.forEach(r => assert.ok(!Object.prototype.hasOwnProperty.call(m.args, r), r));
            (m.events || []).forEach(e => assert.ok(api.EVENTS[e], 'event ' + e));
        });
    });
    it('aliases point at canonical methods', () => {
        Object.keys(api.ALIASES).forEach(a => assert.ok(api.METHODS[api.ALIASES[a]], a));
    });
    it('error codes follow the reply code format', () => {
        Object.keys(api.ERRORS).forEach(c => assert.ok(/^[a-z][a-z0-9_]{0,31}$/.test(c), c));
    });
    it('serverSchemas() gives ipc_server tables that validate', () => {
        const t = api.serverSchemas();
        assert.deepStrictEqual(validate(t['catalog.row'].schema, { rowId: 'popular_movie' }).value, { rowId: 'popular_movie', page: 1 });
        assert.strictEqual(t['playback.prepare'].timeoutMs, 100000);
        assert.strictEqual(api.clientTimeoutMs('catalog.home'), 12000);
    });
});

describe('core_api: argument validation', () => {
    it('refuses envelope names as arguments and unknown methods', () => {
        assert.strictEqual(api.validateArgs('catalog.details', { tmdbType: 'movie', id: 5 }).reason, 'reserved envelope field');
        assert.strictEqual(api.validateArgs('nope', {}).reason, 'unknown method');
    });
    it('typed and bounded: no coercion, query ≤ 256, page ≤ 500', () => {
        assert.ok(!api.validateArgs('catalog.details', { tmdbType: 'movie', tmdbId: '5' }).ok);
        assert.ok(!api.validateArgs('catalog.details', { tmdbType: 'person', tmdbId: 5 }).ok);
        assert.ok(!api.validateArgs('catalog.search', { query: 'x'.repeat(257) }).ok);
        assert.ok(!api.validateArgs('catalog.search', { query: '' }).ok);
        assert.ok(!api.validateArgs('catalog.search', { query: 'a\u0000b' }).ok);
        assert.ok(!api.validateArgs('catalog.row', { rowId: 'popular_movie', page: 501 }).ok);
        assert.deepStrictEqual(api.validateArgs('catalog.search', { query: 'маяк' }).value, { query: 'маяк', page: 1, kind: 'multi' });
    });
    it('image.get: TMDB-style path only, ≤ 1024 px, known sizes', () => {
        assert.ok(api.validateArgs('image.get', { path: '/abc.jpg', size: 'w300' }).ok);
        assert.ok(!api.validateArgs('image.get', { path: '../etc/passwd', size: 'w300' }).ok);
        assert.ok(!api.validateArgs('image.get', { path: '/a/b.jpg', size: 'w300' }).ok);
        assert.ok(!api.validateArgs('image.get', { path: '/abc.jpg', size: 'w300', w: 2000 }).ok);
        assert.ok(!api.validateArgs('image.get', { path: '/abc.jpg', size: 'w9999' }).ok);
    });
    it('sources/playback ids are bounded tokens', () => {
        assert.ok(!api.validateArgs('playback.files', { sourceId: 'short' }).ok);
        assert.ok(!api.validateArgs('playback.files', { sourceId: 'a/b/../c1234567' }).ok);
        assert.ok(api.validateArgs('playback.prepare', { sourceId: 'fk0123456789abcdef', item: { tmdbType: 'tv', tmdbId: 1, season: 1, episode: 2 } }).ok);
        assert.ok(!api.validateArgs('playback.prepare', { sourceId: 'fk0123456789abcdef', item: { tmdbType: 'tv', tmdbId: 1, extra: 1 } }).ok, 'ITEM is strict');
        assert.ok(api.validateArgs('cancel', { target: 4294967295 }).ok);
        assert.ok(!api.validateArgs('cancel', { target: -1 }).ok);
    });
});

describe('core_api: settings contract', () => {
    it('defaults are empty: no keys, no hosts, nothing configured, mode pause', () => {
        const d = S.defaults();
        assert.deepStrictEqual(d['tmdb.key'], { set: false });
        assert.ok(Object.keys(d).every(k => !/base/i.test(k)), 'no TMDB address setting (ADR-0031)');
        assert.strictEqual(d['tmdb.dns'], 'auto');
        assert.deepStrictEqual(d.parsers, []);
        assert.deepStrictEqual(d.torrservers, []);
        assert.strictEqual(d['playback.drivingMode'], 'pause');
        assert.strictEqual(d['playback.vimArmed'], false);
        assert.strictEqual(d['playback.vimConsent'], null);
        assert.ok(!/https?:\/\//.test(JSON.stringify(d)));
        assert.ok(api.validateReply('settings.get', { values: d, schemaVersion: 1 }, { strict: true }).ok);
    });
    it('settings.set: base URLs refuse userinfo, query and fragment; TMDB addresses cannot be set at all', () => {
        const set = v => api.validateArgs('settings.set', { values: v });
        assert.ok(!set({ 'tmdb.apiBase': 'https://tmdb-proxy.invalid/3' }).ok);
        assert.ok(!set({ 'tmdb.imageBase': 'https://tmdb-proxy.invalid/t/p' }).ok);
        assert.ok(set({ 'tmdb.dns': 'quad9' }).ok && set({ 'tmdb.dns': 'auto' }).ok);
        assert.ok(!set({ 'tmdb.dns': '192.0.2.1' }).ok, 'no resolver address can be typed');
        assert.ok(!set({ 'tmdb.apiBase': 'http://tmdb-proxy.invalid/3' }).ok);
        const p = (url) => set({ parsers: [{ entryId: 'p1', type: 'jackett', url: url, enabled: true, priority: 0 }] });
        assert.ok(p('http://192.0.2.1:9117').ok);
        assert.ok(!p('http://user:pw@192.0.2.1:9117').ok);
        assert.ok(!p('http://192.0.2.1:9117/api?apikey=x').ok);
        assert.ok(!p('http://192.0.2.1:9117/#x').ok);
        assert.ok(!p('').ok, 'list entries need a URL');
        assert.ok(!set({ 'unknown.key': 1 }).ok, 'values is strict');
    });
    it('list items: secrets optional (keep), *Set read-back fields ignored, type enum, ≤ 8 parsers / 4 servers', () => {
        const r = api.validateArgs('settings.set', { values: { parsers: [{ entryId: 'p1', type: 'prowlarr', url: 'http://192.0.2.1', enabled: true, priority: 1, apiKeySet: true }] } });
        assert.ok(r.ok);
        assert.ok(!('apiKeySet' in r.value.values.parsers[0]));
        assert.ok(!('apiKey' in r.value.values.parsers[0]));
        assert.ok(!api.validateArgs('settings.set', { values: { parsers: [{ entryId: 'p1', type: 'rutracker', url: 'http://192.0.2.1', enabled: true, priority: 1 }] } }).ok);
        const many = [];
        for (let i = 0; i < 9; i++) many.push({ entryId: 'p' + i, type: 'jacred', url: 'http://192.0.2.1', enabled: false, priority: i });
        assert.ok(!api.validateArgs('settings.set', { values: { parsers: many } }).ok);
    });
    it('crossCheck: unique entryIds and exactly one primary TorrServer', () => {
        const base = Object.assign({}, S.defaults());
        const ts = (a, b) => [{ entryId: 'a', url: 'http://192.0.2.1', primary: a }, { entryId: 'b', url: 'http://192.0.2.2', primary: b }];
        assert.strictEqual(S.crossCheck(Object.assign({}, base, { torrservers: ts(true, true) })).field, 'torrservers');
        assert.strictEqual(S.crossCheck(Object.assign({}, base, { torrservers: ts(false, false) })).field, 'torrservers');
        assert.strictEqual(S.crossCheck(Object.assign({}, base, { torrservers: ts(true, false) })), null);
        const dup = [{ entryId: 'x', type: 'jacred', url: 'http://192.0.2.1', enabled: true, priority: 0 }, { entryId: 'x', type: 'jacred', url: 'http://192.0.2.1', enabled: true, priority: 1 }];
        assert.strictEqual(S.crossCheck(Object.assign({}, base, { parsers: dup })).reason, 'duplicate');
    });
});

describe('core_api: driving mode rules (ADR-0020)', () => {
    const V = S.CONSENT_VERSION;
    const apply = (state, change) => {
        const m = Object.assign({}, state, change);
        S.normalize(m, Object.keys(change));
        return { merged: m, err: S.crossCheck(m) };
    };
    const fresh = () => ({ 'playback.drivingMode': 'pause', 'playback.vimConsent': null, 'playback.vimArmed': false });
    it('mode 3 without consent is refused (bad_state)', () => {
        const r = apply(fresh(), { 'playback.drivingMode': 'videoForPassengers' });
        assert.strictEqual(r.err.code, 'bad_state');
    });
    it('arming without mode 3 or consent is refused', () => {
        assert.strictEqual(apply(fresh(), { 'playback.vimArmed': true }).err.field, 'playback.vimArmed');
        assert.strictEqual(apply(Object.assign(fresh(), { 'playback.vimConsent': { version: V } }), { 'playback.vimArmed': true }).err.field, 'playback.vimArmed');
    });
    it('consent + mode 3 + arm in one set is accepted', () => {
        const r = apply(fresh(), { 'playback.vimConsent': { version: V, acceptedAt: 1 }, 'playback.drivingMode': 'videoForPassengers', 'playback.vimArmed': true });
        assert.strictEqual(r.err, null);
        assert.strictEqual(r.merged['playback.vimArmed'], true);
    });
    it('switching off always succeeds and disarms', () => {
        const on = { 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: V, acceptedAt: 1 }, 'playback.vimArmed': true };
        const r = apply(on, { 'playback.drivingMode': 'audioOnly' });
        assert.strictEqual(r.err, null);
        assert.strictEqual(r.merged['playback.vimArmed'], false);
    });
    it('revoking consent drops mode 3 to pause and disarms', () => {
        const on = { 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: V, acceptedAt: 1 }, 'playback.vimArmed': true };
        const r = apply(on, { 'playback.vimConsent': null });
        assert.strictEqual(r.err, null);
        assert.strictEqual(r.merged['playback.drivingMode'], 'pause');
        assert.strictEqual(r.merged['playback.vimArmed'], false);
    });
    it('a consent of an older agreement version does not count', () => {
        const old = { 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: V + 1, acceptedAt: 1 }, 'playback.vimArmed': true };
        const r = apply(old, { 'ui.language': 'en' });
        assert.strictEqual(r.merged['playback.drivingMode'], 'pause');
        assert.strictEqual(r.merged['playback.vimArmed'], false);
    });
    it('settings.set takes {version: N} to accept and {version: 0} to revoke', () => {
        assert.ok(api.validateArgs('settings.set', { values: { 'playback.vimConsent': { version: 0 } } }).ok);
        assert.ok(!('acceptedAt' in api.validateArgs('settings.set', { values: { 'playback.vimConsent': { version: 1, acceptedAt: 5 } } }).value.values['playback.vimConsent']));
    });
    it('settings.schema describe() is JSON-safe and covers every key', () => {
        const d = S.describe();
        assert.deepStrictEqual(d.map(x => x.key).sort(), Object.keys(S.SETTINGS).sort());
        const j = JSON.parse(JSON.stringify(d));
        assert.strictEqual(typeof j.filter(x => x.key === 'tmdb.key')[0].pattern, 'string');
        assert.ok(api.validateReply('settings.schema', { schemaVersion: 1, consentVersion: V, keys: j }, { strict: true }).ok);
    });
});

describe('core_api: replies, events, size budget', () => {
    it('strict reply validation catches drift (unknown field), loose does not', () => {
        const data = { rows: [{ rowId: 'popular_movie', title: 'x', kind: 'poster', source: 'tmdb', extra: 1 }] };
        assert.ok(api.validateReply('catalog.home', data).ok);
        assert.ok(!api.validateReply('catalog.home', data, { strict: true }).ok);
    });
    it('events: known names validate, unknown are reported as such', () => {
        assert.ok(api.validateEvent('net.state', { ev: 'net.state', seq: 3, state: 'ok', tmdb: 'ok', since: 1 }, { strict: true }).ok);
        assert.strictEqual(api.validateEvent('bogus', {}).reason, 'unknown event');
        assert.ok(!api.validateEvent('sources.done', { searchId: 1, canceled: 'no', total: 0, providers: [] }).ok);
    });
    it('verdict reasons use the stable code list', () => {
        assert.ok(!api.validateEvent('sources.partial', { searchId: 1, providerId: 'p', provider: { providerId: 'p', type: 'jackett', status: 'ok', count: 1 }, results: [{
            sourceId: 'fk01234567', providerId: 'p', title: 't', tracker: 'x', quality: { is3d: false }, acodec: [], languages: [], voices: [], season: [],
            verdict: { level: 'ok', score: 1, reasons: [{ code: 'made_up', severity: 'info' }] }, rank: 0 }] }).ok);
    });
    // Worst cases with every string at its cap in 2-byte characters. Where the worst case does not
    // fit, the contract requires Core to cut by bytes too (LIMITS.replyBudgetBytes): asserted here so a
    // schema change that makes the common shapes too big is noticed.
    it('typical full pages fit a line: catalog.row (20 cards, Cyrillic 300-char overviews)', () => {
        const c = { tmdbType: 'movie', tmdbId: 2147483647, title: CYR.repeat(120), originalTitle: 'x'.repeat(120), year: 2020, posterPath: '/' + 'a'.repeat(31), backdropPath: '/' + 'a'.repeat(31), rating: 7.25, genreIds: [1, 2, 3, 4], overview: CYR.repeat(300) };
        const items = []; for (let i = 0; i < 20; i++) items.push(c);
        const data = { page: 1, totalPages: 500, totalResults: 10000, items: items };
        assert.ok(api.validateReply('catalog.row', data, { strict: true }).ok);
        assert.ok(api.fitsLine({ ev: 'reply', id: 1, ok: true, data: data }));
    });
    it('sources.partial with 25 typical results fits a line', () => {
        const s = { sourceId: 'fk' + 'a'.repeat(30), providerId: 'jackett-1', title: 'x'.repeat(200), tracker: 'tracker', size: 12345678901, sizeText: '11.5 GB', seeders: 100, leechers: 10, publishDate: '2024-01-01',
            quality: { resolution: '1080p', source: 'WEB-DL', hdr: null, is3d: false }, vcodec: 'h264', acodec: ['aac', 'ac3'], audioChannels: 6, languages: ['ru', 'en'], voices: [CYR.repeat(40), CYR.repeat(40)], season: [1], episode: '3',
            verdict: { level: 'warn', score: -40, reasons: [{ code: 'hdr', severity: 'minus', detail: 'HDR10' }, { code: 'aac_ok', severity: 'plus' }, { code: 'res_ok', severity: 'info', detail: '1080p' }] }, rank: 1 };
        const results = []; for (let i = 0; i < 25; i++) results.push(s);
        const ev = { ev: 'sources.partial', seq: 1, searchId: 1, providerId: 'jackett-1', results: results, provider: { providerId: 'jackett-1', type: 'jackett', status: 'ok', count: 25 } };
        assert.ok(api.validateEvent('sources.partial', ev).ok);
        assert.ok(api.fitsLine(ev));
    });
    it('worst-case catalog.details does NOT fit: Core trims by bytes', () => {
        const d = worst(T.DETAILS);
        d.seasons = d.seasons.slice(0, 30);
        const r = api.validateReply('catalog.details', d);
        assert.ok(r.ok, r.field + ' ' + r.reason);
        // The per-field caps alone allow more than one line: Core must also trim by bytes
        // (docs/CORE_API.md §2.4: drop recommendations, then cast, then cut the overview).
        assert.ok(!api.fitsLine({ ev: 'reply', id: 1, ok: true, data: d }));
        assert.ok(api.LIMITS.replyBudgetBytes < api.LIMITS.maxLineBytes);
    });
    it('catalog.season page (40 episodes, Cyrillic 300-char overviews) fits a line', () => {
        const e = { episode: 100, name: CYR.repeat(60), overview: CYR.repeat(300), airDate: '2024-01-01', runtimeMin: 45, stillPath: '/' + 'a'.repeat(31), rating: 8.1, progress: { posMs: 1, durationMs: 2, watched: false, updatedAt: 1 } };
        const eps = []; for (let i = 0; i < 40; i++) eps.push(e);
        const data = { tmdbId: 1, season: 1, name: CYR.repeat(30), overview: CYR.repeat(1000), totalEpisodes: 120, offset: 0, episodes: eps };
        assert.ok(api.validateReply('catalog.season', data, { strict: true }).ok);
        assert.ok(api.fitsLine({ ev: 'reply', id: 1, ok: true, data: data }));
    });
});
