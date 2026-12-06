#!/bin/sh
# SPDX-License-Identifier: MIT
# Builds the native files of the cinedrive-d tool in the Ubuntu 18.04 builder image
# (native/docker/Dockerfile) and copies them to OUT (default build/native):
#
#   sh release/docker_build.sh [OUT]          CD_NATIVE_REBUILD=1 rebuilds the image
#
# Sources go in and results come out with `docker cp` (no bind mounts: colima does not mount
# /private/tmp). Used locally and by .github/workflows/release.yml. Use DOCKER_HOST/DOCKER_CONFIG
# from your environment.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-$ROOT/build/native}
IMAGE=${CD_NATIVE_IMAGE:-cinedrive-native-dev}
PLATFORM=linux/amd64

node "$ROOT/tools/gen_paths.js" --check
if [ "${CD_NATIVE_REBUILD:-0}" = 1 ] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    docker build --platform "$PLATFORM" -t "$IMAGE" "$ROOT/native/docker" >&2
fi
mkdir -p "$OUT"
if [ -n "$(ls -A "$OUT")" ]; then echo "docker_build.sh: $OUT must be empty" >&2; exit 2; fi

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/cinedrive-native.XXXXXX")
CID=""
cleanup() { if [ -n "$CID" ]; then docker rm -f "$CID" >/dev/null 2>&1 || true; fi; rm -rf "$STAGE"; }
trap cleanup EXIT INT TERM
if [ "$(uname -s)" = "Darwin" ]; then export COPYFILE_DISABLE=1; TAR_FLAGS="--no-xattrs --no-mac-metadata"; else TAR_FLAGS=""; fi
# shellcheck disable=SC2086
(cd "$ROOT" && tar $TAR_FLAGS -cf - native/launcher native/peer_uid release/native_build.py release/elf_audit.py \
    services/supervisor/identity.json) | (cd "$STAGE" && tar -xf -)

CID=$(docker create --platform "$PLATFORM" -w /src "$IMAGE" python3 -I /src/release/native_build.py --out /out)
docker cp "$STAGE/." "$CID:/src"
docker start -a "$CID" >&2
docker cp "$CID:/out/." "$OUT"
echo "docker_build.sh: native files in $OUT" >&2
