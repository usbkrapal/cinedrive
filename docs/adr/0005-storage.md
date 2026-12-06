# ADR-0005: Storage — JSON-lines append log with snapshots and migrations in Core's state dir

- Status: Proposed
- Date: 2026-12-05
- Related: [ARCHITECTURE.md](../ARCHITECTURE.md) §8; [MGU_COMPATIBILITY.md](../MGU_COMPATIBILITY.md) §6, §12

## Context

- Node 8 has no built-in SQLite; no reference ships an SQLite addon for the car; `libsqlite3` on the
  unit is UNKNOWN; `node:sqlite` needs `jap-node22` and its flag status is UNKNOWN; mgu-python's
  `sqlite3` is UNKNOWN. MGU_COMPATIBILITY §12.
- References use atomic 0600 JSON files (ML `lampa_store.js`, RideTube `state/*.json`, MGU Browser
  bounded JSON). VERIFIED, MGU_COMPATIBILITY §12.
- The app's data folder is wiped by CorruptAppsHandler on an unexpected exit. VERIFIED, §6.
- Data size: bookmarks/history/timecodes in the low thousands of rows.

## Decision

- Core stores data in `/var/opt/cinedrive-d/state/` (uid C, 0700 dir, 0600 files).
- `config.json` (settings + secrets) rewritten atomically (`tmp` → `fsync` → `rename` → dir `fsync`).
- Per collection: `<name>.snap.json` (header with `schema`) + `<name>.log.jsonl` (`put`/`del` ops).
  Load = snapshot + replay; torn last line dropped; compaction at 512 lines or 256 KiB; one `.bak`.
- Migrations: ordered pure functions applied on load; new snapshot written before old is replaced; a
  newer-than-known schema opens read-only.
- Budgets with LRU eviction: bookmarks 5000, history 2000, timecodes 5000. Keys
  `(tmdbType, tmdbId, season, episode)`.

## Consequences

- Zero native dependencies for storage; works on Node 8 and in the desktop emulator unchanged.
- Queries are in-memory scans (fine at this size); full load at Core start.
- If data or query needs grow, the upgrade path is a self-built SQLite N-API addon (public domain,
  N-API 3/4 addons load on a car per MGU Browser's report) with a one-time import from the log format.

## Alternatives considered

- SQLite via `jap-node22` `node:sqlite`: third-party runtime + unknown flag. Rejected for v1.
- SQLite N-API addon now: ABI/build/audit cost without need. Deferred.
- Store in the app's data folder: lost on CorruptAppsHandler wipe. Rejected.
