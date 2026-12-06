# ADR-0010: Kit pin for development and the apps/ packages/ services/ layout

- Status: Proposed
- Date: 2026-12-05
- Related: [ARCHITECTURE.md](../ARCHITECTURE.md) §6.1, §10, §11; [ROADMAP.md](../ROADMAP.md) Phase 0;
  [ADR-0002](0002-renderer.md)

## Context

- ROADMAP Phase 0 names idrive7-apps commit `15736131e39186c15e5e7641c525fbed6d63db68` as the kit pin;
  ARCHITECTURE §6.1 checked the kit client against that commit (no `VIDEO`/op 19). We have no
  recorded archive hash for it yet.
- mgu-lampa (ours, MIT) and MGU Browser 0.16.1 pin commit `9b5e9cf8a49399939d51d3458fb29b6a3cec8346`
  with archive SHA-256 `153634148de77dfa88b21a3c7d9c1afd6d27ad528f932f79f98666e02dfeb150`, and ML's
  dev-only emulator patches (touch claim before the back column, long press) are written against it.
- ARCHITECTURE §11 plans `src/ui`, `src/core`, `src/providers`, `src/platform`, `src/shared`,
  `service/`. The team was given the areas `apps/`, `packages/`, `services/` instead.
- The kit build copies only the top-level `*.js` of `apps/<id>/` into the app (folders become `.pack`
  data), so modules outside `apps/<id>/` must be flattened into it.

## Decision

1. **Kit pin for now: `9b5e9cf`** with the hash above, fetched and verified by `tools/fetch_kit.py`
   into `.kit/` (unpatched). Development patches are applied only to the `.dev/kit` copy by
   `dev/emu.js` and `dev/emu_patches/*.js`.
2. **Bump to `15736131` (or newer) as a tracked task** (TASKS.md, area emulator): download once, record
   the archive SHA-256 in `tools/fetch_kit.py`, re-check the built-in dev patches and every
   `dev/emu_patches` module against it, re-run the suite and the emulator. Whatever the app vendors
   from the kit runtime (ADR-0002) must name the same commit.
3. **Layout**: `apps/cinedrive/` (OAP app entry, `app.json`, icon), `packages/<name>/` (shared Node 8
   libraries: UI, platform adapter, IPC, providers, core logic), `services/<name>/` (tool services:
   Core, supervisor), `native/` (C), `dev/`, `tools/`, `test/`. `src/` from ARCHITECTURE §11 maps onto
   `packages/` one to one (`src/ui` → `packages/ui`, …); `service/` → `services/`.
4. **Flat app folder**: `tools/app_bundle.js` collects `apps/<id>/*.js` and, transitively, every
   `packages/**` module they `require` (literal relative paths only), stages each under its basename,
   rewrites the specifiers, and converts required JSON to `<name>.json.js`. Basenames must be unique
   across what the app requires. `dev/emu.js` uses it now; the release build must use the same
   module.

## Consequences

- The emulator works today with a proven kit and proven patches; the bump is explicit work, not a
  silent drift.
- Until the bump, kit facts quoted from `15736131` in the docs may differ from what the emulator runs.
- Packages that ship in the app cannot use nested relative paths that collide by basename and cannot
  `require` the kit directly from `packages/` (the kit is only at `./kit/` inside the built app):
  `apps/cinedrive/main.js` passes kit objects in.

## Alternatives considered

- Pin `15736131` immediately with a trust-on-first-use hash: no review of the dev patches against it
  yet. Deferred to the tracked task.
- Teach the kit build to copy package folders (patch `build.py`): the Store builds with the unpatched
  kit tool, so the shipped app would differ from the emulator. Rejected.
