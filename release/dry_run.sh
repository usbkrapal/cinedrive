#!/bin/sh
# SPDX-License-Identifier: MIT
# Local dry run of the whole release (nothing is tagged, pushed or uploaded):
#
#   sh release/dry_run.sh [OUT]      default OUT = build/release (git-ignored), must not exist or be empty
#   CD_PLAYER_BIN=/path/cinedrive-playerd sh release/dry_run.sh     with a release player binary
#
# 1. native files in Docker (release/docker_build.sh -> build/native, reused when present)
# 2. tool package cinedrive-d@<v>.tgz (release/build.py --dry-run)
# 3. app package cinedrive@<v>.tgz (tools/build_store.py --release-package, kit from .kit/)
#    with CD_PLAYER_BIN, the LGPL files next to it (cinedrive-playerd-SHA256SUMS, FFmpeg tarball, ...;
#    dist/ or build/player/) are checked and listed as assets (CD_PLAYER_COMPLIANCE overrides the dir)
# 4. catalog.json (schema 2) + SHA256SUMS (release/publish.py prepare --dry-run)
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-$ROOT/build/release}
NATIVE=$ROOT/build/native
VERSION=$(node -p "require('$ROOT/package.json').version")
[ -f "$NATIVE/native-provenance.json" ] || sh "$ROOT/release/docker_build.sh" "$NATIVE"
if [ -e "$OUT" ] && [ -n "$(ls -A "$OUT")" ]; then echo "dry_run.sh: $OUT is not empty" >&2; exit 2; fi
mkdir -p "$OUT"
set -- --out "$OUT" --native "$NATIVE" --dry-run
if [ -n "${CD_PLAYER_BIN:-}" ]; then set -- "$@" --player "$CD_PLAYER_BIN"; fi
python3 "$ROOT/release/build.py" "$@" >/dev/null
if [ -f "$ROOT/.kit/KIT_COMMIT" ]; then KIT="--kit-dir .kit"; else KIT=""; fi   # relative: run from $ROOT
APPOUT=$(mktemp -d "${TMPDIR:-/tmp}/cinedrive-app.XXXXXX")
# shellcheck disable=SC2086
(cd "$ROOT" && MGU_OUT="$APPOUT" python3 tools/build_store.py --app cinedrive --version "$VERSION" --source apps/cinedrive --release-package $KIT)
cp "$APPOUT"/cinedrive@*.tgz "$OUT/"
rm -rf "$APPOUT"
COMMIT=$(git -C "$ROOT" rev-parse HEAD)
COMPLIANCE=""
if [ -n "${CD_PLAYER_BIN:-}" ]; then
  DIR=${CD_PLAYER_COMPLIANCE:-$(dirname "$CD_PLAYER_BIN")}
  if [ -f "$DIR/cinedrive-playerd-SHA256SUMS" ]; then COMPLIANCE=$DIR
  elif [ -n "${CD_PLAYER_COMPLIANCE:-}" ]; then echo "dry_run.sh: CD_PLAYER_COMPLIANCE=$DIR has no cinedrive-playerd-SHA256SUMS" >&2; exit 2; fi
fi
if [ -n "$COMPLIANCE" ]; then set -- --player-compliance "$COMPLIANCE"; else set --; fi
python3 "$ROOT/release/publish.py" prepare --out "$OUT" --version "$VERSION" --commit "$COMMIT" --dry-run "$@"
echo "dry_run.sh: artifacts in $OUT" >&2
ls -l "$OUT" >&2
