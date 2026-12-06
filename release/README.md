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
sh native/launcher/test/run_docker.sh           # root-in-a-container test: launcher, supervisor, real Core, peer checks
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
(each against `cinedrive-playerd-SHA256SUMS`, the FFmpeg pin in `ffmpeg.lock` and the packaged player's hash), refuses dry-run, FIXTURE or
player-less builds and an app archive containing `oap-sdk`, and writes `catalog.json`, `SHA256SUMS`
and `publication-build.json`. `publish` verifies every hash, requires the tag to point at the
prepared commit, uploads into a **draft**, re-downloads every asset, publishes, and only then swaps
`catalog.json` in the `catalog` release (new one uploaded under a pending name first; the old one is
kept as `catalog-before-<v>.json`).

Rules: never replace the bytes of a published version (a changed build gets a new version); drafts
and prereleases are ignored by the Store; `@` is `%40` in URLs; no owner, host or key is written into
the code.

## Status

`native/player/release/build_docker.sh` exists and produced `dist/` on the desk; the dry run with that
player passes (`CD_PLAYER_BIN=dist/cinedrive-playerd-x86_64 sh release/dry_run.sh`). The release workflow
has never run on GitHub: do the first run on a test tag. Nothing here has run on a car.
