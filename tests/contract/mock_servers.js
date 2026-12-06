// SPDX-License-Identifier: MIT
'use strict';
// MOCK servers for provider contract tests (API_COMPATIBILITY §7.1). Node http on 127.0.0.1, random port.
// They serve the synthetic files in fixtures/providers/ (FIXTURE data) with the auth rules documented in
// API_COMPATIBILITY (TorrServer §1.1, Jackett §2.1, Prowlarr §3.1, JacRed §4.2) and TMDB v3 key/Bearer
// rules (ADR-0008), and record every request for request-shape assertions (§7.3).
// They implement only documented routes; anything else is 404. Not a reimplementation of any server.
//
//   const mock = await startMock('jackett', {apiKey: 'FIXTURE-...'});
//   mock.base            'http://127.0.0.1:<port>' (TMDB: + '/3')
//   mock.requests        [{method, path, query, headers, body}]
//   mock.override({match: /regex on path/, status, body, headers, delayMs, times, redirect})
//   await mock.close()
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const FIXTURES = path.resolve(__dirname, '..', '..', 'fixtures', 'providers');

/** Reads a fixture; `{{BASE}}` becomes the server origin. */
function fixture(rel, origin) {
    const text = fs.readFileSync(path.join(FIXTURES, rel), 'utf8');
    return origin ? text.split('{{BASE}}').join(origin) : text;
}
function fixtureJson(rel, origin) { return JSON.parse(fixture(rel, origin)); }

function send(res, status, body, headers) {
    const h = headers || {};
    let buf = body;
    if (body !== undefined && body !== null && !Buffer.isBuffer(body) && typeof body !== 'string') {
        buf = JSON.stringify(body);
        if (!h['Content-Type']) h['Content-Type'] = 'application/json; charset=utf-8';
    }
    if (buf === undefined || buf === null) buf = '';
    res.writeHead(status, h);
    res.end(buf);
}

/** Serves a local file with single-range `Range: bytes=a-b` support (206/416), as a stream server does. */
function sendRange(req, res, file, state) {
    let size;
    try { size = fs.statSync(file).size; } catch (e) { return send(res, 500, 'FIXTURE stream file missing'); }
    const h = { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    let start = 0, end = size - 1, status = 200;
    if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') { start = Math.max(0, size - Number(m[2])); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(size - 1, Number(m[2])); }
        if (start >= size || start > end) return send(res, 416, '', { 'Content-Range': 'bytes */' + size });
        status = 206;
        h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    }
    h['Content-Length'] = String(end - start + 1);
    if (state) state.log.push('range:' + start + '-' + end);
    res.writeHead(status, h);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start: start, end: end }).on('error', () => res.destroy()).pipe(res);
}

function basicOk(req, user, pass) {
    return req.headers.authorization === 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
}

// ---------- handlers per kind ----------

function jackettHandler(opts) {
    return function (req, res, ctx) {
        const m = /^\/api\/v2\.0\/indexers\/([^/]+)\/results$/.exec(ctx.path);
        if (!m) return send(res, 404, 'Not found');
        // Exact-case `apikey` or `passkey` query (RequiresApiKey); bad key → 401 empty body.
        const key = ctx.query.apikey !== undefined ? ctx.query.apikey : ctx.query.passkey;
        if (opts.apiKey && key !== opts.apiKey) return send(res, 401, '');
        const indexer = decodeURIComponent(m[1]);
        if (indexer !== 'all' && indexer !== 'status:healthy' && indexer !== 'fixture-a') return send(res, 404, 'Indexer is not configured');
        const q = ctx.query.Query || ctx.query.query || '';
        if (q === 'nothing') return send(res, 200, fixture('jackett/results_empty.json', ctx.origin), { 'Content-Type': 'application/json' });
        return send(res, 200, fixture('jackett/results_ok.json', ctx.origin), { 'Content-Type': 'application/json' });
    };
}

function jacredHandler(opts) {
    function keyOf(req, ctx) {
        if (ctx.query.apikey) return ctx.query.apikey;
        if (req.headers['x-api-key']) return req.headers['x-api-key'];
        const a = req.headers.authorization || '';
        return /^Bearer /.test(a) ? a.slice(7) : '';
    }
    return function (req, res, ctx) {
        if (ctx.path === '/api/v1.0/conf') {
            // public probe: apikey = valid or not required
            // MOCK assumption: the probe reads the key from the query or the X-Api-Key header (§8 decision 5:
            // "JacRed accepts both"); `opts.confQueryOnly` simulates a server that reads only the query.
            const key = ctx.query.apikey || (opts.confQueryOnly ? '' : req.headers['x-api-key']);
            const ok = !opts.apiKey || key === opts.apiKey;
            // `opts.confLegacy`: a classic JacRed (before the "jacred"/"version" fields) answers {"apikey": bool} only
            const name = opts.confLegacy ? (ok ? 'jacred/conf_legacy.json' : 'jacred/conf_legacy_badkey.json') : (ok ? 'jacred/conf.json' : 'jacred/conf_badkey.json');
            return send(res, 200, fixture(name, ctx.origin), { 'Content-Type': 'application/json' });
        }
        const m = /^\/api\/v2\.0\/indexers\/([^/]+)\/results$/.exec(ctx.path);
        if (!m) return send(res, 404, '');
        if (opts.apiKey && keyOf(req, ctx) !== opts.apiKey) return send(res, 401, '');
        const q = ctx.query.query || ctx.query.q || '';
        if (!q && !ctx.query.title && !ctx.query.title_original) return send(res, 200, fixture('jacred/results_empty.json'), { 'Content-Type': 'application/json' });
        if (q === 'nothing') return send(res, 200, fixture('jacred/results_empty.json'), { 'Content-Type': 'application/json' });
        return send(res, 200, fixture('jacred/results_ok.json', ctx.origin), { 'Content-Type': 'application/json' });
    };
}

function prowlarrHandler(opts) {
    return function (req, res, ctx) {
        if (ctx.path !== '/api/v1/search') return send(res, 404, '');
        const key = req.headers['x-api-key'] || ctx.query.apikey;
        if (opts.apiKey && key !== opts.apiKey) return send(res, 401, '');
        const q = ctx.query.query || '';
        if (q === 'nothing') return send(res, 200, fixture('prowlarr/search_empty.json'), { 'Content-Type': 'application/json' });
        if (q === 'fail400') return send(res, 400, fixture('prowlarr/400.json'), { 'Content-Type': 'application/json' });
        return send(res, 200, fixture('prowlarr/search_ok.json', ctx.origin), { 'Content-Type': 'application/json' });
    };
}

function torrserverHandler(opts, state) {
    const authOn = !!(opts.user || opts.pass);
    const authorized = req => !authOn || basicOk(req, opts.user, opts.pass);
    const deny = res => send(res, 401, '401 Unauthorized', { 'WWW-Authenticate': 'Basic realm=Authorization Required' });
    function linkHash(link) {
        if (/^[0-9a-fA-F]{40}$/.test(link)) return link.toLowerCase();
        const m = /xt=urn:btih:([0-9a-fA-F]{40})/.exec(link || '');
        if (m) return m[1].toLowerCase();
        if (/^https?:/.test(link || '')) return '3'.repeat(40); // FIXTURE: http links resolve to hash 333…
        return null;
    }
    return function (req, res, ctx) {
        if (ctx.path === '/echo') return send(res, 200, opts.legacy ? '1.1.77' : fixture('ts/echo.txt'), { 'Content-Type': 'text/plain' });
        if (ctx.path === '/settings') {
            if (!authorized(req)) return deny(res);
            return send(res, 200, fixture(opts.legacy ? 'ts/settings_get_legacy.json' : 'ts/settings_get.json'), { 'Content-Type': 'application/json' });
        }
        if (ctx.path === '/torrents') {
            if (!authorized(req)) return deny(res);
            let b;
            try { b = JSON.parse(ctx.body || '{}'); } catch (e) { return send(res, 400, { error: 'bad json' }); }
            if (b.action === 'add') {
                const h = linkHash(b.link);
                if (!h) return send(res, 400, { error: 'wrong link' });
                // Like MatriX: adding a hash that is already there returns the existing torrent and
                // keeps its title/data (the add does not take it over).
                if (state.torrents[h]) return send(res, 200, state.torrents[h].status);
                const t = fixtureJson('ts/torrents_add.json');
                t.hash = h; t.title = b.title || ''; t.data = b.data || ''; t.category = b.category || ''; t.poster = b.poster || '';
                delete t._fixture;
                state.torrents[h] = { status: t, polls: 0 };
                return send(res, 200, t);
            }
            if (b.action === 'get') {
                const e = state.torrents[String(b.hash || '').toLowerCase()];
                if (!e) return send(res, 404, '');
                e.polls++;
                if (e.polls > state.readyAfter) {
                    const ready = fixtureJson('ts/torrents_get_ready.json');
                    delete ready._fixture;
                    ['hash', 'title', 'data', 'category', 'poster'].forEach(k => { ready[k] = e.status[k]; });
                    return send(res, 200, ready);
                }
                return send(res, 200, e.status);
            }
            if (b.action === 'list') return send(res, 200, Object.keys(state.torrents).map(h => state.torrents[h].status));
            if (b.action === 'drop' || b.action === 'rem') {
                const h = String(b.hash || '').toLowerCase();
                state.log.push(b.action + ':' + h);
                if (b.action === 'rem') delete state.torrents[h];
                return send(res, 200, '');
            }
            if (b.action === 'wipe') { state.log.push('wipe'); return send(res, 200, ''); }
            return send(res, 400, { error: 'unknown action: "' + String(b.action) + '"' });
        }
        if (ctx.path === '/cache') {
            if (!authorized(req)) return deny(res);
            let b;
            try { b = JSON.parse(ctx.body || '{}'); } catch (e) { return send(res, 400, ''); }
            if (!state.torrents[String(b.hash || '').toLowerCase()]) return send(res, 404, '');
            return send(res, 200, fixture('ts/cache_get.json'), { 'Content-Type': 'application/json' });
        }
        if (/^\/stream(\/|$)/.test(ctx.path)) {
            // CINEDRIVE always authenticates /stream (§8 decision 3); the mock requires it when auth is on.
            if (!authorized(req)) return deny(res);
            const h = String(ctx.query.link || '').toLowerCase();
            const e = state.torrents[h];
            if (!e) return send(res, 500, { error: 'torrent connection timeout' });
            if (ctx.query.stat !== undefined) {
                const steps = fixtureJson('ts/stream_stat_progress.json').steps;
                const i = Math.min(state.statCalls++, steps.length - 1);
                const st = JSON.parse(JSON.stringify(e.status));
                const step = state.stallStat ? steps[0] : steps[i];
                st.preloaded_bytes = step[0]; st.preload_size = step[1]; st.stat = 2;
                // like MatriX.152 with a file smaller than its preload size (seen in tests/e2e/real_chain):
                // the preload ended early, preload_size still says the full size
                if (state.smallFile) { st.preloaded_bytes = 8126464; st.preload_size = 33554432; st.stat = state.smallFile === 'preloading' ? 2 : 3; }
                return send(res, 200, st);
            }
            if (ctx.query.preload !== undefined) { state.log.push('preload:' + h); return send(res, 200, ''); }
            if (ctx.query.play !== undefined) {
                // E2E (tests/e2e): a synthetic media file served with HTTP Range, as TorrServer streams.
                if (opts.streamFile) return sendRange(req, res, opts.streamFile, state);
                return send(res, 200, Buffer.alloc(1024, 7), { 'Content-Type': 'video/x-matroska' });
            }
            return send(res, 400, { error: 'FIXTURE: no mode' });
        }
        return send(res, 404, '');
    };
}

function tmdbHandler(opts) {
    const ROUTES = [
        [/^\/configuration$/, 'tmdb/configuration.json'],
        [/^\/genre\/movie\/list$/, 'tmdb/genre_movie_list.json'],
        [/^\/genre\/tv\/list$/, 'tmdb/genre_tv_list.json'],
        [/^\/movie\/(popular|top_rated|now_playing|upcoming)$/, 'tmdb/list_movies.json'],
        [/^\/tv\/(popular|top_rated|airing_today|on_the_air)$/, 'tmdb/list_tv.json'],
        [/^\/trending\/(movie|all)\/(day|week)$/, 'tmdb/list_movies.json'],
        [/^\/trending\/tv\/(day|week)$/, 'tmdb/list_tv.json'],
        [/^\/discover\/movie$/, 'tmdb/list_movies.json'],
        [/^\/discover\/tv$/, 'tmdb/list_tv.json'],
        [/^\/search\/multi$/, 'tmdb/search_multi.json'],
        [/^\/search\/movie$/, 'tmdb/list_movies.json'],
        [/^\/search\/tv$/, 'tmdb/list_tv.json'],
        [/^\/movie\/900001$/, 'tmdb/movie_details.json'],
        [/^\/movie\/900001\/(similar|recommendations)$/, 'tmdb/list_movies.json'],
        [/^\/tv\/800001$/, 'tmdb/tv_details.json'],
        [/^\/tv\/800001\/season\/1$/, 'tmdb/tv_season.json'],
        [/^\/person\/700001$/, 'tmdb/person.json']
    ];
    return function (req, res, ctx) {
        if (ctx.path.indexOf('/3/') !== 0) return send(res, 404, fixture('tmdb/error_404.json'));
        const p = ctx.path.slice(2);
        const auth = req.headers.authorization || '';
        const ok = (opts.apiKey && ctx.query.api_key === opts.apiKey) || (opts.token && auth === 'Bearer ' + opts.token);
        if (!ok) return send(res, 401, fixture('tmdb/error_401.json'), { 'Content-Type': 'application/json' });
        for (let i = 0; i < ROUTES.length; i++) {
            if (ROUTES[i][0].test(p)) return send(res, 200, fixture(ROUTES[i][1], ctx.origin), { 'Content-Type': 'application/json' });
        }
        return send(res, 404, fixture('tmdb/error_404.json'), { 'Content-Type': 'application/json' });
    };
}

const KINDS = { jackett: jackettHandler, jacred: jacredHandler, prowlarr: prowlarrHandler, torrserver: torrserverHandler, tmdb: tmdbHandler };

/**
 * @param {'jackett'|'jacred'|'prowlarr'|'torrserver'|'tmdb'} kind
 * @param {{apiKey?: string, token?: string, user?: string, pass?: string, legacy?: boolean, readyAfter?: number,
 *   host?: string, publicHost?: string, port?: number, tls?: {key: Buffer, cert: Buffer}, streamFile?: string,
 *   extra?: function(req, res, ctx): boolean}} [opts]
 *   host: listen address (default 127.0.0.1), publicHost: host in origins (default host); tls: serve https (E2E: TMDB needs https, ADR-0008);
 *   streamFile: TorrServer `/stream?play` serves this file with Range; extra: called first, true = handled
 */
function startMock(kind, opts) {
    const o = opts || {};
    const state = { torrents: {}, readyAfter: typeof o.readyAfter === 'number' ? o.readyAfter : 1, statCalls: 0, stallStat: false, log: [] };
    const handler = KINDS[kind](o, state);
    const requests = [];
    let overrides = [];
    const sockets = [];
    const host = o.host || '127.0.0.1';
    const scheme = o.tls ? 'https' : 'http';
    const onRequest = (req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const u = url.parse(req.url, true);
            const origin = scheme + '://' + (o.publicHost || host) + ':' + server.address().port;
            const ctx = { path: u.pathname, query: u.query, body: Buffer.concat(chunks).toString('utf8'), origin: origin, rawUrl: req.url };
            requests.push({ method: req.method, path: u.pathname, query: u.query, rawUrl: req.url, headers: req.headers, body: ctx.body });
            const ov = overrides.filter(x => x.match.test(u.pathname))[0];
            // consumed when matched (not when answered), so a delayed answer does not capture later requests
            if (ov && typeof ov.times === 'number' && --ov.times <= 0) overrides = overrides.filter(x => x !== ov);
            const run = () => {
                if (ov) {
                    if (ov.redirect) return send(res, ov.status || 302, '', { Location: ov.redirect });
                    if (ov.status || ov.body !== undefined) return send(res, ov.status || 200, ov.body, ov.headers);
                }
                try { if (!(o.extra && o.extra(req, res, ctx))) handler(req, res, ctx); } catch (e) { send(res, 500, 'FIXTURE mock error'); }
            };
            if (ov && ov.delayMs) setTimeout(run, ov.delayMs); else run();
        });
    };
    const server = o.tls ? require('https').createServer({ key: o.tls.key, cert: o.tls.cert }, onRequest) : http.createServer(onRequest);
    server.on('connection', s => { sockets.push(s); s.on('close', () => { const i = sockets.indexOf(s); if (i >= 0) sockets.splice(i, 1); }); });
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(o.port || 0, host, () => {
            const origin = scheme + '://' + (o.publicHost || host) + ':' + server.address().port;
            resolve({
                kind: kind,
                origin: origin,
                base: kind === 'tmdb' ? origin + '/3' : origin,
                requests: requests,
                state: state,
                /** @param {{match: RegExp, status?: number, body?: *, headers?: Object, delayMs?: number, times?: number, redirect?: string}} spec */
                override: spec => { overrides.push(spec); },
                clearOverrides: () => { overrides = []; },
                reset: () => { requests.length = 0; overrides = []; },
                close: () => new Promise(r => { sockets.forEach(s => s.destroy()); server.close(() => r()); })
            });
        });
    });
}

module.exports = { startMock: startMock, fixture: fixture, fixtureJson: fixtureJson, FIXTURES: FIXTURES };
