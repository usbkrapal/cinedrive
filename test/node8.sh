#!/bin/sh
# SPDX-License-Identifier: MIT
# Runs the whole test suite under real Node 8.16.2 (the head unit's Node, MGU_COMPATIBILITY §2.1).
#
#   sh test/node8.sh [test/run.js arguments...]
#
# - If `node -v` here is already v8.16.2, the suite runs directly.
# - Otherwise it uses Docker: image $CINEDRIVE_NODE8_IMAGE (default node:8.16.2-slim, the official
#   image, linux/amd64 like the car; pulled when missing). The repo is copied into a throwaway
#   container with `docker cp` (bind mounts do not work with every Docker VM setup), without .git,
#   .dev, node_modules, build and dist. .kit/ is copied when present so the emulator staging test runs.
#   Use DOCKER_HOST / DOCKER_CONFIG from your environment as usual.
# Exit code: the suite's.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${CINEDRIVE_NODE8_IMAGE:-node:8.16.2-slim}
PLATFORM=${CINEDRIVE_NODE8_PLATFORM:-linux/amd64}

if command -v node >/dev/null 2>&1 && [ "$(node -v)" = "v8.16.2" ]; then
    cd "$ROOT"
    exec node test/run.js "$@"
fi

command -v docker >/dev/null 2>&1 || { echo "node8.sh: need Node v8.16.2 on PATH or Docker" >&2; exit 2; }

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "node8.sh: pulling $IMAGE ($PLATFORM)" >&2
    docker pull --platform "$PLATFORM" "$IMAGE" >&2
fi

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/cinedrive-node8.XXXXXX")
CID=""
cleanup() {
    if [ -n "$CID" ]; then docker rm -f "$CID" >/dev/null 2>&1 || true; fi
    rm -rf "$STAGE"
}
trap cleanup EXIT INT TERM

if [ "$(uname -s)" = "Darwin" ]; then
    TAR_FLAGS="--no-xattrs --no-mac-metadata"
    export COPYFILE_DISABLE=1
else
    TAR_FLAGS=""
fi
# shellcheck disable=SC2086
(cd "$ROOT" && tar $TAR_FLAGS --exclude ./.git --exclude ./.dev --exclude ./node_modules \
    --exclude ./build --exclude ./dist -cf - . ) | (cd "$STAGE" && tar -xf -)

# Arguments are passed as separate words (no shell re-parsing inside the container).
CID=$(docker create --platform "$PLATFORM" -w /work "$IMAGE" node test/run.js "$@")
docker cp "$STAGE/." "$CID:/work"

echo "node8.sh: running the suite in $IMAGE" >&2
set +e
docker start -a "$CID"
STATUS=$?
set -e
exit $STATUS
