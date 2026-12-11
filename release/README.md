<!-- SPDX-License-Identifier: MIT -->
# Building and publishing a CINEDRIVE release

Design: [ADR-0024](../docs/adr/0024-supervisor-and-store-packaging.md). Users: [docs/INSTALL.md](../docs/INSTALL.md).

The Store channel is **GitHub Releases** of this repository with a schema-2 `catalog.json` in the
release tagged `catalog`. A version release `v<v>` holds:

- `cinedrive-d@<v>.tgz`: the root tool (supervisor, Core, launcher, `peer_uid.node`, player), `release/build.py`;
- `cinedrive@<v>.tgz`: the app without `oap-sdk` (`tools/build_store.py --release-package`);
- `tool-provenance.json`, `catalog.json`, `SHA256SUMS`;
- the player's LGPL-2.1 files (ADR-0006, docs/PLAYER.md §11): `ffmpeg-<v>.tar.xz` (the exact source),
  `ffmpeg-<v>-CONFIGURE_LINE.txt`, `LICENSE.FFmpeg-LGPL-2.1.txt`, `cinedrive-playerd-objects.tar` (relink),
  `cinedrive-playerd-BUILDINFO.txt`, `cinedrive-playerd-audit.txt`, `cinedrive-playerd-SHA256SUMS`
  (`prepare --player-compliance build/player`; the licence texts are also inside both `.tgz` under
  `licenses/`).

The Store can also build the app from source through `mgu-repo.json` (schema 1) with the owner's
`oap-sdk`. Nothing in the build tags, pushes or uploads. Publishing happens only in
`.github/workflows/release.yml` after a maintainer pushes a `v<version>` tag, and the version in
`package.json`, `apps/cinedrive/app.json` and `mgu-repo.json` `requires["cinedrive-d"]` must be equal.

## Local dry run (laptop + Docker)

```sh
export DOCKER_HOST=… DOCKER_CONFIG=…            # as in CLAUDE.md
node tools/gen_paths.js --check                 # native/launcher/paths.h matches identity.json
sh release/docker_build.sh build/native         # Ubuntu 18.04 builder: static launcher + peer_uid.node (N-API 3, Node 8.16.2 headers)
sh native/launcher/test/run_docker.sh           # root-in-a-container test: launcher, supervisor, real Core, peer checks, player group rule
CINEDRIVE_PLAYER_BIN=build/player/cinedrive-playerd CINEDRIVE_REQUIRE_REAL_PLAYER=1 sh native/launcher/test/run_docker.sh   # + the real player accepts the launcher's argv (ubuntu:18.04); required in release.yml and ci.yml
sh release/dry_run.sh                           # -> build/release: both .tgz, catalog.json (dryRun), SHA256SUMS
CD_PLAYER_BIN=/path/cinedrive-playerd sh release/dry_run.sh build/release-p   # with a release player
```

A dry run is marked `"dryRun": true` and `notPublishable` in `catalog.json`; `publish.py` refuses it.

The builder image (`native/docker/Dockerfile`) pins both base images by digest and the toolchain
packages (gcc-7, binutils, libc6-dev, python3) to exact Ubuntu 18.04 versions, and records the full
package list in `/etc/cinedrive-native-dev.versions`; `CD_NATIVE_REBUILD=1` rebuilds it. A rebuilt
image produced byte-identical native files (2026-12-06). The `.tgz` packaging is deterministic for
given inputs.

## Tool package (`release/build.py`)

- `--native DIR`: checks every file against `native-provenance.json` (sha256, source sha256,
  identity sha256) and audits it again (`release/elf_audit.py`: ELF64 x86-64, GLIBC ≤ 2.27,
  allowed NEEDED only, no RPATH/RUNPATH; the launcher must be static).
- `--player FILE`: the glibc ≤ 2.27 release player (player area, `native/player/release/`).
  Required unless `--dry-run`.
- `--fake-native`: FIXTURE placeholders for packaging tests only (needs `--dry-run`).
- `TMDB_API_KEY` (environment, ADR-0026): the owner's TMDB v3 key from the GitHub secret of the same
  name. Required unless `--dry-run` (an empty or malformed value fails before anything is built; the
  value is never printed). Written only as `files/services/cinedrive-core/tmdb_builtin_key.json`;
  provenance says only `tmdbKey.present`. A dry run without it records `incomplete: tmdb-key`.
- `CINEDRIVE_REPORT_URL` (environment, optional, ADR-0028): the error-report relay address from the
  GitHub repository **variable** of the same name (not a secret). `https://host[:port]` only, the
  Worker's origin (a trailing `/report` is removed; another path, userinfo, query or fragment fails
  the build, because Core appends `/report` itself). Written as
  `files/services/cinedrive-core/report_relay.json` `{"schema":1,"url":…}`; provenance records
  `reportRelay.present`. Unset: no file, the release cannot send reports (not an error; `release.yml`
  prints a warning).
- Stages the supervisor, Core and the closure of its literal requires from `services/` and
  `packages/` (never `test/`, `fixtures/`, `node_modules/`), `check.sh`, notices and licences,
  `build-provenance.json`; writes `component.json` with `files[]` (sha256, mode) and a deterministic
  `.tgz` (sorted, modes 0644/0755, uid/gid/mtime 0, gzip mtime 0). Refuses root.

## Publishing (CI only)

```sh
python3 release/publish.py prepare --out OUT --commit <40-hex> --repository owner/repo --player-compliance build/player
python3 release/publish.py publish --out OUT --tag v<version> --repository owner/repo
```

`prepare` (offline) re-checks the tool payload against `component.json`, requires the player's LGPL files
(each against `cinedrive-playerd-SHA256SUMS`, the FFmpeg pin in `ffmpeg.lock` and the packaged player's hash), refuses dry-run, FIXTURE,
player-less or keyless builds (ADR-0026), an app archive containing `oap-sdk`, a key file or the key, and writes `catalog.json`, `SHA256SUMS`
and `publication-build.json`. `publish` verifies every hash, requires the tag to point at the
prepared commit, uploads into a **draft**, re-downloads every asset, publishes, and only then swaps
`catalog.json` in the `catalog` release (new one uploaded under a pending name first; the old one is
kept as `catalog-before-<v>.json`).

Rules: never replace the bytes of a published version (a changed build gets a new version); drafts
and prereleases are ignored by the Store; `@` is `%40` in URLs; no owner, host or key is written into
the code.

## The TMDB_API_KEY secret (ADR-0026)

- **Who sets it:** the repository owner, once, in GitHub: Settings, Secrets and variables, Actions,
  repository secret `TMDB_API_KEY`, value = the owner's own TMDB v3 API key registered for CINEDRIVE.
  Agents and contributors never see, ask for or create it. It is not a Lampa or third-party key.
- **Where it goes:** `release.yml` passes it by `env` to the packaging step only (read-only build job
  token unchanged). It lands in `cinedrive-d` as `files/services/cinedrive-core/tmdb_builtin_key.json`
  and nowhere else; the app package `cinedrive` never contains it, `publish.py prepare` refuses a
  build where it does. The keyed hand-over artifact between jobs is kept 1 day.
- **Release fails without it:** an empty or missing secret stops the workflow (shell guard) and
  `build.py` without `--dry-run` exits 1; there is no keyless release.
- **Rotating:** create the new key at TMDB, replace the secret value in GitHub, cut a new release
  (patch version); the key in an installed package changes only when users update. Revoke the old key
  at TMDB after the new release is published. A key leaked in a log or a package must be rotated at once.
- **Local and CI without the secret:** `--dry-run` allows a missing key (provenance records
  `incomplete: tmdb-key`; not publishable); desk and e2e runs use the env var `CINEDRIVE_TMDB_KEY`
  with a FIXTURE value. Never write a real value into the repo, docs, tests or logs.

## The CINEDRIVE_REPORT_URL variable (ADR-0028)

- A repository **variable** (Settings, Secrets and variables, Actions, Variables), not a secret: it is
  only the address of the owner's report relay (`relay/report-worker/`), which keeps the Telegram bot
  token and chat id as Cloudflare Worker secrets. `.github/workflows/report-relay-deploy.yml` deploys
  the relay and sets the variable; otherwise the maintainer sets it to the Worker URL by hand.
- `release.yml` passes `vars.CINEDRIVE_REPORT_URL` to the packaging step. Desk runs use the env var
  `CINEDRIVE_REPORT_URL` for Core directly (only when the package file is absent).

## Status

`native/player/release/build_docker.sh` exists and produced `dist/` on the desk; the dry run with that
player passes (`CD_PLAYER_BIN=dist/cinedrive-playerd-x86_64 sh release/dry_run.sh`). The release workflow
has never run on GitHub: do the first run on a test tag. Nothing here has run on a car.
