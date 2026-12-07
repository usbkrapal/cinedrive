<!-- SPDX-License-Identifier: MIT -->
# ADR-0029: https TorrServer through a loopback relay in Core

- Status: Accepted (wired into `core_playback.js` / `core_service.js` for 0.1.3; desk-tested with the real
  TorrServer and player, not on the car)
- Date: 2026-12-06
- Related: [ADR-0023](0023-player-release-0-1-0.md) (player http client),
  [ADR-0027](0027-uplink-lease-dns.md) (lease DNS, error causes), [ADR-0017](0017-player-poc-scope.md) §3
  (credentials only on player-ctl.sock), docs/PLAYER_CLIENT.md (`session.open`).

## Context

The owner's TorrServer is set up with an `https` URL (IP address, custom port, no login). Core
handles https (the settings test and preload both pass). But `cinedrive-playerd` only speaks plain
http: `cd_http_parse_url` (native/player/src/http.c) answers an `https://` URL with
`https_unsupported`, `session.open` replies `bad_url`, and the UI shows «Сервер ответил ошибкой»
right after «Открытие…». We reproduced this on the desk with a real TorrServer
(tests/e2e/real_chain/). This is the car failure the owner reported. Adding TLS to the static player
(OpenSSL/mbedTLS in the glibc-2.27 build, its own trust store, plus the lease DNS) is a much bigger
change than relaying the bytes in Core, which already has TLS, trust rules and DNS.

## Decision

1. **Relay in Core.** `packages/core/stream_proxy.js` (`createStreamProxy`) listens on
   `127.0.0.1:<random port>`. The player supports only `host:port` URLs, so no unix socket is used.
   For an https TorrServer, Core registers the TorrServer stream URL together with its
   `Authorization` header and gives the player `http://127.0.0.1:<port>/s/<token>/<file name>`
   in `session.open`, **without `auth`**. Plain-http TorrServers keep the direct URL; nothing
   changes for them.
2. **Token.** 256 random bits (64 hex characters) per prepared playback, bound to one upstream
   URL and its headers. An unknown, revoked or expired token, a wrong `Host`, or a bad path gets
   404. The token ends on `revoke`, `revokeAll` or `close`, after 6 h with no request, or 24 h after
   registration at the latest. When it ends, its open relays are aborted. At most 8 tokens exist at
   once (the oldest is evicted). These times use a monotonic clock, so a jump of the car's wall clock
   (late time sync) cannot end a running playback.
3. **HTTP surface.** Only `GET` and `HEAD` are allowed (405 otherwise). A `Range` of the form
   `bytes=N-` or `bytes=N-M` is forwarded exactly as received (the player always sends `bytes=N-`).
   Any other `Range` form gets 416. These upstream headers come back unchanged: status,
   `Content-Range`, `Content-Length`, `Content-Type`, `Accept-Ranges`, `Last-Modified`, `ETag`.
   Redirects are not followed (3xx becomes 502), the same as the player. The player refuses chunked
   bodies, so the relay never sends one: a 206 without `Content-Length` gets it from its
   `Content-Range`, and any other response without a length ends when the connection closes.
4. **TLS and DNS** go through `packages/networking/http.js` `stream()`. Verification is always on,
   with an optional extra `ca` (the same as the settings test, which today uses none), lease DNS,
   `ecdhCurve: auto`. The relay uses its own non-keep-alive agents, so long media sockets do not
   take slots from the shared 8-per-origin pool that TorrServer control calls use. The agent's TLS
   session cache still lets a seek resume the session.
5. **Timing.** The relay waits up to 90 s for upstream headers (TorrServer sends nothing until the
   piece is there) and allows 30 s of silence mid-body. Time paused by backpressure does not count
   as silence. Before headers, a timeout gives 504 and any other failure gives 502. A failure in
   the middle of the body destroys the player connection. The player has its own 60 s header
   timeout. If the player gives up first, the relay aborts the upstream request.
6. **Streaming.** The relay pipes upstream to the player with backpressure at every step, and holds
   nothing in memory beyond the stream and socket buffers. When the player disconnects, the
   upstream request is aborted. Each token allows at most 4 upstream requests at once (the next
   gets 503 with `Retry-After: 1`), and the relay allows 16 in all. A connection without an accepted
   request is closed after 10 s, and at most 16 such connections stay open (a new one closes the
   oldest), so a local process without a token cannot use up Core's file descriptors. An accepted
   relay has no such time limit, because a paused player may keep its connection.
7. **Logs** contain only method, status, result, byte counts, durations, error codes and the port.
   They never contain URLs, paths, tokens or headers. A test checks this.

## Integration (core_playback.js, core_service.js)

- `createPlayback(opts)` takes `opts.streamProxy`. core_service creates it with
  `createStreamProxy({ log: log.child('relay') })`, passes it in, and calls `await streamProxy.close()`
  in Core's close. Pass `ca` only if a TorrServer trust-anchor setting is ever added; it must be the
  same value the settings test uses.
- In `prepare`, after `const req = t.client.streamRequest(...)` and the «settings changed» check:

  ```js
  let proxied = null;
  if (opts.streamProxy && opts.streamProxy.needsProxy(req.url)) {
      proxied = await opts.streamProxy.register({ url: req.url, headers: req.headers, name: file.path });
      so.url = proxied.url;           // loopback http URL
      delete so.auth;                 // the relay adds Authorization; the player gets no credentials
      tr.relay = true;                // lastPrepare: a flag only, never the URL or token
  }
  ```

  If `session.open` fails, only the new token is revoked, at once. When it succeeds, the new token
  becomes the current one and the replaced token stays valid for a grace period: 90 s, which is the
  60 s session TTL plus 30 s. One more successful prepare ends it earlier, so playback holds at most two
  opened sessions' tokens. The reason: an audio-track change or «Повторить» prepares a new session while
  the player still reads the old one. Revoking at that moment gave the old session a 404 and a fatal
  `source_gone`, which could stay on screen over the new playback. When `tsClient()` sees a changed
  signature (TorrServer edited or switched), and in `close()`, all tokens end at once (`revokeAll()`).
- If `register()` itself fails (the listener cannot bind), the error maps to `upstream` with the
  detail `relay`.
- `prefetchTail` and preload stay as they are (Core reaches https directly).

## Consequences

- The player needs no change for https TorrServers. The credentials stay in Core's memory. The
  player receives a capability URL that works only on loopback, until its token ends.
- Any local process that learns the token can read that one stream until the token ends. The token
  travels only on player-ctl.sock and is never logged.
- Throughput measured on the desk (not the car), on Node 8.16.2 in Docker (linux/amd64 on colima,
  6 vCPU), relaying 512 MiB from a FAKE https upstream to an http consumer, each in its own process:
  390–407 MiB/s through the relay versus 615–691 MiB/s reading the https upstream directly. The
  relay used about 2.8–3.0 ms of CPU per MiB (TLS decrypt plus the copy). RSS stayed flat at
  about 87 MiB for 512 MiB and 2 GiB transfers, so nothing builds up in memory. On the current Node
  (23, macOS) the relay reached about 1000 MiB/s at about 1.1 ms per MiB. A 20 Mbit/s stream is
  2.4 MiB/s, which is about 7 ms of CPU per second at the desk figure. CPU cost on the Apollo Lake
  is **UNKNOWN** until it is measured on the car.
- **A Core restart ends the relay, not the film (0.1.5).** The relay's port and tokens live only in Core's
  memory, so they are gone when Core crashes or the supervisor restarts it. Tokens and credentials are not
  written to disk to work around it. Instead the UI opens the same release again; see «Core restart during a
  film» below. A plain-http film does not depend on Core for its bytes.

### Core restart during a film (0.1.5)

- A `ready` reply of `playback.prepare` carries `release {infohash, title, keyed?}` and, when the relay is used,
  `relayRun`: a random id of this run of Core, also in `diag.status` as `runId`. None of them is a secret of the relay
  or the TorrServer. The infohash is not logged.
- When Core is back and its `runId` differs from the film's `relayRun`, the UI (`player_outage.js`) calls
  `playback.prepare` with the old `sourceId`, `fileIndex` and `release`, and opens the session at the place the film has
  reached. The film plays from the player's buffer meanwhile, and nothing is shown. The switch itself is a new session:
  the picture stands until the player has data again. A failure is tried again after 2, 4, 8, then every 15 s (40 tries).
- Not done: for a plain-http film; when Core only lost the UI's connection; when the film is buffered to its end; while
  the driving rules hold the film (ADR-0020), also after the stop until «Пуск». A film that was paused, by the user or by
  a call, is opened paused.
- Core, when it does not know the `sourceId`: it uses that torrent only. If TorrServer no longer has it, it is added by
  its infohash, except when it came through a keyed tracker link (`keyed`): a private torrent is never announced by its
  bare hash. No preload, because the player is already playing. `expired` means the release is gone (also when its file
  list does not come within 40 s).
- «Повторить» and another audio track send `release` too. On `expired` the sources of the film open with nothing started
  by itself; the source the user picks goes on from the same position.
- Alternative rejected: keeping the relay's port and token on disk, so that the player reconnects unnoticed. It would
  put a working capability URL on disk.

### Loopback TCP from the player uid to Core's uid on the car

Verdict: very probably allowed, **not proven on a car**. From a source review on 2026-12-06
(mgu-store at `94f505e`):

- **VERIFIED (by reading source): mgu-uplink does not block it.** Every rule in its `inet mgu_uplink`
  table is bound to the uplink or Wi-Fi interface, and its chains have policy accept (`firewall.go`).
  Its per-uid routing rules start at preference 1100, after the kernel's `local` table, which resolves
  127.0.0.1 (`netcfg.go`, `config.go`).
- **VERIFIED (by reading source): the Store's updater is built on the same kind of connection.**
  mgu-updater (`js/proxy.js`, `js/build.js`) runs an HTTP proxy on 127.0.0.1 with a random port as its
  fetch uid, for a client running as its build uid, and adds no firewall rule for it. Store pull requests
  describe such builds working on the iDrive 7 emulator; we found no statement about a real car.
- **INFERRED: BMW's own chains accept `lo`.** Stock services use 127.0.0.1, and the updater's proxy
  needs no rule of its own. This is not certain, because BMW's `ip filter output` chain does filter by
  uid: a comment in `firewall.go` says it sends uids it does not know to `logblocked`. Loopback works
  only if `lo` is accepted before that point.
- **UNKNOWN:** the actual `lo` rules in BMW's `ip filter` chains, whether they differ by firmware, and
  whether the emulator loads the same rules.

A human can settle it on the unit, read-only: `nft list table ip filter`, looking for an accept on `lo`
before the uid matches and `logblocked`. Playing a film over https also answers it. If loopback is
blocked, the player is expected to report `network` (after up to 120 s if packets are dropped), and
Core's log to show `stream proxy token ended` with `requests: 0`.

### Desk check

tests/e2e/real_chain, phase https, 2026-12-06: TorrServer MatriX.152 at `https://<ip>:8091`
without a login and the real release player: Playing, non-black frames, seeks, Ended, MP4 with its index
at the end, the same bytes for a Range read through the relay and directly. Every `session.open` carried
the loopback URL and no credentials.

## Alternatives rejected

- **TLS inside the player**: needs a TLS library in the static LGPL build, a trust store and
  certificate updates, plus TLS work in the decode process. Too large for a fix release.
- **Asking the owner to use http**: works, but the user's existing setup should work as it is.
- **Unix socket for the relay**: the player's URL parser accepts only `host:port`.
