<!-- SPDX-License-Identifier: MIT -->
# ADR-0021: Core API contract v1 and player session hand-off

- Status: Proposed
- Date: 2026-12-06
- Related: [CORE_API.md](../CORE_API.md), [PLAYER_CLIENT.md](../PLAYER_CLIENT.md);
  [ADR-0012](0012-core-ipc-http-details.md), [ADR-0016](0016-provider-review-fixes.md),
  [ADR-0017](0017-player-poc-scope.md), [ADR-0020](0020-driving-playback-setting.md);
  ARCHITECTURE §4.3-4.4, §5.3

(Number 0021: the gaps 0013/0014/0018/0019 may be held by parallel agents; 0021 was free when written.)

## Context

UI, Core, providers and player are built in parallel for release 0.1.0. ARCHITECTURE §4.3 lists
request families only by example and ADR-0012 fixed the envelope and a first set of names. The UI
needs a full table to build screens against a fake, and Core needs the same table to implement.

## Decision

1. **One normative table in code**: `packages/core_api/schemas.js` (+ `core_api_types.js`,
   `core_api_settings.js`). Core uses it for request validation (`serverSchemas()`), the UI client
   (`core_client.js`) validates replies and events with it, tests use strict mode. Docs explain it
   (CORE_API.md). `PROTO` stays 1; `API_VERSION` 1.0.0 (semver, minor = additive).
2. **Envelope unchanged** (ADR-0012 §2). Argument names never use `id/cmd/ev/seq`: TMDB ids are
   `tmdbId`/`personId`, settings entries `entryId`, cancellation `cancel {target}` where `target`
   is a request id. `sources.find`'s `searchId` is its request id.
3. **Canonical names** (refine ADR-0012 §3): `library.progress.save/get` (was `progress.*`),
   `diag.status` (was `health`), plus `library.history.*`, `library.continue.list`. Core may keep the
   old names as aliases; the UI uses only canonical ones.
4. **Settings v1**: parsers and TorrServers become lists (`parsers` ≤ 8, `torrservers` ≤ 4, exactly
   one primary) instead of one fixed `jackett/jacred/prowlarr/torrserver.*` group each; list
   secrets are write-only (`apiKeySet`/`passwordSet`), omitted = keep, `""` = clear. New keys:
   `player.*`, `playback.drivingMode/vimConsent/vimArmed` (ADR-0020), `torrserver.keyedLinkConsent`
   (ADR-0016), `cache.maxMB`. `playback.resume` becomes `player.resume`. Core migrates an existing
   `config.json` (old single entries → list entries with `entryId` = the old prefix).
5. **Driving-mode rules live in the contract** (`normalize` + `crossCheck`): mode 3 needs a current
   consent, arming needs mode 3; switching off and revoking always succeed and disarm. Core does not
   see the park state; the UI sends consent/arming only while parked.
6. **Streaming and limits**: `sources.partial` (≤ 25 results) / `sources.done`; replies ≤ 60 000
   bytes; Core trims `catalog.details` by bytes when field caps are not enough; season episodes paged
   by 40.
7. **Sources reach the UI without links**: no magnet/infohash/torrent URL in any reply; the UI
   addresses a source by `sourceId`. Each source carries a verdict `{level, score, reasons[code]}`
   from the Source Selection Engine with a fixed code list.
8. **Player hand-off**: Core calls `player-ctl.sock` `session.open {session, url, auth?, title,
   ttlMs}`; the UI calls `player.sock` `open {session, …}` with the single-use 60 s token returned
   by `playback.prepare`. New player error `bad_session`. The UI-side client has no `open {url}`.
9. **FAKE Core and FAKE player** (`dev/fake_core.js`, `dev/fake_player.js`) implement the whole
   contract from synthetic fixtures; `node dev/emu.js --fake-core` starts both and passes
   `CINEDRIVE_CORE_SOCK` / `CINEDRIVE_PLAYER_SOCK` to the app.

## Consequences

- Core (C-6, R-6a): implement the methods, settings migration, aliases; `packages/ipc/ipc_server.js`
  must pass the request id to handlers (`ctx.id`) and keep a per-connection id → cancel map for
  `cancel {target}`.
- Player: add `player-ctl.sock` + sessions, then drop `open {url}` (ADR-0017 §3). Until then the
  real player cannot be used through the UI.
- UI: build on `core_client.js` / `player_client.js` against the fakes now.
- ARCHITECTURE §4.3/§4.4 point to CORE_API.md / PLAYER_CLIENT.md.

## Alternatives considered

- Nested `args` object (avoids the `id` clash): rejected in ADR-0012; renaming fields is cheaper.
- `searchId` minted by Core: needs a second round trip before events can be routed; using the
  request id lets the client register before sending.
- UI receives the stream URL and opens the player itself: exposes TorrServer credentials and
  infohashes to the UI process (ARCHITECTURE §9.2); rejected.
