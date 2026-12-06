# packages/providers

Runs inside Core (Node 8.16.2). No I/O of its own: every client takes `deps.http`, an object with
`request({method, url, headers, body, timeoutMs, maxBytes, signal})` → `{status, headers, body: Buffer}`
(`packages/networking/http.js`). Nothing is preset: all URLs, keys and credentials come from settings.

| Module | What |
|---|---|
| `common/provider_registry.js` | user's parser list (empty by default), priority, explicit failover (`backupFor`), per-provider deadline, cancel, merge + sort |
| `jackett/jackett_adapter.js` | Jackett JSON `/api/v2.0/indexers/{id}/results` (key in `apikey` query); auto-detects JacRed (`"jacred": true`) |
| `jacred/jacred_adapter.js` | JacRed mode of the above (key in `X-Api-Key`, `is_serial` always) + `/api/v1.0/conf` probe |
| `prowlarr/prowlarr_adapter.js` | Prowlarr `/api/v1/search` (key in `X-Api-Key`), torrents only, magnet from `infoHash` |
| `torrserver/torrserver_client.js` | MatriX probe, add/get/list/drop/rem (own torrents only; `add` never claims a torrent that was already there, keyed torrent URLs need `allowKeyedTorrentUrl`, ADR-0016), cache, file wait, `/stream` URL + headers, preload |
| `torrserver/torrserver_files.js` | `file_stats` → video files, natural sort, subtitles, season/episode per file |
| `tmdb/tmdb_client.js`, `tmdb/tmdb_images.js` | TMDB v3 with the user's key (v3 query / v4 Bearer), limiter 20 req/s ≤ 6, 429 backoff, image URLs |
| `common/source_result.js`, `common/release_title.js`, `common/merge_results.js` | SourceResult (API_COMPATIBILITY §5.1, ADR-0015), title heuristics (§5.3), dedupe (§5.4) |
| `common/scoped_http.js` | one origin + its credentials; same-origin redirects only; error mapping; redacted logging |

Errors are `ProviderError` with `code` in CONFIG, AUTH, TIMEOUT, CANCELED, TOO_BIG, NETWORK, HTTP,
BAD_JSON, BAD_RESPONSE, REDIRECT, UNSUPPORTED, NOT_OWNED, NOT_FOUND, RATE_LIMITED. Messages contain
redacted URLs only (host + path).

Tests: `packages/providers/test/` (unit + contract tests against `tests/contract/mock_servers.js`, which
serves the synthetic files in `fixtures/providers/`).
