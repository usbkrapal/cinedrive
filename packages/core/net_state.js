// SPDX-License-Identifier: MIT
'use strict';
// Network state for the `net.state` event and diag.status (docs/CORE_API.md §9).
// Core cannot ask the car whether it is online (no such signal is used); the state is what the
// last TMDB request showed: ok | offline (network/timeout) | degraded (429 after retries, 5xx,
// cached answers served) | unknown (nothing asked yet, or no key).
//
//   const net = createNetState({ clock, onChange(view) });
//   net.tmdb('offline', err?)  the state, and the failure that caused it (reason/cause, contract 1.1)
//   net.servedFromCache()      a TMDB answer was served from the cache while offline/degraded
//   net.fail(service, err) / net.ok(service)   last transport failure per service, for diag.status
//   net.view() -> {state, tmdb, since, cached, reason?, cause?, clockSuspect?}
//   net.errors() -> {tmdb?, images?, parser?, torrserver?: {kind, cause?, at, okAt?}}
//
// `cached` (contract 1.1): true when, since the state last changed, at least one TMDB answer was
// served from the cache. The UI shows «Нет связи: показаны сохранённые данные» only then and
// «Нет связи с TMDB» otherwise.

const { causeOf, networkKind } = require('./core_errors');
const { clockSuspect } = require('./clock_floor');

const SERVICES = ['tmdb', 'images', 'parser', 'torrserver'];

/** Failure -> 'dns' | 'tls' | 'unreachable' | 'timeout' | 'rate_limited' | 'upstream'. */
function reasonOf(e) {
    const code = e && e.code;
    if (code === 'NETWORK' || code === 'ENET') return networkKind(e);
    if (code === 'TIMEOUT' || code === 'ETIMEDOUT') return 'timeout';
    if (code === 'RATE_LIMITED') return 'rate_limited';
    return 'upstream';
}

function createNetState(opts) {
    opts = opts || {};
    const clock = opts.clock || Date.now;
    let tmdb = 'unknown', since = clock(), cached = false, reason = null, cause = null, clockBad = false;
    const errs = {};
    const view = () => {
        const v = { state: tmdb, tmdb: tmdb, since: since, cached: cached };
        if (reason && (tmdb === 'offline' || tmdb === 'degraded')) {
            v.reason = reason;
            if (cause) v.cause = cause;
            if (clockBad) v.clockSuspect = true;
        }
        return v;
    };
    const emit = () => { if (typeof opts.onChange === 'function') { try { opts.onChange(view()); } catch (e) { /* ignore */ } } };

    function fail(service, e) {
        if (SERVICES.indexOf(service) < 0) return;
        const prev = errs[service];
        const rec = { kind: reasonOf(e), at: clock() };
        const c = causeOf(e) || (e && /^[A-Z0-9_]{1,40}$/.test(String(e.code || '')) ? String(e.code) : null);
        if (c) rec.cause = c;
        if (prev && prev.okAt) rec.okAt = prev.okAt;
        errs[service] = rec;
    }

    return {
        tmdb: (s, e) => {
            const before = JSON.stringify(view());
            if (s !== tmdb) { tmdb = s; since = clock(); cached = false; }
            if (s === 'offline' || s === 'degraded') {
                if (e) {
                    reason = reasonOf(e);
                    cause = causeOf(e);
                    clockBad = clockSuspect(cause, clock());
                }
            } else { reason = null; cause = null; clockBad = false; }
            if (JSON.stringify(view()) !== before) emit();
        },
        servedFromCache: () => {
            if (cached || (tmdb !== 'offline' && tmdb !== 'degraded')) return;
            cached = true;
            emit();
        },
        fail: fail,
        ok: service => {
            if (SERVICES.indexOf(service) < 0) return;
            if (errs[service]) errs[service].okAt = clock();
        },
        errors: () => {
            const out = {};
            Object.keys(errs).forEach(k => { out[k] = Object.assign({}, errs[k]); });
            return out;
        },
        view: view
    };
}

module.exports = { createNetState: createNetState, reasonOf: reasonOf, SERVICES: SERVICES };
