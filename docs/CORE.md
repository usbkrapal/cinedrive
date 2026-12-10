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

- User's own key (v3 key or v4 token), official hosts only (ADR-0031). No key → `not_configured` with detail `tmdb`; library rows still work.
- `catalog.home` returns descriptors only; each row is fetched by its own `catalog.row`, so one
  failing row never blocks the others.
- Rate limiting in the TMDB client (about 20 req/s, ≤ 6 concurrent, 429 → pause and retry).
- Disk cache of mapped answers (never the key, never a URL): fresh 1 h (search) / 6 h (lists) /
  3 days (details, seasons, people, genres), kept ≤ 7 days, LRU byte budget = ¼ of `cache.maxMB`.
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
10. **https TorrServer** (ADR-0029, ADR-0034): the stream goes through the relay, which since 0.1.6 runs in its
    own Node process (`packages/core/relay_host.js` forks `services/cinedrive-core/relay_main.js` on the first https
    film; same node and uid, environment built from scratch, `--max-old-space-size=64`). Core keeps the registry
    and the API; tokens and `Authorization` travel only over the fork's IPC channel. A dead process is started
    again on the same port with the same tokens (handed back before it listens; a token revoked while it starts is
    revoked there right after); an exit by SIGTERM or with code 0 is not a crash and is restarted only while a film
    is relayed. After 5 deaths in 10 minutes or if it cannot start, Core relays in its own loop as in 0.1.5
    (`diag.status.relay.mode` `core`), on the process's old port so the running film's URL still works. Setting
    `torrserver.tls12` pins the relay's upstream to TLS 1.2. Desk A/B: `CINEDRIVE_RELAY_PROCESS=0`.

### 4.1 What may block Core's loop (ADR-0034)

- **Saves while playing**: `library.progress.save {durable: false}` (the UI's save every 10 s) writes the
  timecode and history lines without fsync; pause, stop, end, leaving and Core's stop fsync. Compactions (4
  fsyncs) wait while a film plays (30 s after a periodic save, until a durable save) or is relayed, at most until
  the log is half of its ceiling; every 10 s, once the gate is open, Core fsyncs lazy lines and runs the deferred
  compactions (`library.maintain()`), so after an https film they run between films, not during the next one. The
  selection-history record (`playok`) from a periodic save is written without fsync too. Worst loss in a power
  cut: about 40-50 s of position (writeback 30-35 s + journal commit up to 5 s + the 10 s save interval, Linux
  defaults; the car's settings are unknown).
- `progress.save slow` times the whole command, including the selection-history record it may write.
- **Watch it**: `loop stall {ms, relays}` (Core, and the same from the relay process) when the 250 ms
  monotonic timer is more than 500 ms late (one line per 10 s, `more` counts the rest), `progress.save slow
  {ms, durable, relays}` above 200 ms, and the `stream proxy relay` line's `tls`, `cipher`, `resumed`, `maxGapMs`,
  `kbps`. `diag.status.relay` and the report's `status.relay` carry the counters.

## 5. Images (`image.get`)

- Fetch `https://image.tmdb.org/t/p/<size><path>` (path pattern checked; no key on image requests), ≤ 2 MiB,
  15 s timeout, one fetch per identical request in flight.
- Decode with our own pure-JS decoders (`jpeg_decoder.js` baseline/extended and, since 0.1.6,
  progressive Huffman JPEG; `png_decoder.js`), caps before allocation (≤ 8192 px per side; JPEG ≤ 9 Mpx,
  progressive JPEG ≤ 4 Mpx and ≤ 64 scans, PNG ≤ 4 Mpx), PNG inflate capped while streaming (zlib bombs
  stop). Refused (`upstream`): arithmetic-coded, lossless, 12-bit and CMYK JPEG, interlaced PNG.
- TMDB serves some sizes of some pictures as progressive JPEG and other sizes of the same picture as
  baseline, with no fixed rule per size (desk probe 2026-12-09: 8 posters/backdrops × 10 sizes, every
  size from w92 to original was progressive for some picture). So asking for "baseline sizes" cannot
  work; the decoder handles both.
- A size that cannot be used (unsupported format, too many pixels, body over 2 MiB, HTTP 4xx other
  than 404/408/429) is fetched once more at the next smaller TMDB size; the result keeps the asked
  key, and the size that worked is remembered. If that size is a fault of the picture too, the
  picture is remembered for an hour (no download on retries) and the reply's detail is `unsupported
  image format`, `image too large` or `image refused`; the UI then keeps its placeholder for the
  session. Transient failures (timeouts, 5xx, `busy`) are asked again by the UI after 15 s, 30 s,
  60 s ... at most 5 min per picture (`apps/cinedrive/picture_source.js`).
- One decode at a time. **Every CPU-heavy step runs in ~8 ms slices** and yields to the event loop
  between them (`slice_runner.js`): JPEG decode, PNG unfilter + RGBA conversion, premultiply and
  resize. PNG memory: one inflate buffer of the declared size, unfiltered in place, plus the RGBA
  output (16-bit RGBA at the 4 Mpx cap: 32 + 16 MiB). Desk measurement (Apple Silicon, Node 23,
  `image.get` with a 1024 px result): 2000×2000 PNG 8-bit 191 ms, longest event-loop gap 12 ms,
  RSS +42 MB; 16-bit 220 ms, gap 15 ms, +74 MB; 3000×3000 JPEG 640 ms, gap 24 ms. On Apollo Lake
  under Node 8.16.2 the totals will be longer: UNVERIFIED ON CAR. Progressive JPEG (0.1.6,
  `node --expose-gc dev/jpeg_bench.js`; numbers in STATUS.md "0.1.6"): a decode step is at most one
  block row of one scan or about 16 K pixels of colour conversion, so a slice runs over its 8 ms by
  at most a few ms on the desk.
- Resize (`cover` / `contain` / `none`, ≤ 1024 px), area averaging on premultiplied RGBA.
- Store `<imgDir>/<key>.rgba` mode 0640, emptied at start. LRU budget ¾ of `cache.maxMB`, and **on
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
- (Fixed in 0.1.6) Progressive JPEG was refused in 0.1.0 to 0.1.5, so such pictures stayed placeholders
  (`picture not usable` / `JPEG: unsupported progressive JPEG` in the car's 0.1.5 log).
- No automatic TorrServer failover to a non-primary entry during playback.
- `settings.set` drops a stored parser/TorrServer secret when the entry's URL origin (scheme, host,
  port) changes and no new secret is sent (`settings.js` `sameOrigin`). CORE_API.md §settings still
  says "keeps the stored one of the same `entryId`" without that condition: contract-area doc update
  requested.
- The tmpfs image cap is a fixed 32 MiB; Node 8 has no `statfs`, so free tmpfs space is not checked.
