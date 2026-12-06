<!-- SPDX-License-Identifier: MIT -->
# CINEDRIVE Core API (UI ↔ Core on `core.sock`), proto 1, API 1.1.0

The contract between the UI app and `cinedrive-core`. The **code is the normative table**:
[`packages/core_api/schemas.js`](../packages/core_api/schemas.js) (methods, events, errors, limits),
[`core_api_types.js`](../packages/core_api/core_api_types.js) (shared shapes),
[`core_api_settings.js`](../packages/core_api/core_api_settings.js) (settings keys and rules).
This document explains it. Decisions: [ADR-0021](adr/0021-core-api-contract-v1.md); envelope:
[ADR-0012](adr/0012-core-ipc-http-details.md) §2; architecture: [ARCHITECTURE.md](ARCHITECTURE.md) §4-5.

Status (0.1.0): **implemented by the real Core** (`services/cinedrive-core` + `packages/core`,
`packages/core/core_api.js` serves the whole method table, ADR-0025) and by the FAKE Core
(`dev/fake_core.js`). Tested on the desk and in Docker only; nothing here was run on a car.

## 1. Who uses what

| Side | Module | Job |
|---|---|---|
| UI | `packages/core_api/core_client.js` | `connectCore()`, `call()`, `findSources()`, `cancel()`; validates args before sending and every reply/event before screens see them |
| Core | `schemas.serverSchemas()` | ipc_server command table skeleton (`schema`, `timeoutMs`); Core adds `handle` |
| Tests | `packages/core_api/test/contract_suite.js` | data-independent contract tests for any server (fake now, real Core later) |
| Emulator | `dev/fake_core.js` | whole contract from a synthetic FIXTURE catalogue (§10) |

## 2. Transport and envelope (unchanged, ADR-0012 §2)

- Unix stream socket, UTF-8 JSON, one object per line, **≤ 64 KiB per line** (longer closes the
  connection with `{"ev":"error","code":"too_long"}`).
- First message `{"cmd":"hello","proto":1,"app":"cinedrive","version":"0.1.0"}`; reply event
  `{"ev":"hello","proto":1,"version":"…","caps":[…]}`. `caps` contains the families
  `settings catalog image sources playback library diag cancel`, `api/1.0` and (since 1.1) `api/1.1`. A command before
  hello or a different `proto` → `{"ev":"error","code":"proto"}` and close (UI: "update required").
- Request `{"id":<u32>,"cmd":"<method>", …args}`; reply `{"ev":"reply","id","ok":true,"data"}` or
  `{"ev":"reply","id","ok":false,"err","detail"?}`; events `{"ev":"<name>","seq":n, …}` (`seq`
  strictly increasing per connection, gaps possible after coalescing).
- **Argument names never use `id`, `cmd`, `ev`, `seq`** (flat envelope). Hence `tmdbId`,
  `personId`, `entryId`, `cancel {target}`.
- Unknown fields in requests are dropped (not an error); unknown events must be ignored by the UI
  (minor versions add events and fields). `strict` validation is for tests only.

### 2.1 Versioning

`PROTO` (1) is the wire major: bump = incompatible, connection refused. `API_VERSION` (semver)
describes this table: a minor bump adds methods/fields/events/enum values a 1.0 client can ignore;
removing or changing anything is a major bump (new `PROTO`).

**1.1.0** (0.1.2, additive; network diagnostics after the first car test, where TMDB and a parser
showed «Сервер недоступен» while a TorrServer by IP address worked; the inferred cause is name
resolution, see §9.1):

- `settings.test` status `dns` and reply fields `cause`, `clockSuspect` (§4);
- reply error code `dns` (§2.3); `tls` is now really sent for certificate failures of TMDB and
  parsers (1.0 Cores reported them as `unreachable`);
- `net.state` fields `cached`, `reason`, `cause`, `clockSuspect` (§9);
- `diag.status.net` details and `diag.status.runtime` (§9); new method `diag.net` (§9).

A 1.0 UI is **not** fully compatible with a 1.1 Core: its `core_client` validates every reply
against its own schema, whose `settings.test` status enum has no `dns`, so such a reply is rejected
as `bad_reply` (checked against the 0.1.1 schema: `data.status: not one of the allowed values`).
App and Core must therefore be updated together; `mgu-repo.json` pins `requires["cinedrive-d"]` to
the app version, which enforces this for Store installs. Error *codes* are not validated by the 1.0
client: an unknown reply error code such as `dns` reaches the 1.0 UI as a generic error.

### 2.2 Timeouts and cancellation

- Core times out each request at the method's `timeoutMs` (default 10 s; catalog 15 s;
  `settings.test` 20 s; `image.get` 20 s; `playback.files/prepare` 100 s) and replies `timeout`.
  The client waits `timeoutMs + 2 s` (`clientTimeoutMs()`).
- `cancel {target}`: `target` is the **request id** of an in-flight request (→ that request is
  answered `canceled`) or of a running `sources.find` (→ `sources.done {canceled:true}`). Reply
  `{canceled:true|false}` (false: unknown or already finished). Closing the connection cancels
  everything of that connection. `core_client.call(..., {signal})` sends `cancel` when the signal
  aborts.
- At most 32 requests in flight per connection (`busy` beyond).

### 2.3 Errors

`err` codes (`schemas.ERRORS`): envelope `unknown_cmd`, `bad_args` (detail `field: reason`),
`bad_state`, `busy`, `timeout`, `too_large`, `internal`, `read_only`; domain `canceled`,
`not_configured` (detail `tmdb` | `parsers` | `torrserver`), `auth`, `unreachable`, `tls`, `dns` (1.1),
`rate_limited`, `upstream`, `not_found`, `expired`, `no_video`, `player_down`, `consent_required`.
`detail` names a service or field, never a URL, key, header or body (ARCHITECTURE §9.2).
Network failures: `dns` = the host name could not be resolved (on the car: no uplink lease, or the
lease's DNS server did not answer); `tls` = certificate or TLS handshake failure; `unreachable` =
anything else at connection level (refused, reset, no route). The low-level code is not in the error
envelope; it is in `net.state.cause` (TMDB), `diag.status.net.errors` (per service) and in
`settings.test.cause`. Client-side
codes: `bad_args` (refused before sending), `bad_reply`/`bad_event` (Core broke the contract),
`ETIMEDOUT`, `ECLOSED`.

### 2.4 Size limits (`schemas.LIMITS`)

| Item | Limit |
|---|---|
| line | 64 KiB; Core keeps replies/events ≤ 60 000 bytes (`replyBudgetBytes`) |
| query / title / URL | 256 / 512 / 2048 chars (ARCHITECTURE §4.2) |
| catalog page | 20 cards, card `overview` ≤ 300 chars |
| details | overview ≤ 2000, cast ≤ 20, crew ≤ 10, recommendations ≤ 20, seasons ≤ 100 |
| season | ≤ 40 episodes per reply (`offset`/`limit`), episode overview ≤ 300 |
| person | biography ≤ 2000, credits ≤ 60 |
| sources | ≤ 25 results per `sources.partial`, ≤ 500 per search |
| files | ≤ 500 per torrent |
| image | ≤ 1024 x 1024 px (renderer limit) |

Per-field caps alone can exceed one line for `catalog.details` (tested): Core also trims by bytes,
in this order: recommendations, crew, cast, then the overview.

## 3. Shared shapes (`core_api_types.js`)

- `item` `{tmdbType:'movie'|'tv', tmdbId, season?, episode?}` (strict). Keys (ADR-0005):
  `movie:603`, `tv:1399` (title), `tv:1399:s1e2` (episode).
- Card `{tmdbType:'movie'|'tv'|'person', tmdbId, title, originalTitle?, year?, posterPath?,
  backdropPath?, profilePath?, rating?, genreIds?, overview?, character?, knownFor?}`. Persons use
  `profilePath`; for them `tmdbId` is the person id.
- Page `{page, totalPages, totalResults, items:[Card]}`.
- Image paths are TMDB file paths (`/abc.jpg`, pattern `^/[A-Za-z0-9._-]{1,200}$`); the UI never
  builds image URLs (it has no network) and asks `image.get`.
- Dates `YYYY-MM-DD`; times `*Ms` are milliseconds; `*At` are Core wall-clock epoch ms (display
  only: car clocks step).
- Display text: Core strips control characters; only long texts (overview, biography) keep `\n`.

## 4. Settings

`settings.get` → `{values, schemaVersion}`; `settings.set {values:{key:value}}` →
`{values, changed:[keys]}` (all-or-nothing, emits `settings.changed {keys, values}` to every
connection); `settings.schema` → `{schemaVersion, consentVersion, keys:[{key, type, default, group,
values?, min?, max?, pattern?, secret?, fields?, of?}]}` for building forms;
`settings.test {kind, entryId?}` → `{kind, entryId?, status, latencyMs?, version?, detail?, cause?, clockSuspect?}`.

| Key | Type / default | Notes |
|---|---|---|
| `ui.language` | `ru`\|`en`, `ru` | |
| `tmdb.key` | secret, `""` | user's v3 key or v4 read token (ADR-0008); used only when the build has no built-in key (ADR-0026); the 0.1.1 UI no longer sets it |
| `tmdb.apiBase`, `tmdb.imageBase` | https base URL, `""` | `""` = official hosts; no query/fragment/userinfo |
| `tmdb.language` | `ru-RU`\|`en-US` | |
| `parsers` | list ≤ 8 of `{entryId, type: jackett\|jacred\|prowlarr, name?, url, apiKey (secret), enabled, priority}`, `[]` | `priority` 0..100, lower first |
| `parser.timeoutS` | 15/30/60/90/120, 15 | API_COMPATIBILITY §6 |
| `torrservers` | list ≤ 4 of `{entryId, name?, url, user?, password (secret), primary}`, `[]` | exactly one `primary` when non-empty |
| `torrserver.saveToDb` | bool, false | |
| `torrserver.keyedLinkConsent` | bool, false | standing consent for keyed torrent links (ADR-0016) |
| `player.resume`, `player.autoNext` | bool, true | |
| `player.seekStepS` | 5/10/15/30/60, 10 | |
| `player.audioLang` | auto/ru/en/original, auto | |
| `player.maxResolution` | 720p/1080p/2160p, 1080p | feeds the Source Selection Engine |
| `player.allowHevc` | bool, false | HEVC gated (ADR-0003) |
| `playback.drivingMode` | `pause`\|`audioOnly`\|`videoForPassengers`, `pause` | ADR-0020 |
| `playback.vimConsent` | `{version, acceptedAt}` or absent | set `{version:N}` (Core stamps `acceptedAt`), `{version:0}` revokes |
| `playback.vimArmed` | bool, false | |
| `cache.maxMB` | 32/64/128/256/512, 128 | TMDB JSON + decoded images |

Rules:
- **Secrets are write-only.** `tmdb.key` reads as `{set:bool}`; list secrets read as `apiKeySet` /
  `passwordSet`. In `settings.set`, a list item that omits its secret keeps the stored one of the
  same `entryId`; `""` clears it. List items are not strict, so the UI may send back what it read.
- Base URLs: http/https, ≤ 2048, no userinfo, no query, no fragment (keys go in the secret fields).
- **Driving mode** (ADR-0020), `core_api_settings.normalize()` then `crossCheck()`:
  `videoForPassengers` needs a consent of the current `CONSENT_VERSION` (else `bad_state`);
  `vimArmed:true` needs mode 3 and consent (else `bad_state`); switching away from mode 3 or
  revoking consent always succeeds and disarms; revoked/outdated consent drops mode 3 to `pause`.
  **Core cannot see the park state**: the UI sends consent and arming only while its park gate says
  parked (ADR-0020 "only while parked"); Core stores. Import never carries consent or `vimArmed`.
  Unverified on car: the whole park gate and drive lock.
- `settings.test` probes the **saved** entry (the UI cannot send secrets it cannot read):
  `status` ∈ `ok auth unreachable timeout tls dns rate_limited bad_response not_configured not_found`.
  1.1: for a failure `cause` is the low-level code when there is one (`ENOTFOUND`, `EAI_AGAIN`,
  `ETIMEOUT` (lease DNS query), `ESERVFAIL`, `ECONNREFUSED`, `ECONNRESET`, `EHOSTUNREACH`,
  `ENETUNREACH`, `ETIMEDOUT`, `CERT_HAS_EXPIRED`, `CERT_NOT_YET_VALID`,
  `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `SELF_SIGNED_CERT_IN_CHAIN`,
  `ERR_TLS_CERT_ALTNAME_INVALID`, `EPROTO`, ...; always `^[A-Z0-9_]{1,40}$`), and `detail` repeats it
  unless something more specific applies (`not TorrServer MatriX`, `redirect to another host`,
  `HTTP <status>`). `clockSuspect: true` when the failure is a certificate date error and the head
  unit's clock is before this build's date (`packages/core/clock_floor.js`), or the certificate is
  "not yet valid" at all. A JacRed whose `/api/v1.0/conf` answers only `{"apikey": bool}` (classic
  JacRed) is accepted as JacRed (1.1; before, such servers were `bad_response` "unsupported server").

## 5. Catalog and images

| Method | Args | Reply |
|---|---|---|
| `catalog.home` | – | `{rows:[{rowId, title, kind: poster\|backdrop\|continue, source: tmdb\|library, tmdbType?}]}` |
| `catalog.row` | `rowId, page=1` | Page |
| `catalog.search` | `query (1..256), page=1, kind=multi\|movie\|tv\|person` | Page (persons as cards) |
| `catalog.details` | `tmdbType, tmdbId` | Details (+ `bookmarked`, `progress` for movies, `lastEpisode` for shows) |
| `catalog.season` | `tmdbId, season, offset=0, limit=40` | `{…, totalEpisodes, offset, episodes:[{episode, name, overview?, airDate?, runtimeMin?, stillPath?, rating?, progress?}]}` |
| `catalog.person` | `personId` | `{personId, name, biography?, birthday?, deathday?, placeOfBirth?, profilePath?, knownFor?, credits:[Card]}` |
| `catalog.genres` | `tmdbType` | `{tmdbType, genres:[{id, name}]}` |
| `catalog.discover` | `tmdbType, page, genreIds?, year?, minRating?, sortBy=popularity\|rating\|release\|votes, originalLanguage?` | Page |
| `image.get` | `path, size (w92…original), w?, h?, fit=cover\|contain\|none` | `{key, file, w, h, stride, bytes, format:'rgba8888', premultiplied:true}` |

Row ids: TMDB rows `trending_week now_playing popular_movie popular_tv top_rated_movie top_rated_tv
upcoming airing_today`, genre rows `genre:<movie|tv>:<genreId>`, library rows `continue bookmarks
history`. Library rows work without a TMDB key; TMDB rows need it (`not_configured tmdb`).
Core caches TMDB JSON ≤ 7 days (FEATURE_PARITY §2) and returns localized text with the `en`
fallback for empty overviews (R-6a).

`image.get`: Core fetches the TMDB image (official host or the user's `tmdb.imageBase`), decodes
JPEG/PNG (input ≤ 2 MiB), scales (`cover` = exactly `w`x`h` cropped; `contain` = inside the box;
`none` = natural size of the bucket), premultiplies, and writes `<imgDir>/<key>.rgba` (0640, group
A on the car, ARCHITECTURE §6.4). `bytes == w*h*4 == stride*h`. The UI reads the file **right
away** (Core may evict older files LRU within `cache.maxMB`) and checks the size; on ENOENT it asks
again. `key` is stable for the same `(path, size, w, h, fit)`.

## 6. Sources and the Source Selection Engine

`sources.find {tmdbType, tmdbId, season?, episode?}` replies at once
`{searchId, providers:[ProviderStatus pending], title, year?}` where **`searchId` = the request
id**. Core looks up the titles/year itself (details cache), fans out to every enabled parser
(ordered by `priority`, `parser.timeoutS`), and streams:

- `sources.partial {searchId, providerId, results:[Source] ≤ 25, provider:ProviderStatus}` — new or
  updated results; a `sourceId` seen before **replaces** the earlier one (merge across providers,
  API_COMPATIBILITY §5.4). An empty `results` with a final provider status is allowed.
- `sources.done {searchId, canceled, total, providers:[ProviderStatus]}` — exactly once.

The reply is sent before any event of that search; `core_client.findSources()` registers listeners
before sending, so nothing is lost. ProviderStatus `{providerId (= entryId), type, name?, status:
pending|ok|empty|error|timeout|canceled, count, ms?, error?}`.

Source (UI-safe view of SourceResult, API_COMPATIBILITY §5.1): `{sourceId, providerId, title,
tracker, size?, sizeText?, seeders?, leechers?, publishDate?, quality:{resolution?, source?, hdr?,
is3d}, vcodec?, acodec[], audioChannels?, languages[], voices[], season[], episode?, verdict, rank}`.
**No magnet, infohash, torrent URL or details URL** reaches the UI; Core keeps them by `sourceId`
(at least until the connection closes or 2000 newer sources; then `expired`).

Verdict `{level: ok|warn|unsupported|unknown, score −1000..1000, reasons:[{code, severity:
info|plus|minus|block, detail?}] ≤ 16}`. The UI shows `level` as the badge and the reasons as
localized lines (codes are stable; `detail` is a short token like `hevc`, `2160p`). Codes:
`h264_ok hevc_gated hevc_10bit av1 vp9 mpeg2 xvid codec_unknown res_over_1080 res_ok hdr
dolby_vision is_3d aac_ok audio_ac3 audio_eac3 audio_dts audio_truehd audio_atmos audio_unknown
audio_multichannel container_unknown container_ok remux_huge size_huge size_unknown no_seeders
low_seeders old_release season_pack episode_match episode_mismatch season_mismatch lang_match
lang_unknown keyed_link`. Default sort: `rank` ascending (engine order). The engine itself
(rules from ADR-0003 HEVC gate, ADR-0004 AAC-only car audio, PLAYER.md SW decode ≤ 1080p,
`player.maxResolution`, `player.allowHevc`) is Core/provider work; `dev/fake_core/fixture_sources.js`
has an illustrative version. Verdicts are predictions from release titles, **unverified on car**.

## 7. Playback

1. `playback.files {sourceId, consentKeyedLink=false}` → `{sourceId, files:[{fileIndex (1-based),
   name, size, isVideo, season?, episode?}], suggested?}`. Core adds the torrent to the primary
   TorrServer (magnet/infohash preferred, API_COMPATIBILITY §1), waits for metadata (up to ~90 s),
   emits `playback.progress {sourceId, stage: adding|metadata|preloading|opening, percent?, peers?,
   speedBps?}`. A keyed torrent link (ADR-0016) without `consentKeyedLink` or
   `torrserver.keyedLinkConsent` → `consent_required`.
2. `playback.prepare {sourceId, item, fileIndex?, title?, startMs?, consentKeyedLink}` →
   - `{status:'choose_file', files}` when `fileIndex` is absent and Core cannot pick one file
     (several non-sample videos, no episode match); the UI shows the picker and calls again;
   - `{status:'ready', session, expiresInMs, startMs, file}`: Core built the stream URL
     (API_COMPATIBILITY §8 decision 2) and sent `session.open {session, url, auth?, title, ttlMs}`
     on `player-ctl.sock` (docs/PLAYER_CLIENT.md §3). `startMs` absent in the request = stored
     progress when `player.resume` and not watched, else 0.
   - `player_down` when player-ctl is not reachable.
3. The UI sends `open {session, startMs, autoplay}` on `player.sock` within `expiresInMs` (60 s,
   one use). **The UI never sees the URL or the TorrServer credentials.**
4. While playing, the UI saves `library.progress.save` every 10 s and on pause/stop/end
   (ARCHITECTURE §5.3 step 5).

## 8. Library

| Method | Args | Reply / rule |
|---|---|---|
| `library.bookmark.add` | `item, title, posterPath?, year?` | `{key, count, evicted}`; stores ids, title, poster path, year only (TMDB cache rule) |
| `library.bookmark.remove` | `item` | `{removed}` |
| `library.bookmark.list` | `limit≤100, offset` | `{items:[{key, item, title, posterPath?, year?, addedAt?}], total}` newest first |
| `library.progress.save` | `item, posMs, durationMs, title?, posterPath?, year?` | `{key, watched}`; also moves the title to the top of history |
| `library.progress.get` | `item` | `{key, found, posMs?, durationMs?, watched?, updatedAt?}` |
| `library.history.list` | `limit≤100, offset` | `{items:[HistoryEntry], total}` one entry per title, newest first |
| `library.history.remove` | `item` | `{removed}` (progress records stay) |
| `library.continue.list` | `limit≤40` | history entries with `posMs ≥ 30 s` and not watched |

HistoryEntry `{key, item (title), last (movie or episode item), title, posterPath?, year?, posMs,
durationMs, watched, watchedAt}`. **Watched** = `durationMs > 0 && posMs ≥ 0.9·durationMs`.
Changes emit `library.changed {what: bookmarks|history|progress, key?}`.

## 9. Diagnostics, cache, events

- `diag.status` → `{ok, version, proto, api, uptimeS, platform: mgu|emu|fake, net:{state, tmdb, …1.1 fields below},
  settings:{loaded, error?, tmdbKey, tmdbKeySource?: builtin|user|none, tmdbKeyError?: invalid|unreadable, parsers, torrservers}, storage:{readOnly, bookmarks, history,
  progress}, cache:{imageBytes, jsonBytes, maxBytes}, player:{ctl: connected|down|unknown}}`. No
  URLs or secrets. `tmdbKeySource` (ADR-0026): `builtin` = the build's key, `user` = a stored key (no
  built-in one), `none` = this build has no TMDB key. `tmdbKeyError` (only when the build's key is
  not in use): the package's key file is there but damaged (`invalid`) or cannot be read
  (`unreadable`); reinstalling the service fixes it.
- 1.1 `diag.status.net` (all optional in the schema; the real Core sends them all, no addresses,
  no host names): `cached`, `reason?`, `cause?`, `clockSuspect?` (as in `net.state`); `lease`
  (an mgu-uplink lease file is present), `dnsServers` (count of its usable DNS servers),
  `dnsSource` (`lease` | `system`: where names are resolved), `leaseUpdated?` (the lease's
  `updated` text), `dnsError? {cause, at}` (last lease-DNS failure), `errors {tmdb?, images?,
  parser?, torrserver?: {kind: dns|tls|unreachable|timeout|rate_limited|upstream, cause?, at,
  okAt?}}` (last transport failure per service; `okAt` = a later success), `clock` (Core's wall
  clock, ISO), `clockBehind` (before the build date), `buildFloor` (`YYYY-MM-DD`).
  `diag.status.runtime {node, openssl}`: `process.version`, `process.versions.openssl` of Core.
- 1.1 `diag.net {target: tmdb}` → `{target, dns:{ok, ms, source: lease|system|literal, addresses,
  cause?}, https:{ok, ms, status?, cause?, tls?}, clockSuspect?}`: resolves the TMDB API host the
  way every request does and makes one HTTPS `GET /configuration` **without the key**; any HTTP
  status (401 expected) means DNS, route and TLS work. Timeout 20 s; Core keeps inside it: lookup at
  most 10 s (`dns.cause` `ETIMEOUT`), then one HTTPS attempt without retries for the time left (at
  most 8 s, `https.cause` `ETIMEDOUT` when spent). No host or URL in the reply.
- `cache.clear {what: tmdb|images|all}` → `{freedBytes}` (FEATURE_PARITY §2 "Clear TMDB cache").
- Events: `settings.changed`, `net.state {state, tmdb, since, cached?, reason?, cause?,
  clockSuspect?}` (once after hello, then on change; `unknown|ok|offline|degraded`),
  `sources.partial`, `sources.done`, `playback.progress`, `library.changed`.
  1.1: `cached` = since `since` at least one TMDB answer was served from the cache (the UI shows
  «Нет связи: показаны сохранённые данные» only then, else «Нет связи с TMDB»); `reason`
  (`dns|tls|unreachable|timeout|rate_limited|upstream`), `cause` (code) and `clockSuspect` only
  while `offline`/`degraded`. A `sources.partial/done` provider `error` may now be `dns` or `tls`.

### 9.1 Name resolution on the car (1.1, ADR-0027)

The head unit's resolver answers no internet names (INFERRED from the first car test and from the
mgu-uplink README; not measured by CINEDRIVE). Every outbound request of Core (TMDB, images,
parsers, TorrServer control and probes) resolves names through
`packages/networking/uplink_dns.js`: the DNS servers of the mgu-uplink lease
`/run/mgu-uplink/lease.json` (0644, written by mgu-uplink while online; `dns` entries `ip` or
`ip:port`, IPv4 only), re-read when it changes (Wi-Fi/hotspot switch), answers cached by TTL
(30 s..5 min); each lease server has its own resolver per query: the first is asked at once, the
next one when the previous failed or after 1.5 s without an answer (deadline 4 s + 1.5 s per extra
server, at most 8 s; "no such name" is final); without a lease the system resolver (desk, Docker, LAN). IP literals
and `localhost` never use the lease. TLS still verifies the certificate against the host name.
Desk tests can point Core at a FIXTURE lease with `CINEDRIVE_UPLINK_LEASE=/abs/path`.
- Aliases Core may keep for ADR-0012 clients: `progress.save/get` → `library.progress.*`,
  `health` → `diag.status`. The UI uses only canonical names.

## 10. The FAKE Core and the emulator

```sh
node dev/fake_core.js [--sock PATH] [--img-dir DIR] [--player-ctl PATH] [--profile demo|empty] [--latency-ms N]
node dev/fake_player.js [--sock PATH] [--ctl PATH] [--shm-dir DIR] [--duration-ms N]
npm run emu -- --fake-core [--fake-profile demo|empty]     # both, plus the app with
                                                          # CINEDRIVE_CORE_SOCK / CINEDRIVE_PLAYER_SOCK / CINEDRIVE_FAKE_CORE=1
```

- Catalogue: 80 movies, 24 shows (one with a 120-episode season), 40 persons, 12 genres; invented
  titles and names, ids 900001+/950001+/990001+, image paths `/fake_*.png`, generated posters.
- `demo` profile fills settings with FIXTURE values on reserved `.invalid` hosts that are never
  contacted; `empty` is the first-run state (UI onboarding).
- 1.1 `--net-fault none|dns|cached|tls|clock|refused` (or `CINEDRIVE_FAKE_NET`): TMDB and parsers
  fail that way (`cached`: TMDB answers still come, `net.state.cached` true); TorrServer keeps working.
- Knobs: query `fake:error` → `unreachable`; `fake:slow` → 5 s (cancel); tmdbId divisible by 7 →
  no sources; a non-JacRed parser without key → provider `error auth`; one source per provider
  needs keyed-link consent; the BDRip source is a two-part movie (`choose_file`).
- The fake validates every reply and event against the strict contract before sending.
- Unix socket paths are limited (~104 bytes on macOS); the emulator uses
  `<os tmp>/cinedrive-emu-<port>/`.

## 11. Unverified / open

- Everything about the car: socket modes and peers (`SO_PEERCRED`), Core's network uid, TMDB
  reachability, image decode cost on Apollo Lake, park gate. Desk only.
- Done in 0.1.0: the real Core implements the contract; ipc_server gives handlers `ctx.id` and
  `conn.cancelRequest` serves `cancel {target}` (§2.2). Still desk-only evidence.
- `playback.files` / `playback.prepare`: the metadata wait and the preload both end 15 s before the
  100 s request timeout (a slow preload ends as "preload incomplete" and the session opens anyway).
- `image.get`: Core runs at most 16 distinct image jobs (more: `busy`) and 4 fetches at a time; a job
  is aborted when its last waiter cancels or times out.
