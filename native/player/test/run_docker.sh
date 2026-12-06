#!/bin/sh
# SPDX-License-Identifier: MIT
# Builds cinedrive-playerd (PoC) and runs all its tests inside Docker (linux/amd64, like the car).
#
#   sh native/player/test/run_docker.sh            # build image if needed, build, unit + integration tests
#   CD_PLAYER_SANITIZE=1 sh native/player/test/run_docker.sh   # same with ASan/UBSan
#   sh native/player/test/run_docker.sh -k seek    # only integration tests whose name contains "seek"
#
# The source is copied into a throwaway container with `docker cp` (no bind mounts: they do not work
# with every Docker VM). Test clips are generated inside the container with ffmpeg (synthetic
# testsrc2 + sine, nothing downloaded). Exit code: the tests'.
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${CD_PLAYER_IMAGE:-cinedrive-player-dev}
PLATFORM=${CD_PLAYER_PLATFORM:-linux/amd64}

command -v docker >/dev/null 2>&1 || { echo "run_docker.sh: docker not found" >&2; exit 2; }

if [ "${CD_PLAYER_REBUILD:-0}" = 1 ] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "run_docker.sh: building image $IMAGE ($PLATFORM)" >&2
    docker build --platform "$PLATFORM" -t "$IMAGE" "$HERE/docker" >&2
fi

if [ "$(uname -s)" = "Darwin" ]; then
    TAR_FLAGS="--no-xattrs --no-mac-metadata"
    export COPYFILE_DISABLE=1
else
    TAR_FLAGS=""
fi

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/cd-player.XXXXXX")
CID=""
cleanup() {
    if [ -n "$CID" ]; then docker rm -f "$CID" >/dev/null 2>&1 || true; fi
    rm -rf "$STAGE"
}
trap cleanup EXIT INT TERM

# shellcheck disable=SC2086
(cd "$HERE" && tar $TAR_FLAGS --exclude ./build --exclude ./out -cf - . ) | (cd "$STAGE" && tar -xf -)

CID=$(docker create --platform "$PLATFORM" -w /src -e CD_PLAYER_SANITIZE="${CD_PLAYER_SANITIZE:-0}" \
      "$IMAGE" sh /src/test/in_container.sh "$@")
docker cp "$STAGE/." "$CID:/src"
set +e
docker start -a "$CID"
STATUS=$?
set -e
# Keep the binary and the test log for inspection (git-ignored build dir).
mkdir -p "$HERE/build/docker"
docker cp "$CID:/src/build/cinedrive-playerd" "$HERE/build/docker/" >/dev/null 2>&1 || true
docker cp "$CID:/src/out/." "$HERE/build/docker/" >/dev/null 2>&1 || true
exit $STATUS
