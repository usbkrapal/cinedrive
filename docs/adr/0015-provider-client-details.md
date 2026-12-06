# ADR-0015: Provider client details — SourceResult extensions, redirect policy, ownership, failover

- Status: Proposed
- Date: 2026-12-05
- Related: [ADR-0007](0007-provider-model-no-preset-sources.md), [ADR-0008](0008-tmdb-key-handling.md),
  [API_COMPATIBILITY.md](../API_COMPATIBILITY.md) §5-§8, [ARCHITECTURE.md](../ARCHITECTURE.md) §9.2

## Context

`packages/providers` implements ADR-0007/0008 and API_COMPATIBILITY. A few points were not fixed by
those documents, or the brief used different names than §5.1. This records what the code does.

## Decision

1. **SourceResult field names follow API_COMPATIBILITY §5.1** (`size`, `leechers`, `vcodec`, `acodec`,
   `season` list, `episode` string, `uri.{infohash,magnet,torrentUrl}`). Names from the task brief map
   as: sizeBytes → `size`, peers → `leechers`, videoCodec → `vcodec`, audioCodec → `acodec`,
   infohash → `uri.infohash`, quality → `quality.resolution` (+ `source`, `hdr`, `is3d`).
   Additions: `confidence` keeps the §5.1 keys `quality` and `codec` and adds one key per guessed
   field (`resolution, source, hdr, vcodec, acodec, audioChannels, languages, season, episode`;
   values `probe|provider|title|default|none`); `rank` (provider priority), `checkedAt`, and after
   merging `alsoFrom` (provider ids). `quality.resolution` may also be `360p`.
   `uri.torrentUrl` is a secret; `publicView()` drops it before data goes to the UI or a log.
2. **Season default**: `[1]` (confidence `default`) only when the search says the title is a serial;
   otherwise `[]` (§5.3 default 1 applies to serial searches).
3. **Redirects**: provider clients ask the transport not to follow redirects
   (`followRedirects: false`, an option of `packages/networking/http.js`), follow same-origin
   redirects themselves (≤ 3, with credentials) and **refuse cross-origin redirects** with error
   `REDIRECT`, instead of following them without credentials. A response whose final URL is on
   another origin is refused too. Reason: a key in the query (Jackett `apikey`, TMDB `api_key`) is
   part of the URL the server chose; refusing is the only way to be sure nothing leaks, and a
   user-visible error ("configure that address directly") is better than a silent hop to a host
   the user did not type.
4. **TorrServer ownership**: `drop`/`rem` are sent only for torrents CINEDRIVE added: the hash is in
   the ownership set (Core should persist it) **or** the torrent's `data` JSON has `"cinedrive": 1`
   (the marker `add` always writes). `wipe` is never sent. `add` does not claim a torrent that was
   already on the server and not ours (ADR-0016 §3).
5. **Failover is explicit**: a provider becomes a backup only through `backupFor: <primary id>`. A
   backup is queried only when its primary fails with any error other than a user cancel
   (`AUTH`, `TIMEOUT`, `NETWORK`, `HTTP`, `BAD_JSON`, `TOO_BIG`, `BAD_RESPONSE`, `REDIRECT`, …);
   an empty result is not a failure. Several backups are tried in priority order. Backups cannot
   back up a backup.
6. **TMDB**: `search/multi` is used in addition to the per-type searches listed in FEATURE_PARITY §4
   (it is a standard TMDB v3 endpoint). Image URLs use the official image host or the user's HTTPS
   image base; the host in the `/configuration` response is not followed (only its size lists).
7. **Not implemented in v1**: TorrServer search adapter (FEATURE_PARITY #26 drops it), Torznab XML,
   JacRed native `/api/v1.0/torrents`, TorrServer `/viewed` and `/gst`.

## Consequences

- A user whose parser redirects http→https or to another host gets a clear error and must enter the
  final address. Same-host redirects (e.g. a reverse-proxy path) still work.
- Consumers (Core, UI) must use the §5.1 names above.
- Losing the ownership set loses nothing: the data marker still identifies our torrents.
