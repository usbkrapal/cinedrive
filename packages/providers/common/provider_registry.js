// SPDX-License-Identifier: MIT
'use strict';
// Provider registry (ADR-0007, ARCHITECTURE §5.2): the user's parser list (empty by default), priority
// ordering, per-provider deadlines, cancellation, explicit failover and the merged result list.
//
// - Every enabled *primary* provider is queried in parallel (Lampa pattern: one failure never blocks
//   the others).
// - A provider with `backupFor: <id>` is a backup: it is queried only when that primary fails (any
//   error except a user cancel), never automatically otherwise. Several backups of one primary are
//   tried one after another in priority order until one succeeds. Nothing is ever a backup unless the
//   user configured it so.
// - `priority` (lower = preferred, default: position in the list) becomes each result's `rank`, which
//   decides merge collisions (§5.4) and sort ties.
const { ProviderError, isFailoverWorthy } = require('./provider_errors');
const { childSource } = require('./cancel');
const { mergeResults, sortResults } = require('./merge_results');
const { createJackettAdapter } = require('../jackett/jackett_adapter');
const { createJacredAdapter } = require('../jacred/jacred_adapter');
const { createProwlarrAdapter } = require('../prowlarr/prowlarr_adapter');

const FACTORIES = { jackett: createJackettAdapter, jacred: createJacredAdapter, prowlarr: createProwlarrAdapter };
const DEFAULT_TIMEOUT = 15000, MAX_TIMEOUT = 120000;

/**
 * @typedef {{id: string, type: 'jackett'|'jacred'|'prowlarr', baseUrl: string, apiKey?: string,
 *            enabled?: boolean, priority?: number, backupFor?: string|null, timeoutMs?: number,
 *            indexer?: string, indexerIds?: number[], maxBytes?: number}} ProviderConfig
 * @typedef {{providerId: string, configId: string, role: 'primary'|'backup', ok: boolean, code: string|null,
 *            message: string|null, count: number, warnings: Array, ms: number, meta: Object|null}} ProviderStatus
 */

/**
 * @param {{http: *, log?: Function, now?: function(): number, factories?: Object, setTimeout?: Function, clearTimeout?: Function}} deps
 */
function createProviderRegistry(deps) {
    if (!deps || !deps.http) throw new ProviderError('CONFIG', 'no http transport');
    const factories = deps.factories || FACTORIES;
    const setT = deps.setTimeout || setTimeout, clearT = deps.clearTimeout || clearTimeout;
    const now = deps.now || Date.now;
    let entries = []; // {cfg, adapter, priority, timeoutMs}

    /**
     * Replaces the provider list. Validates everything first; on error the old list stays.
     * @param {ProviderConfig[]} list
     */
    function configure(list) {
        const next = [];
        const ids = {};
        (list || []).forEach((cfg, i) => {
            if (!cfg || typeof cfg.id !== 'string' || !/^[A-Za-z0-9_\-]{1,32}$/.test(cfg.id)) throw new ProviderError('CONFIG', 'provider ' + i + ': invalid id');
            if (ids[cfg.id]) throw new ProviderError('CONFIG', 'duplicate provider id ' + cfg.id);
            const factory = factories[cfg.type];
            if (!factory) throw new ProviderError('CONFIG', 'provider ' + cfg.id + ': unknown type');
            const priority = typeof cfg.priority === 'number' && isFinite(cfg.priority) ? cfg.priority : i;
            const timeoutMs = Math.min(Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : DEFAULT_TIMEOUT, MAX_TIMEOUT);
            const c = {};
            Object.keys(cfg).forEach(k => { c[k] = cfg[k]; });
            c.rank = priority;
            c.timeoutMs = timeoutMs;
            const adapter = factory(c, { http: deps.http, log: deps.log, now: now });
            ids[cfg.id] = true;
            next.push({ cfg: c, adapter: adapter, priority: priority, timeoutMs: timeoutMs, enabled: cfg.enabled !== false,
                backupFor: typeof cfg.backupFor === 'string' && cfg.backupFor ? cfg.backupFor : null, order: i });
        });
        next.forEach(e => {
            if (!e.backupFor) return;
            const target = next.filter(x => x.cfg.id === e.backupFor)[0];
            if (!target) throw new ProviderError('CONFIG', 'provider ' + e.cfg.id + ': backupFor names an unknown provider');
            if (target.backupFor) throw new ProviderError('CONFIG', 'provider ' + e.cfg.id + ': a backup cannot back up another backup');
        });
        entries = next.sort((a, b) => a.priority - b.priority || a.order - b.order);
    }

    /** Public, secret-free description of the configured providers. */
    function list() {
        return entries.map(e => ({ id: e.cfg.id, providerId: e.adapter.id, type: e.cfg.type, enabled: e.enabled,
            priority: e.priority, backupFor: e.backupFor, hasKey: !!e.cfg.apiKey, timeoutMs: e.timeoutMs }));
    }

    /** One adapter call with its own deadline; resolves a status, never rejects. */
    function attempt(e, query, role, parentSignal) {
        const started = now();
        const child = childSource(parentSignal);
        let timer = null, timedOut = false;
        const deadline = new Promise((resolve, reject) => {
            timer = setT(() => {
                timedOut = true;
                child.cancel('timeout');
                reject(new ProviderError('TIMEOUT', 'search timed out after ' + e.timeoutMs + ' ms', { providerId: e.adapter.id }));
            }, e.timeoutMs);
        });
        const call = Promise.resolve().then(() => e.adapter.search(query, { signal: child.signal, timeoutMs: e.timeoutMs }));
        return Promise.race([call, deadline]).then(r => {
            clearT(timer); child.dispose();
            return { status: status(e, role, true, null, r, started), results: r.results };
        }, err => {
            clearT(timer); child.dispose();
            let pe = err instanceof ProviderError ? err : new ProviderError('NETWORK', 'provider failed', { providerId: e.adapter.id });
            if (timedOut && pe.code === 'CANCELED') pe = new ProviderError('TIMEOUT', 'search timed out after ' + e.timeoutMs + ' ms', { providerId: e.adapter.id });
            return { status: status(e, role, false, pe, null, started), results: [], error: pe };
        });
    }

    function status(e, role, ok, err, r, started) {
        return { providerId: e.adapter.id, configId: e.cfg.id, role: role, ok: ok, code: err ? err.code : null,
            message: err ? err.message : null, count: r ? r.results.length : 0, warnings: r ? r.warnings : [],
            ms: now() - started, meta: r ? r.meta : null,
            cause: err && err.causeCode ? err.causeCode : null, tls: !!(err && err.tls), dns: !!(err && err.dns) };
    }

    async function withFailover(primary, query, signal, onPartial) {
        const out = { statuses: [], results: [] };
        let a = await attempt(primary, query, 'primary', signal);
        out.statuses.push(a.status);
        if (onPartial) safeCall(onPartial, a);
        if (a.status.ok || !isFailoverWorthy(a.error)) { out.results = a.results; return out; }
        const backups = entries.filter(x => x.enabled && x.backupFor === primary.cfg.id);
        for (let i = 0; i < backups.length; i++) {
            if (signal && signal.aborted) break;
            a = await attempt(backups[i], query, 'backup', signal);
            out.statuses.push(a.status);
            if (onPartial) safeCall(onPartial, a);
            if (a.status.ok) { out.results = a.results; break; }
            if (!isFailoverWorthy(a.error)) break;
        }
        return out;
    }

    function safeCall(fn, a) {
        try { fn({ status: a.status, results: a.results }); } catch (e) { /* listener errors never break a search */ }
    }

    /**
     * Searches all enabled primaries in parallel (with failover), merges and sorts.
     * @param {Object} query see JackettJsonAdapter SearchQuery
     * @param {{signal?: *, onPartial?: function({status: ProviderStatus, results: Array}): void,
     *          sort?: 'seeders'|'size'|'date'|'priority'}} [opts]
     * @returns {Promise<{results: Array, statuses: ProviderStatus[], configured: number}>}
     */
    async function search(query, opts) {
        const o = opts || {};
        const primaries = entries.filter(e => e.enabled && !e.backupFor);
        if (!primaries.length) return { results: [], statuses: [], configured: entries.length };
        const runs = await Promise.all(primaries.map(p => withFailover(p, query, o.signal, o.onPartial)));
        let all = [], statuses = [];
        runs.forEach(r => { all = all.concat(r.results); statuses = statuses.concat(r.statuses); });
        return { results: sortResults(mergeResults(all), o.sort), statuses: statuses, configured: entries.length };
    }

    /** Settings "Test" for one provider (ADR-0007 validation probe). */
    function probe(id, opts) {
        const e = entries.filter(x => x.cfg.id === id)[0];
        if (!e) return Promise.reject(new ProviderError('CONFIG', 'unknown provider ' + id));
        return e.adapter.probe(opts);
    }

    return { configure: configure, list: list, search: search, probe: probe };
}

module.exports = { createProviderRegistry: createProviderRegistry };
