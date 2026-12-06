# ADR-0001: Runtime split — Node 8 UI app, Node 8 Core tool, native C player

- Status: Proposed
- Date: 2026-12-05
- Related: [ARCHITECTURE.md](../ARCHITECTURE.md) §2-3, [MGU_COMPATIBILITY.md](../MGU_COMPATIBILITY.md) §2, §6, §10

## Context

- OAP apps always run on MainApp's Node 8 (8.16.2 expected; 8.9.4 on 2019 units). VERIFIED,
  MGU_COMPATIBILITY §2.1. Store tools may run `/usr/bin/node` (same Node 8) or a shipped runtime such
  as `jap-node22` 22.23.4 (about 49 MB, third-party Store tool). VERIFIED, MGU_COMPATIBILITY §2.2.
- An unexpected app exit wipes the app's data folder, a second one uninstalls the app. VERIFIED
  (maintainer statement), MGU_COMPATIBILITY §6.
- Network egress is only for uids registered by tools via `component.json`, never root. VERIFIED,
  MGU_COMPATIBILITY §10.4.
- Video must be decoded outside the UI thread; HW decode is a C API (Intel MSDK). VERIFIED,
  PLAYER_RESEARCH §2.1.
- Precedents: mgu-lampa (app + root-launched Node backend under its own uid), RideTube (app + daemon
  + C++ decoder), mgu-media-client (app + optional native tool).

## Decision

1. **UI**: the OAP app `cinedrive`, Node 8 syntax and builtins only, kit-style.
2. **Core**: a Store tool service `cinedrive-core` on the system `/usr/bin/node` (Node 8), running as a
   dedicated non-root internet uid, started by a root supervisor (`cinedrive-d.service`) that drops
   privileges through a small C launcher. Core owns networking (TMDB, parsers, TorrServer control),
   storage, secrets and image decoding.
3. **Player**: `cinedrive-playerd`, C11, separate non-root internet uid with group `video`.
4. **No dependency on `jap-node22`** in v1.
5. Shared JS (`src/shared`, providers) is written once in Node 8 syntax and runs in both the UI and Core.

## Consequences

- One language level (Node 8) for all JS; one CI matrix; no 49 MB runtime dependency owned by another
  publisher.
- Durable state survives app crashes because it lives in Core.
- TLS for Core depends on the system Node's OpenSSL (UNKNOWN, U-P2). If it cannot reach TMDB or the
  user's HTTPS parsers, revisit (options: require `jap-node22` for Core only; or move HTTPS into C with
  an MIT/BSD/Apache TLS library).
- Three processes and three IPC endpoints to keep consistent; covered by versioned JSON-lines hello.

## Alternatives considered

- Everything in the OAP app (media-client style): no egress uid, data at risk from CorruptAppsHandler,
  decoding on the UI thread. Rejected.
- Core on `jap-node22`: modern JS and `node:sqlite` (flag status UNKNOWN), but adds a third-party
  dependency and 49 MB. Deferred; revisit trigger above.
- Core in C: more code for JSON/HTTP with no benefit at this data size. Rejected.

## Revisit when

Phase 0 survey shows Node ≠ 8.x, or TLS to TMDB fails from Node 8 on the car.
