// SPDX-License-Identifier: MIT
'use strict';
// packages/providers: TMDB client, parser adapters (Jackett, JacRed, Prowlarr), TorrServer control
// client, SourceResult normalization, merge and the provider registry. Runs inside Core (Node 8).
// No I/O of its own: every client takes an injected `http.request(opts)` (packages/networking/http.js).
// Nothing is preset: every URL, key and credential comes from the user's settings (ADR-0007, ADR-0008).
const errors = require('./common/provider_errors');
const cancel = require('./common/cancel');
const sourceResult = require('./common/source_result');
const merge = require('./common/merge_results');
const titles = require('./common/release_title');
const infohash = require('./common/infohash');
const urls = require('./common/url_util');

module.exports = {
    ProviderError: errors.ProviderError,
    createCancelSource: cancel.createCancelSource,
    createProviderRegistry: require('./common/provider_registry').createProviderRegistry,
    createRateLimiter: require('./common/rate_limiter').createRateLimiter,
    createJackettAdapter: require('./jackett/jackett_adapter').createJackettAdapter,
    createJacredAdapter: require('./jacred/jacred_adapter').createJacredAdapter,
    createProwlarrAdapter: require('./prowlarr/prowlarr_adapter').createProwlarrAdapter,
    createTorrServerClient: require('./torrserver/torrserver_client').createTorrServerClient,
    torrserverFiles: require('./torrserver/torrserver_files'),
    createTmdbClient: require('./tmdb/tmdb_client').createTmdbClient,
    createImageUrlBuilder: require('./tmdb/tmdb_images').createImageUrlBuilder,
    makeSourceResult: sourceResult.makeSourceResult,
    publicView: sourceResult.publicView,
    mergeResults: merge.mergeResults,
    sortResults: merge.sortResults,
    parseReleaseTitle: titles.parseReleaseTitle,
    infohash: infohash,
    redactUrl: urls.redactUrl,
    normalizeBaseUrl: urls.normalizeBaseUrl
};
