// SPDX-License-Identifier: MIT
'use strict';
// Contract tests: TMDB client against the MOCK TMDB server (FIXTURE data). The client requires an HTTPS
// host, so the test transport maps https://api.themoviedb.org to the loopback mock.
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('./lib/node_http_adapter');
const { createTmdbClient, OFFICIAL_API_BASE } = require('../tmdb/tmdb_client');
const { createImageUrlBuilder } = require('../tmdb/tmdb_images');
const { createCancelSource } = require('../common/cancel');

const KEY = 'FIXTURE-tmdb-v3-key';
const TOKEN = 'eyJGSVhUVVJFIn0.FIXTUREpayload.fakeSignature';
const FAKE = 'https://api.themoviedb.org';

function rejects(p, code) {
    return p.then(() => { throw new Error('expected rejection ' + code); }, e => { assert.strictEqual(e.code, code, e.message); return e; });
}

describe('contract: TMDB client', () => {
    let mock, other;
    before(() => Promise.all([startMock('tmdb', { apiKey: KEY, token: TOKEN }), startMock('tmdb', { apiKey: KEY })]).then(m => { mock = m[0]; other = m[1]; }));
    after(() => Promise.all([mock.close(), other.close()]));
    let lines;
    const make = (extra, deps) => {
        lines = [];
        const map = {};
        map[FAKE] = mock.origin;
        map['https://other.fixture.invalid'] = other.origin;
        return createTmdbClient(Object.assign({ credential: KEY, language: 'ru-RU' }, extra || {}),
            Object.assign({ http: createNodeHttpAdapter({ map: map }), log: (l, m, f) => lines.push(l + ' ' + m + ' ' + JSON.stringify(f)), sleep: () => Promise.resolve() }, deps || {}));
    };

    it('needs a user key; defaults to the official API host; an address option is ignored', () => {
        assert.throws(() => createTmdbClient({ credential: '' }, { http: createNodeHttpAdapter() }), e => e.code === 'CONFIG');
        assert.strictEqual(createTmdbClient({ credential: KEY }, { http: createNodeHttpAdapter() }).apiBase, OFFICIAL_API_BASE);
        assert.strictEqual(createTmdbClient({ credential: KEY, apiBaseUrl: 'https://evil.fixture.invalid/3' }, { http: createNodeHttpAdapter() }).apiBase, OFFICIAL_API_BASE);
    });

    it('v3 key goes in api_key, with language; no Authorization header', () => {
        mock.reset();
        return make().configuration().then(() => {
            const r = mock.requests[0];
            assert.strictEqual(r.path, '/3/configuration');
            assert.strictEqual(r.query.api_key, KEY);
            assert.strictEqual(r.query.language, 'ru-RU');
            assert.strictEqual(r.headers.authorization, undefined);
            assert.ok(lines.join('\n').indexOf(KEY) < 0, 'key never logged');
        });
    });

    it('v4 token goes in Authorization: Bearer; never in the URL', () => {
        mock.reset();
        const c = make({ credential: TOKEN });
        assert.strictEqual(c.kind, 'v4');
        return c.genres('movie').then(g => {
            assert.strictEqual(g.genres.length, 3);
            const r = mock.requests[0];
            assert.strictEqual(r.headers.authorization, 'Bearer ' + TOKEN);
            assert.strictEqual(r.query.api_key, undefined);
            assert.ok(r.rawUrl.indexOf(TOKEN) < 0);
        });
    });

    it('lists: popular, top rated, now playing, upcoming, trending, airing; adult items removed', () => {
        const c = make();
        return Promise.all([c.popular('movie'), c.topRated('tv', 2), c.nowPlaying(), c.upcoming(), c.trending('movie', 'day'),
            c.trending('tv', 'week'), c.airingToday(), c.onTheAir()]).then(r => {
            assert.deepStrictEqual(r[0].results.map(x => x.id), [900001, 900002]);
            assert.strictEqual(r[1].results[0].id, 800001);
            assert.ok(r.every(x => x.results.every(i => i.adult !== true)));
            const paths = mock.requests.slice(-8).map(q => q.path).sort();
            assert.deepStrictEqual(paths, ['/3/movie/now_playing', '/3/movie/popular', '/3/movie/upcoming', '/3/trending/movie/day',
                '/3/trending/tv/week', '/3/tv/airing_today', '/3/tv/on_the_air', '/3/tv/top_rated']);
        });
    });

    it('discover by genre: whitelisted filters, include_adult=false', () => {
        mock.reset();
        return make().byGenre('movie', 18, 2).then(() => make().discover('tv', { with_genres: '18', evil: 'x', sort_by: 'vote_count.desc' })).then(() => {
            const a = mock.requests[0].query, b = mock.requests[1].query;
            assert.strictEqual(mock.requests[0].path, '/3/discover/movie');
            assert.strictEqual(a.with_genres, '18');
            assert.strictEqual(a.page, '2');
            assert.strictEqual(a.include_adult, 'false');
            assert.strictEqual(b.evil, undefined);
            assert.strictEqual(b.sort_by, 'vote_count.desc');
        });
    });

    it('search multi (and per type)', () => {
        mock.reset();
        const c = make();
        return c.searchMulti('The General').then(r => {
            assert.deepStrictEqual(r.results.map(x => x.media_type), ['movie', 'tv', 'person']);
            assert.strictEqual(mock.requests[0].query.query, 'The General');
            assert.strictEqual(mock.requests[0].query.include_adult, 'false');
            return Promise.all([c.searchMovie('x'), c.searchTv('x')]);
        }).then(() => rejects(c.searchMulti('  '), 'CONFIG'));
    });

    it('details append credits, similar, recommendations; season; person; genres', () => {
        mock.reset();
        const c = make();
        return c.details('movie', 900001).then(d => {
            assert.strictEqual(mock.requests[0].query.append_to_response, 'credits,similar,recommendations,external_ids');
            assert.strictEqual(d.credits.cast[0].name, 'Fixture Person');
            assert.deepStrictEqual(d.similar.results.map(x => x.id), [900002], 'adult removed from similar');
            assert.strictEqual(d.recommendations.results.length, 1);
            return c.details('tv', 800001);
        }).then(tv => {
            assert.strictEqual(tv.number_of_seasons, 2);
            return c.season(800001, 1);
        }).then(s => {
            assert.strictEqual(s.episodes.length, 8);
            return c.person(700001);
        }).then(p => {
            assert.strictEqual(p.combined_credits.cast.length, 1);
            assert.strictEqual(mock.requests[mock.requests.length - 1].query.append_to_response, 'combined_credits');
            return c.genres('tv');
        }).then(g => assert.strictEqual(g.genres.length, 2));
    });

    it('bad arguments reject (never throw synchronously)', () => {
        const c = make();
        return rejects(c.details('show', 1), 'CONFIG').then(() => rejects(c.season(800001, -1), 'CONFIG'))
            .then(() => rejects(c.details('movie', 'abc'), 'CONFIG')).then(() => rejects(c.trending('people', 'day'), 'CONFIG'));
    });

    it('401 → AUTH without the key in the message or logs', () => {
        const bad = 'FIXTURE-wrong-tmdb-key';
        return rejects(make({ credential: bad }).configuration(), 'AUTH').then(e => {
            assert.ok(e.message.indexOf(bad) < 0);
            assert.ok(lines.join('\n').indexOf(bad) < 0);
        });
    });

    it('404 → NOT_FOUND', () => rejects(make().details('movie', 123), 'NOT_FOUND'));

    it('429: pauses the limiter, honours Retry-After, retries, then succeeds', () => {
        mock.reset();
        mock.override({ match: /\/movie\/popular$/, status: 429, headers: { 'Retry-After': '0' }, body: '{}', times: 2 });
        const slept = [];
        const c = make({}, { sleep: ms => { slept.push(ms); return Promise.resolve(); } });
        return c.popular('movie').then(r => {
            assert.strictEqual(r.results.length, 2);
            assert.strictEqual(mock.requests.length, 3);
            assert.deepStrictEqual(slept, [0, 0]);
        });
    });

    it('429 without Retry-After backs off exponentially; gives up with RATE_LIMITED', () => {
        mock.override({ match: /\/movie\/popular$/, status: 429, body: '{}', times: 10 });
        const slept = [];
        const c = make({ maxRetries: 3 }, { sleep: ms => { slept.push(ms); return Promise.resolve(); } });
        return rejects(c.popular('movie'), 'RATE_LIMITED').then(() => {
            assert.deepStrictEqual(slept, [1000, 2000, 4000]);
            mock.clearOverrides();
        });
    });

    it('never more than 6 requests in flight', () => {
        mock.override({ match: /\/movie\/upcoming$/, delayMs: 60, times: 1000 });
        const c = make({ ratePerSec: 1000 });
        const jobs = [];
        for (let i = 0; i < 14; i++) jobs.push(c.upcoming(1));
        return Promise.all(jobs).then(() => {
            assert.strictEqual(c.stats().maxActiveSeen, 6);
            mock.clearOverrides();
        });
    });

    it('cancel → CANCELED', () => {
        mock.override({ match: /\/movie\/top_rated$/, delayMs: 500, times: 1 });
        const src = createCancelSource();
        const p = make().topRated('movie', 1, { signal: src.signal });
        setTimeout(() => src.cancel(), 30);
        return rejects(p, 'CANCELED');
    });

    it('cross-origin redirect is refused (key stays on its origin)', () => {
        other.reset();
        mock.override({ match: /\/configuration$/, status: 302, redirect: 'https://other.fixture.invalid/3/configuration', times: 1 });
        return rejects(make().configuration(), 'REDIRECT').then(() => assert.strictEqual(other.requests.length, 0));
    });

    it('image URLs: official host, sizes from /configuration, no key', () => {
        const c = make();
        return c.configuration().then(() => {
            const u = c.imageUrl('/fixturePoster1.jpg', 'poster', 300);
            assert.strictEqual(u, 'https://image.tmdb.org/t/p/w342/fixturePoster1.jpg', 'configuration host is not followed');
            assert.strictEqual(c.imageUrl('/fixtureBackdrop1.jpg', 'backdrop', 1920), 'https://image.tmdb.org/t/p/w1280/fixtureBackdrop1.jpg');
            assert.strictEqual(c.imageUrl('../etc/passwd', 'poster', 300), null);
            assert.strictEqual(c.imageUrl(null, 'poster', 300), null);
        });
    });

    it('image URLs: an image base option is ignored (ADR-0031)', () => {
        assert.strictEqual(createImageUrlBuilder({ imageBaseUrl: 'https://img.fixture.invalid/t/p/' }).url('/a.jpg', 'still', 300), 'https://image.tmdb.org/t/p/w300/a.jpg');
    });

    it('redirects of every kind to another host, port or to http are refused and nothing is sent there', async () => {
        for (const to of ['https://other.fixture.invalid/3/configuration', 'http://api.themoviedb.org/3/configuration', 'https://api.themoviedb.org:8443/3/configuration',
            'https://api.themoviedb.org@other.fixture.invalid/3/', '//other.fixture.invalid/3/', 'https://image.tmdb.org/3/']) {
            other.reset();
            mock.override({ match: /\/configuration$/, status: 307, redirect: to, times: 1 });
            const e = await make().configuration().then(() => null, x => x);
            assert.ok(e && (e.code === 'REDIRECT' || e.code === 'HTTP'), to + ' ' + (e && e.code));
            assert.strictEqual(other.requests.length, 0, to);
            mock.clearOverrides();
        }
    });
});

describe('TMDB transport lock (tmdb_hosts.js, ADR-0031)', () => {
    const { onlyHost, API_HOST, IMAGE_HOST } = require('../tmdb/tmdb_hosts');
    it('only https://<exact host>:443 passes; anything else is refused before the transport', async () => {
        const sent = [];
        const h = onlyHost({ request: o => { sent.push(o); return Promise.resolve({ status: 200, headers: {}, body: Buffer.alloc(0) }); } }, API_HOST);
        for (const u of ['http://api.themoviedb.org/3/x', 'https://api.themoviedb.org.evil.invalid/3/x', 'https://evil.invalid/api.themoviedb.org', 'https://api.themoviedb.org:444/3/x',
            'https://u:p@api.themoviedb.org/3/x', 'https://api.themoviedb.org@evil.invalid/', 'https://www.themoviedb.org/3/x', 'https://image.tmdb.org/3/x', 'https://127.0.0.1/3/x', 'https://api.themoviedb.org./3/x', '', undefined]) {
            const e = await h.request({ url: u }).then(() => null, x => x);
            assert.ok(e && e.code === 'EHTTP', String(u));
        }
        assert.strictEqual(sent.length, 0);
        await h.request({ url: 'https://api.themoviedb.org/3/x', followRedirects: true, ca: 'FIXTURE', agent: {}, lookup: () => {}, rejectUnauthorized: false });
        assert.deepStrictEqual(sent, [{ followRedirects: false, url: 'https://api.themoviedb.org/3/x' }]);
        assert.throws(() => onlyHost({}, 'evil.invalid'), TypeError);
        assert.ok(onlyHost({}, IMAGE_HOST));
    });
    it('an answer whose final URL is another host is refused', async () => {
        const h = onlyHost({ request: () => Promise.resolve({ status: 200, url: 'https://evil.invalid/' }) }, API_HOST);
        assert.strictEqual((await h.request({ url: 'https://api.themoviedb.org/3/x' }).then(() => ({}), x => x)).code, 'EHTTP');
    });
});
