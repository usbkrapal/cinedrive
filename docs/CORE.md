# cinedrive-core: implementation (release 0.1.0)

The real Core behind [CORE_API.md](CORE_API.md) (contract v1, ADR-0021). Decisions:
[ADR-0025](adr/0025-core-implementation-0-1-0.md). Entry: `services/cinedrive-core/main.js`
(environment in its header). Service wiring: `packages/core/core_service.js`.

> **Status: works end to end on the laptop against MOCK servers and a FAKE player-ctl
> (`packages/core/test/core_flow*.test.js`). Everything about the car is UNVERIFIED ON CAR:**
> Core's network uid and firewall registration, socket modes and `SO_PEERCRED`, the tmpfs image dir
> `/run/cinedrive/img`, decode time and memory of images on the Apollo Lake CPU under Node 8.16.2,
> TorrServer reachability from the car's network, the player's real `hevc` capability, and whether
> the 32 MiB of RAM the tmpfs image cache may take is affordable next to MainApp and the player.

## 1. Modules

| Module | Job |
|---|---|
| `packages/core/core_service.js` | builds everything, opens `core.sock` (`packages/ipc`), one HTTP client (8 concurrent) |
| `packages/core/core_api.js` | command table = contract schemas + handlers; every reply checked against the contract; `too_large` guard; old names `progress.*`, `health` as aliases |
| `packages/core/settings.js` | list-model settings + secrets (`config.json` 0600, atomic), migration from schema 1, driving-mode rules (ADR-0020) |
| `packages/core/library.js` | bookmarks, progress, history, continue (ADR-0005 collections) |
| `packages/core/core_sources.js` | `sources.find`: parser fan-out, merge, verdicts, `sources.partial`/`sources.done`, cancel |
| `packages/core/core_playback.js` | TorrServer flow + `session.open` on player-ctl |
| `packages/core/net_state.js` | `net.state` from what TMDB answered |
| `packages/catalog/*` | TMDB catalogue, mapping to contract shapes, JSON disk cache, attribution text |
| `packages/selection/*` | Source Selection Engine ([SELECTION.md](SELECTION.md)) |
| `packages/images/*` | `image.get`: pure-JS JPEG/PNG decode, resize, premultiply, LRU file store |
| `packages/providers`, `packages/networking`, `packages/storage` | existing clients, HTTP, collections (unchanged APIs) |

## 2. TMDB catalogue

- User's own key (v3 key or v4 token), official hosts unless the user set `tmdb.apiBase` /
  `tmdb.imageBase` (ADR-0008). No key → `not_configured` with detail `tmdb`; library rows still work.
- `catalog.home` returns descriptors only; each row is fetched by its own `catalog.row`, so one
  failing row never blocks the others.
- Rate limiting in the TMDB client (about 20 req/s, ≤ 6 concurrent, 429 → pause and retry).
- Disk cache of mapped answers (never the key, never a URL): fresh 1 h (search) / 6 h (lists) /
  3 days (details, seasons, people, genres), kept ≤ 7 days, LRU byte budget = ¼ of `cache.maxMB`.
  The cache key includes a short hash of `tmdb.apiBase` (empty for the official base), so after a
  switch of the API base no answer from the previous server is served.
  When TMDB cannot be reached, an older cached answer is served and `net.state` says `offline` or
  `degraded`.
- Texts in `tmdb.language`; an empty overview falls back to en-US.
- `catalog.details` is trimmed by bytes to fit one line: recommendations, crew, cast, then overview.
- Attribution: `packages/catalog/tmdb_attribution.js` (for the About screen).

## 3. Sources

`sources.find` replies at once, then fans out to every **enabled** parser (Jackett, JacRed,
Prowlarr; ≤ 8, timeout `parser.timeoutS`). Each parser streams `sources.partial` (≤ 25 results per
event); the same torrent from two parsers gets one `sourceId`. The kept copy is the one with the
better link (magnet over torrent URL, then parser priority), then more seeders; the view's
`providerId` / tracker and the stored record always name the parser of the kept copy.
A parser that fails reports `error`/`timeout` in `sources.done.providers`; the others go on.
Core keeps the full result (magnet, infohash, torrent URL) in an LRU of 2000 records; the UI only
sees the view with the verdict. `cancel {target}` ends the search with `sources.done canceled`.

## 4. Playback (TorrServer → player)

1. `playback.files` / `playback.prepare {sourceId}`: unknown or evicted id → `expired`; a keyed
   torrent URL without `consentKeyedLink` → `consent_required` (ADR-0016).
2. Add to the primary TorrServer: magnet preferred, else infohash, else torrent URL. Basic auth from
   the entry (never in the URL, never in a log). The hash goes into the ownership set
   (`torrents` collection).
3. Wait for metadata: poll every 2 s, ≤ 45 tries (`timeout` after that), progress events
   `adding` / `metadata`.
4. File list → pick the video file: season/episode match for TV, the single video, or clearly the
   main feature; otherwise `{status: 'choose_file'}`.
5. Preload (bounded; a stall only logs and continues, the player buffers too) → stream URL.
6. The TorrServer entry (URL + credentials) is read **once** at the start of the request; the
   stream URL and the `auth` sent to the player both come from that one snapshot. If the user
   switched or edited the primary TorrServer meanwhile (add, metadata poll and preload can take
   > 100 s), prepare answers `bad_state` and nothing is sent to the player, so one server's
   password never travels with another server's URL. Errors name the entry of that snapshot.
7. Fresh 32-hex session token → `session.open {session, url, auth?, title, ttlMs}` on
   `player-ctl.sock`; reply `{status: 'ready', session, expiresInMs: 60000, startMs}`. `startMs`
   omitted → resume from saved progress. Player-ctl unreachable → `player_down`.
8. **Torrents CINEDRIVE did not add are never dropped, removed or wiped** (ADR-0016 §2).
9. Player caps: the `hevc` capability in the player-ctl hello feeds the Selection Engine.

## 5. Images (`image.get`)

- Fetch `<imageBase>/<size><path>` (path pattern checked; no key on image requests), ≤ 2 MiB,
  15 s timeout, one fetch per identical request in flight.
- Decode with our own pure-JS decoders (`jpeg_decoder.js` baseline/extended Huffman JPEG,
  `png_decoder.js`), caps before allocation (≤ 8192 px per side; JPEG ≤ 9 Mpx, PNG ≤ 4 Mpx), PNG
  inflate capped while streaming (zlib bombs stop), progressive JPEG and interlaced PNG refused
  (`upstream`).
- One decode at a time. **Every CPU-heavy step runs in ~8 ms slices** and yields to the event loop
  between them (`slice_runner.js`): JPEG decode, PNG unfilter + RGBA conversion, premultiply and
  resize. PNG memory: one inflate buffer of the declared size, unfiltered in place, plus the RGBA
  output (16-bit RGBA at the 4 Mpx cap: 32 + 16 MiB). Desk measurement (Apple Silicon, Node 23,
  `image.get` with a 1024 px result): 2000×2000 PNG 8-bit 191 ms, longest event-loop gap 12 ms,
  RSS +42 MB; 16-bit 220 ms, gap 15 ms, +74 MB; 3000×3000 JPEG 640 ms, gap 24 ms. On Apollo Lake
  under Node 8.16.2 the totals will be longer: UNVERIFIED ON CAR.
- Resize (`cover` / `contain` / `none`, ≤ 1024 px), area averaging on premultiplied RGBA.
- Store `<imgDir>/<key>.rgba` mode 0640, emptied at start. The key includes the image base in use
  (switching `tmdb.imageBase` never serves old pictures). LRU budget ¾ of `cache.maxMB`, and **on
  mgu at most 32 MiB** (`IMG_RAM_CAP_MGU`, `core_service.imageBudget`): the car's image dir
  `/run/cinedrive/img` is tmpfs, so every cached picture is head-unit RAM. Whether 32 MiB is
  affordable is UNVERIFIED ON CAR; on emu the dir is on disk and only the ¾ share applies.

## 6. Running it on the desk

```sh
CINEDRIVE_PLATFORM=emu CINEDRIVE_STATE_DIR=/tmp/cd-state CINEDRIVE_CORE_SOCK=/tmp/cd-core.sock \
  CINEDRIVE_PLAYER_CTL_SOCK=/tmp/cd-player-ctl.sock node services/cinedrive-core/main.js
```

Tests: `node test/run.js packages/core/test/*.test.js packages/catalog/test/*.test.js
packages/selection/test/*.test.js packages/images/test/*.test.js services/cinedrive-core/test/*.test.js`; the shared contract suite runs against the real Core in
`packages/core/test/core_contract.test.js`.

## 7. Known gaps (0.1.0)

- `sources.mode` (selection mode) is not in contract v1: Core runs `auto` until the key exists.
- Progressive JPEG is refused (TMDB serves baseline for the sizes we use; unverified for every file).
- No automatic TorrServer failover to a non-primary entry during playback.
- `settings.set` drops a stored parser/TorrServer secret when the entry's URL origin (scheme, host,
  port) changes and no new secret is sent (`settings.js` `sameOrigin`). CORE_API.md §settings still
  says "keeps the stored one of the same `entryId`" without that condition: contract-area doc update
  requested. The TMDB key is not tied to `tmdb.apiBase` in the same way (the user sets both).
- The tmpfs image cap is a fixed 32 MiB; Node 8 has no `statfs`, so free tmpfs space is not checked.
