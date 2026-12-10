# ADR-0025: Core implementation for release 0.1.0 (catalogue, selection, images, playback)

- Status: accepted (core area, release 0.1.0 round). Everything car-related is unverified on car.
- Context: ADR-0005, ADR-0008, ADR-0012, ADR-0015, ADR-0016, ADR-0017 §3, ADR-0020, ADR-0021;
  docs/CORE.md, docs/SELECTION.md.

## Context

Contract v1 (ADR-0021) fixes what the UI sees. The real Core must implement it with Node 8 builtins
only, against untrusted network data, inside the car's memory/CPU limits, and without the UI ever
seeing links or credentials.

## Decisions

1. **Images are decoded in Core, not in the UI.** Core fetches TMDB images, decodes them with our
   own pure-JS baseline JPEG and PNG decoders (written from the standards, no third-party code),
   scales them to the requested box and writes premultiplied RGBA files (0640) into an image dir the
   UI's group can read (`/run/cinedrive/img` on the car, tmpfs). Reasons: the UI has no network
   (CLAUDE.md platform limits), a decode crash or stall must not hit the UI process (app exits wipe
   data), and the UI then only copies bytes to the renderer. Caps before allocation (8192 px/side,
   JPEG 9 Mpx, PNG 4 Mpx, 2 MiB input), streaming inflate cap for PNG into one preallocated buffer,
   one decode at a time. JPEG decode, PNG unfilter/convert, premultiply and resize all run as
   generators in ~8 ms slices with event-loop yields between them (`slice_runner.js`).
   Because the car's image dir is tmpfs, the image LRU budget on mgu is min(¾ `cache.maxMB`,
   32 MiB) (RAM cost UNVERIFIED ON CAR). Image file keys include the image base in use.
   Progressive JPEG and interlaced PNG are refused (`upstream`) rather than supported in 0.1.0.
   *Revision (0.1.6):* progressive Huffman JPEG is decoded too (TMDB serves it for some sizes of some
   pictures; caps 4 Mpx and 64 scans), and a size that cannot be used is tried once more at the next
   smaller TMDB size (docs/CORE.md §5). Interlaced PNG stays refused.
2. **TMDB answers are cached after mapping**, keyed by request description (never the key or a URL
   with it), ≤ 7 days, and served stale when TMDB cannot be reached; `net.state` reports it. Home
   rows are fetched one by one so a failing row does not hide the others.
3. **Source Selection Engine is a pure function** of the normalized result, user prefs, player caps
   and the wanted item, producing `{level, score, reasons}` with a fixed code list and Russian/English
   texts. Preferences: 720p, H.264, AAC; never auto 4K/HDR; HEVC only with user permission **and** the
   player's `hevc` cap. Modes auto / compat / data_saver / max_quality / manual. A small persisted
   bonus for trackers/release groups that played before (no links or titles stored).
   Contract v1 has no `sources.mode` key; Core runs `auto` until the contract adds it.
4. **Playback**: Core adds the torrent to the user's primary TorrServer, waits for metadata (2 s ×
   45), picks the file, preloads (bounded, non-fatal), and sends `session.open {session, url, auth}`
   on `player-ctl.sock`. The UI receives only the single-use 60 s session token. Credentials travel
   only Core → player, and the stream URL and `auth` come from one snapshot of the TorrServer entry
   taken at the start of the request; if the primary entry changed meanwhile, prepare fails with
   `bad_state` instead of pairing one server's URL with another server's password. A stored parser
   or TorrServer secret is kept on `settings.set` only while the entry's URL origin is unchanged. CINEDRIVE records the hashes it added and never drops, removes or wipes any
   other torrent (ADR-0016 §2).
5. **Every reply is checked against the contract** before it is sent; a contract violation becomes
   `internal` (logged with the field name only) instead of a malformed reply reaching the UI.

## Consequences

- Image decode cost on the Apollo Lake CPU under Node 8.16.2 is unknown (UNVERIFIED ON CAR); the
  sliced decode/resize keeps IPC responsive on the desk (longest gap 12-24 ms for 4 Mpx PNG and
  9 Mpx JPEG), but the throughput and peak RSS on the car must be measured.
- The tmpfs image cache costs up to 32 MiB of head-unit RAM (UNVERIFIED ON CAR whether affordable).
- Without `sources.mode` in the contract the user cannot change the selection mode yet.
- If the player never announces `hevc`, HEVC sources stay `unsupported` even when the hardware
  could decode them (fail safe).
