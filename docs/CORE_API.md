<!-- SPDX-License-Identifier: MIT -->
# CINEDRIVE Core API (UI ↔ Core on `core.sock`), proto 1, API 1.4.0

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
  `settings catalog image sources playback library diag cancel`, `api/1.0`, (since 1.1) `api/1.1` and
  (since 1.2) `report`, `api/1.2`, (since 1.3) `api/1.3`, (since 1.4) `api/1.4`. A command before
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

**1.2.0** (0.1.3, additive; error reports «Сообщить разработчику», ADR-0028): methods
`report.preview`, `report.send`, `report.pending`, event `report.changed`, `diag.status` fields
`reportRelay` and `reportsPending`, error detail `report` for `not_configured` (§9.2). A 1.1 UI
ignores all of it (unknown events are dropped, unknown reply fields are not validated).

**1.3.0**, two parts released together:

- ADR-0031: settings `tmdb.apiBase` and `tmdb.imageBase` **removed** (`settings.set` answers `bad_args`),
  `tmdb.dns` added; `settings.test` (kind `tmdb`) field `dns`, `diag.status.net.tmdbDns`, `diag.net` `dns.source`
  `quad9_doh|quad9_plain` and `dns.quad9Cause`; cause `EDNSBLOCK`; `library.continue.list` `limit` up to 50. A
  removal is a major change by the rule above; `PROTO` stays 1 because app and Core are released together. A 1.2 UI
  with a 1.3 Core rejects `settings.get` (a required key is missing).
- Section «Фильтр» (additive): `catalog.discover` arguments `genreMatch`, `yearFrom`, `yearTo`, `minVotes`,
  `originCountry`, `releasedOnly` (§5) and the setting `catalog.filter` (§4). An older Core drops the new arguments
  (wider results) and refuses to save the setting; Store installs update both together.

**1.4.0** (0.1.6, additive; ADR-0034, https film without stops): `library.progress.save` argument `durable`
(§8), `diag.status.relay` (§9), setting `torrserver.tls12` (§4). A 1.3 Core drops `durable` (the save is
fsynced as before) and refuses to store `torrserver.tls12`; a 1.3 UI ignores `relay`.

A 1.0 UI is **not** fully compatible with a 1.1 Core: its `core_client` validates every reply
against its own schema, whose `settings.test` status enum has no `dns`, so such a reply is rejected
as `bad_reply` (checked against the 0.1.1 schema: `data.status: not one of the allowed values`).
App and Core must therefore be updated together; `mgu-repo.json` pins `requires["cinedrive-d"]` to
the app version, which enforces this for Store installs. Error *codes* are not validated by the 1.0
client: an unknown reply error code such as `dns` reaches the 1.0 UI as a generic error.

### 2.2 Timeouts and cancellation

- Core times out each request at the method's `timeoutMs` (default 10 s; catalog 15 s;
  `settings.test` 20 s; `image.get` 20 s; `playback.files/prepare` 100 s; 1.2 `report.preview` 10 s,
  `report.send` 20 s) and replies `timeout`.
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
`not_configured` (detail `tmdb` | `parsers` | `torrserver` | `report` (1.2)), `auth`, `unreachable`, `tls`, `dns` (1.1),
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
| `tmdb.dns` | `auto`\|`quad9`, `auto` | 1.3: who is asked for the addresses of the TMDB hosts (ADR-0031). TMDB addresses cannot be set |
| `tmdb.language` | `ru-RU`\|`en-US` | |
| `parsers` | list ≤ 8 of `{entryId, type: jackett\|jacred\|prowlarr, name?, url, apiKey (secret), enabled, priority}`, `[]` | `priority` 0..100, lower first |
| `parser.timeoutS` | 15/30/60/90/120, 15 | API_COMPATIBILITY §6 |
| `torrservers` | list ≤ 4 of `{entryId, name?, url, user?, password (secret), primary}`, `[]` | exactly one `primary` when non-empty |
| `torrserver.saveToDb` | bool, false | |
| `torrserver.keyedLinkConsent` | bool, false | standing consent for keyed torrent links (ADR-0016) |
| `torrserver.tls12` | bool, false | 1.4: «TLS 1.2 для TorrServer»: the https relay offers TLS 1.2 only, from the next film (ADR-0034) |
| `player.resume`, `player.autoNext` | bool, true | |
| `player.seekStepS` | 5/10/15/30/60, 10 | |
| `player.audioLang` | auto/ru/en/original/any, auto | «Язык озвучки»; auto = the interface language; `any` added in 0.1.5 without an API bump (app and Core are updated together) |
| `player.maxResolution` | 720p/1080p/2160p, 1080p | feeds the Source Selection Engine |
| `player.fullScreen` | bool, true | film over the whole display (ADR-0030); added without an API bump; an older Core without it = off |
| `player.allowHevc` | bool, false | HEVC gated (ADR-0003) |
| `player.carInfo` | bool, false | **legacy since 0.1.7, ignored**: still accepted, validated, stored, exported and imported, so stored settings and a 0.1.6 UI keep working, but Core always sends the title, poster and «start / length» to the car's media display (PLAYER.md §4.3 "Car media display") whatever its value; the 0.1.7 UI has no item for it. Added in 0.1.6 without an API bump; ignoring it changes no shape, so no bump either (like `tmdb.key`, ADR-0026) |
| `playback.drivingMode` | `pause`\|`audioOnly`\|`videoForPassengers`, `pause` | ADR-0020 |
| `playback.vimConsent` | `{version, acceptedAt}` or absent | set `{version:N}` (Core stamps `acceptedAt`), `{version:0}` revokes |
| `playback.vimArmed` | bool, false | |
| `catalog.filter` | object, movies without conditions | last choices of «Фильтр»: `{type: movies\|series\|cartoons\|cartoonSeries\|animeMovies\|animeSeries, genreIds ≤ 7, genreMatch, period: any\|this\|last\|range, yearFrom?, yearTo?, minRating: 0\|5\|6\|7\|8, country?, language?, sortBy}` (1.3) |
| `cache.maxMB` | 32/64/128/256/512, 128 | TMDB JSON + decoded images |

Rules:
- **Secrets are write-only.** `tmdb.key` reads as `{set:bool}`; list secrets read as `apiKeySet` /
  `passwordSet`. In `settings.set`, a list item that omits its secret keeps the stored one of the
  same `entryId`; `""` clears it. List items are not strict, so the UI may send back what it read.
- Base URLs: http/https, ≤ 2048, no userinfo, no query, no fragment (keys go in the secret fields).
  An https TorrServer works for playback too (Core relays it to the player, ADR-0029).
- A TorrServer `user` with a colon is refused by `settings.set` (`bad_args`, `torrservers[i].user: login
  must not contain a colon`): HTTP Basic cannot carry it.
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
  1.3, kind `tmdb`: `dns {mode: auto|quad9, used?: lease|system|quad9_doh|quad9_plain, cause?}` = the DNS of the last
  TMDB lookup; `cause` = why Quad9 failed (then `used` is the normal lookup that stood in). Absent in `auto`
  before the first lookup. Cause `EDNSBLOCK` (status `dns`): the request failed and the DNS had answered only
  `0.x`/`127.x` addresses.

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
| `catalog.discover` | `tmdbType, page, genreIds?, year?, minRating?, sortBy=popularity\|rating\|release\|votes, originalLanguage?`; 1.3 `genreMatch?=all\|any, yearFrom?, yearTo?, minVotes?, originCountry?, releasedOnly?` | Page |
| `image.get` | `path, size (w92…original), w?, h?, fit=cover\|contain\|none` | `{key, file, w, h, stride, bytes, format:'rgba8888', premultiplied:true}` |

`catalog.discover` 1.3 → TMDB (movie / tv): `genreMatch` all = `with_genres` joined by commas, any = by pipes (TMDB
documents no mix of both); `yearFrom` / `yearTo` (inclusive) = `primary_release_date` / `first_air_date` `.gte` / `.lte`;
`minVotes` = `vote_count.gte`; `originCountry` (two capitals, also `SU`) = `with_origin_country`; `releasedOnly` = the
same date `.lte` today, where a clock behind the build counts as the build's date. `year` together with `yearFrom` /
`yearTo`, or `yearFrom` after `yearTo`, is `bad_args` (`schemas.discoverProblem`). Cached per set of arguments for 6 h like
every list; the key holds "released", not the date, so yesterday's answer still serves when TMDB is unreachable.

Row ids: TMDB rows `trending_week now_playing popular_movie popular_tv top_rated_movie top_rated_tv
upcoming airing_today`, genre rows `genre:<movie|tv>:<genreId>`, library rows `continue bookmarks
history`. Library rows work without a TMDB key; TMDB rows need it (`not_configured tmdb`).
Core caches TMDB JSON ≤ 7 days (FEATURE_PARITY §2) and returns localized text with the `en`
fallback for empty overviews (R-6a).

`image.get`: Core fetches the TMDB image (official host only), decodes
JPEG/PNG (input ≤ 2 MiB), scales (`cover` = exactly `w`x`h` cropped; `contain` = inside the box;
`none` = natural size of the bucket), premultiplies, and writes `<imgDir>/<key>.rgba` (0640, group
A on the car, ARCHITECTURE §6.4). `bytes == w*h*4 == stride*h`. The UI reads the file **right
away** (Core may evict older files LRU within `cache.maxMB`) and checks the size; on ENOENT it asks
again. `key` is stable for the same `(path, size, w, h, fit)`.
Since 0.1.6 (no contract bump: same codes, only the detail texts are fixed): when the asked size
cannot be used Core tries the next smaller TMDB size once and answers under the asked key; when the
picture cannot be used at all the error is `upstream` with detail `unsupported image format`,
`image too large` or `image refused`, and Core will not download it again for an hour. The UI treats
these like `not_found` (placeholder, no retry); other `upstream`, `timeout` and `busy` are transient
(docs/CORE.md §5).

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
is3d}, vcodec?, acodec[], audioChannels?, languages[], voices[], dub? {langs[], kinds[], original, studio?} (0.1.5, SELECTION.md §5), season[], episode?, verdict, rank}`.
**No magnet, infohash, torrent URL or details URL** reaches the UI; Core keeps them by `sourceId`
(at least until the connection closes or 2000 newer sources; then `expired`).

Verdict `{level: ok|warn|unsupported|unknown, score −1000..1000, reasons:[{code, severity:
info|plus|minus|block, detail?}] ≤ 16}`. The UI shows `level` as the badge and the reasons as
localized lines (codes are stable; `detail` is a short token like `hevc`, `2160p`). Codes:
`h264_ok hevc_gated hevc_10bit av1 vp9 mpeg2 xvid codec_unknown res_over_1080 res_ok hdr
dolby_vision is_3d aac_ok audio_ac3 audio_eac3 audio_dts audio_truehd audio_atmos audio_unknown
audio_multichannel container_unknown container_ok remux_huge size_huge size_unknown no_seeders
low_seeders old_release season_pack episode_match episode_mismatch season_mismatch lang_match
lang_unknown lang_other keyed_link`. Default sort: `rank` ascending (engine order). The engine itself
(rules from ADR-0003 HEVC gate, ADR-0004 AAC files to the car with ADR-0033 non-AAC sound turned into AAC by the
player: `audio_ac3` … then come as `info` with detail `transcode`, PLAYER.md SW decode ≤ 1080p,
`player.maxResolution`, `player.allowHevc`) is Core/provider work; `dev/fake_core/fixture_sources.js`
has an illustrative version. Verdicts are predictions from release titles, **unverified on car**.

## 7. Playback

1. `playback.files {sourceId, consentKeyedLink=false}` → `{sourceId, files:[{fileIndex (1-based),
   name, size, isVideo, season?, episode?}], suggested?}`. Core adds the torrent to the primary
   TorrServer (magnet/infohash preferred, API_COMPATIBILITY §1), waits for metadata (up to ~90 s),
   emits `playback.progress {sourceId, stage: adding|metadata|preloading|opening, percent?, peers?,
   speedBps?}`. A keyed torrent link (ADR-0016) without `consentKeyedLink` or
   `torrserver.keyedLinkConsent` → `consent_required`.
2. `playback.prepare {sourceId, item, fileIndex?, title?, startMs?, consentKeyedLink, release?}` →
   - `{status:'choose_file', files}` when `fileIndex` is absent and Core cannot pick one file
     (several non-sample videos, no episode match, or a single video whose name says another episode;
     the episode number alone counts only when all files have the same season); the UI shows the picker and calls again;
   - `{status:'ready', session, expiresInMs, startMs, file, release?, relayRun?}`: Core built the stream URL
     (API_COMPATIBILITY §8 decision 2) and sent `session.open {session, url, auth?, title, ttlMs}`
     on `player-ctl.sock` (docs/PLAYER_CLIENT.md §3). `startMs` absent in the request = stored
     progress when `player.resume` and not watched, else 0.
   - 0.1.6, additive: `posterPath?` (a TMDB image path) for the car's media display: Core fetches the poster
     (w154 JPEG, w92 when that is over 32 KiB) and sends `session.open audioTag` (PLAYER_CLIENT.md §3) when the player
     has the `audio_tag` cap. Since 0.1.7 always (0.1.6: only with `player.carInfo` on, now a legacy key).
   - `player_down` when player-ctl is not reachable.
   - 0.1.5, additive (no version bump), ADR-0029 «Core restart during a film»: `release {infohash (40 lowercase hex),
     title, keyed?}` names the torrent, never a link or credentials; the argument takes exactly these fields. Given back
     with `fileIndex`, it stands in for a `sourceId` this run of Core does not know: the same file of the same torrent,
     without a preload. `expired` (detail `release`): the release is gone, or the tracker replaced it. `relayRun` (16
     hex): the bytes come through Core's relay and end with the run of Core whose `diag.status.runId` this is. The UI
     sends `release` only if a reply had it, so an older Core never sees the field.
3. The UI sends `open {session, startMs, autoplay}` on `player.sock` within `expiresInMs` (60 s,
   one use). **The UI never sees the URL or the TorrServer credentials.**
4. While playing, the UI saves `library.progress.save` every 10 s with `durable: false` (1.4, ADR-0034: no fsync on
   Core's loop) and on pause/stop/end/leave durably (ARCHITECTURE §5.3 step 5).

## 8. Library

| Method | Args | Reply / rule |
|---|---|---|
| `library.bookmark.add` | `item, title, posterPath?, year?` | `{key, count, evicted}`; stores ids, title, poster path, year only (TMDB cache rule) |
| `library.bookmark.remove` | `item` | `{removed}` |
| `library.bookmark.list` | `limit≤100, offset` | `{items:[{key, item, title, posterPath?, year?, addedAt?}], total}` newest first |
| `library.progress.save` | `item, posMs, durationMs, title?, posterPath?, year?, durable? (1.4, default true)` | `{key, watched}`; `durable: false` writes without fsync (lost in a power cut until the kernel writes it back, about 40-50 s with Linux defaults and the 10 s save interval, or the next durable save; ADR-0034) and keeps compactions waiting while the film plays; also moves the title to the top of history; an episode saved below 30 s does not replace `last` while that one has 30 s or more |
| `library.progress.get` | `item` | `{key, found, posMs?, durationMs?, watched?, updatedAt?}` |
| `library.history.list` | `limit≤100, offset` | `{items:[HistoryEntry], total}` one entry per title, newest first |
| `library.history.remove` | `item` | `{removed}` (progress records stay) |
| `library.continue.list` | `limit≤50` (1.3; before 40) | history entries with `posMs ≥ 30 s` and not watched |

HistoryEntry `{key, item (title), last (movie or episode item), title, posterPath?, year?, posMs,
durationMs, watched, watchedAt}`. **Watched** = `durationMs > 0 && posMs ≥ 0.9·durationMs`.
Changes emit `library.changed {what: bookmarks|history|progress, key?}`.

## 9. Diagnostics, cache, events

- `diag.status` → `{ok, version, proto, api, runId? (0.1.5: one run of Core), uptimeS, platform: mgu|emu|fake, net:{state, tmdb, …1.1 fields below},
  settings:{loaded, error?, tmdbKey, tmdbKeySource?: builtin|user|none, tmdbKeyError?: invalid|unreadable, parsers, torrservers}, storage:{readOnly, bookmarks, history,
  progress}, cache:{imageBytes, jsonBytes, maxBytes}, player:{ctl: connected|down|unknown},
  reportRelay?: configured|none (1.2), reportsPending?: 0..5 (1.2), relay? (1.4, below)}`. No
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
  1.3: `tmdbDns?` as `settings.test.dns` (§4).
  `diag.status.runtime {node, openssl}`: `process.version`, `process.versions.openssl` of Core.
- 1.4 `diag.status.relay` (ADR-0034; codes, counts, timings only): `{mode: child|core, why?: start_failed|
  restart_failed|crashes|off, restarts, relays (open now), rssMB? (the relay process), tls12 (the setting),
  last? {result, status, bytes, ms, maxGapMs, kbps, tls?, cipher?, resumed, agoS} (the last finished relay),
  loop {count, maxMs, lastMs?, lastAgoS?} (Core's 'loop stall' > 500 ms), relayLoop {…} (the relay process's),
  slowSaves {count, maxMs} (progress saves > 200 ms)}`. The report carries the same as `status.relay`.
- 1.1 `diag.net {target: tmdb}` → `{target, dns:{ok, ms, source: lease|system|quad9_doh|quad9_plain|literal, addresses,
  cause?, quad9Cause?}, https:{ok, ms, status?, cause?, tls?}, clockSuspect?}`: resolves the TMDB API host the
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

### 9.2 Error reports (1.2, ADR-0028)

«Сообщить разработчику»: the UI asks Core to compose a report, shows the exact text, and only the
user's «Отправить» sends it. Core POSTs it to the owner's relay (`relay/report-worker/`), which posts
it to Telegram. Nothing is sent without `report.send`. The UI offers the button only on persistent
UI (sources failure note, player error state, a failed `settings.test`, Diagnostics) and never while
driving (UI park gate; Core does not read vehicle signals).

- `report.preview {kind: error|manual (default manual), origin: sources|player|settings|diagnostics
  (default diagnostics), error?: {code, cause?, screen?, op?, at?, title?, message?, detail?},
  app?: {version?, screen?, park?: parked|driving|unknown, drivingMode?}, uiLog?: [string ≤ 400] ≤ 80}`
  → `{reportId, relay: configured|none, text, bytes, truncated, logLines, uiLines, expiresInMs}`.
  - `error.code`: UI string id or contract error code (`^[A-Za-z0-9_.:-]{1,64}$`, e.g.
    `sources.playFailed`, `player_down`); `cause` a plain code (`ECONNREFUSED`); `screen`
    `^[A-Za-z0-9_.-]{1,40}$`; `op` the operation (`playback.prepare`, `settings.test:parser`);
    `at` epoch ms of the failure; `title` the failing item's title (kept, shown in the preview);
    `message` the text the user saw (≤ 300); `detail` the reply's detail (≤ 200).
  - `uiLog` strings must not contain control characters (the argument check refuses them; Core
    redacts the text again). Keep the whole request under the 64 KiB line (80 × 400 chars fits).
  - `text` is the **exact request body** (compact JSON, UTF-8, ≤ 48 KiB = `bytes`); show it
    (pretty-printed with `JSON.parse` is fine: the bytes sent are `text`). `relay: none` → show
    «Отправка отчётов не настроена» (no «Отправить»; `text` can still feed an offline fallback).
    `truncated` → older log lines were dropped. Core holds the text for `expiresInMs` (15 min, the
    last 4 previews); nothing is written to disk by a preview.
- `report.send {reportId}` → `{reportId, status: sent|queued|rejected, relayId?, pending}`.
  `sent`: the relay accepted it (`relayId` = its id). `queued`: offline, timeout, 408, 429, 5xx, or
  404/405 (the relay address is wrong or the Worker is gone: a configuration problem, logged);
  kept in Core's state dir (≤ 5) and re-sent later without asking again → «Сохранено, отправится при
  появлении связи». `rejected`: the relay refused this report (other 4xx), not kept. Errors:
  `expired` (unknown or expired `reportId`: preview again), `not_configured` detail `report` (no
  relay in this build). Sending the same `reportId` again answers the first result without a
  second POST.
- `report.pending {}` → `{relay: configured|none, pending: 0..5}`.
- Event `report.changed {pending, delivered}`: the queue changed (`delivered` = reports sent from
  the queue just now).
- Body (relay schema 1, `relay/report-worker/src/validate.js` and `schema.md`): `{schema: 1, kind:
  "cinedrive-report", reportId, createdAt (ISO), origin, versions {app, core, player, platform, node,
  openssl}, error {code, cause, message, screen, operation, at, title} | null, status {reportKind,
  api, proto, ok, uptimeS, arch, settings, options, services {parsers [{type, enabled, scheme, host:
  lan|ip|name, port, apiKeySet}], torrservers [{primary, scheme, host, port, authSet}]}, storage,
  cache, player {ctl, hevc}, reportRelay}, net (diag.status.net without errors), lastErrors
  (diag.status.net.errors), drive {park, drivingMode, screen}, logs {core [≤ 200], ui [≤ 80]},
  truncated}`. Redaction and limits: ADR-0028 §4-§6, `packages/core/report_compose.js`.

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
and `localhost` never use the lease. With `tmdb.dns` = `quad9` the TMDB hosts are asked at Quad9 first (ADR-0031). TLS still verifies the certificate against the host name.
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
- 1.2 `--report-relay configured|none|offline|reject` (or `CINEDRIVE_FAKE_REPORT`): `report.preview`
  returns a FAKE body of relay schema 1 (two FAKE Core log lines plus the UI's `uiLog`); `report.send`
  answers `sent` (relay id `FAKE-…`), `not_configured` (none), `queued` (offline; the test hook
  `deliverReports()` empties the queue with `report.changed {pending: 0, delivered: n}`) or `rejected`.
  There is no relay behind it: nothing leaves the process.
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

## 12. Playback hand-off and diagnostics (1.2, 0.1.3)

Car finding (0.1.2): «Открытие…» showed for about 1 s, then the dialog closed. Cause on the desk:
`session.open` inherited the 1.5 s timeout of the player-ctl connection that `sources.find`'s
warm-up had opened, so a player that answered later than 1.5 s got `player_down ETIMEDOUT`.
The protocol of `playback.prepare` and `playback.progress` is unchanged; only Core's behaviour and
`diag.status.player` changed (all new fields optional, additive in API 1.2).

- Every player-ctl request during `playback.prepare` has its own timeout (5 s); the connect timeout
  (warm-up 1.5 s, prepare 3 s) bounds only connect + hello. A failed shared connect is tried once
  more with prepare's own timeout. A `session.open` that times out or finds the connection closed:
  the connection is dropped, Core reconnects once and retries once with a **new** session token
  (the old token is revoked best-effort and expires by its TTL anyway); a second failure is
  `player_down` with detail `ETIMEDOUT`/`ECLOSED`. All player-ctl work ends within 14 s after the
  work budget, inside Core's 100 s request timeout.
- `.mp4` / `.m4v` / `.mov` files (index often at the end; TorrServer sends no headers until the
  needed piece is downloaded): while preloading, Core sends one background `GET` of the stream URL
  with `Range: bytes=<size−2 MiB>-<size−1>` and the TorrServer credentials, bounded 20 s, failures
  ignored, cancelled with the request or when Core stops. `playback.prepare` never waits for it.
- `diag.status.player` gains (when known): `version` (player hello), `hw {ok, reason?, api?, h264?,
  hevc?, openTimeouts?}` (player hello `hw`/`codecs`), `lastPrepare {stage, code, cause?, ms, at, preload?, tail?,
  retried?, relay?, stages: [{name, ms}]}` and `lastPlayerError {code, op, at}` (the last error *reply* of a
  player-ctl call, e.g. `bad_url`). `stage` is where the prepare ended (`torrent`, `file`,
  `preload`, `ctl`, `open`, `done`); `code` is `ok`, `choose_file` or the error code; `cause` the
  error detail when it is a short code (`ETIMEDOUT`); `preload` is `done|stall|deadline|error|
  canceled`; `tail` is `pending|ok|failed|deadline|canceled` (only for mp4/m4v/mov); `stages` are the
  durations of `torrent` (add + metadata), `preload`, `ctl` (connect) and `open` (`session.open`,
  including a retry); `relay: true` means an https TorrServer played through Core's loopback relay
  (ADR-0029). No URLs, hashes, tokens or credentials.
- The title goes to the player as at most 512 UTF-8 **bytes** (cut on a character boundary).
- Preload also ends when TorrServer has finished below 95 % (file smaller than its preload size): the
  `&preload` request returned and `stat` is Working with no new bytes.
- Core logs one info line `playback prepare` per prepare with the same codes and `<stage>Ms`
  timings, never the URL, the token or credentials.
