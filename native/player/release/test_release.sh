#!/bin/sh
# SPDX-License-Identifier: MIT
# Runs the player test suite against the RELEASE binary (docs/PLAYER.md §9, §11):
#   1. Debian 12 dev image: unit fakes built, synthetic clips generated, the whole integration suite
#      (incl. the FAKE MSDK and slow-DNS shims) against dist/cinedrive-playerd-x86_64.
#   2. Ubuntu 18.04 (glibc 2.27, the unit's glibc) + python3 + libasound2: the same suite without the shims
#      (they are built against Debian's libraries) but with the FAKE libasound that build.sh made with the
#      release toolchain (0.1.7 PCM cases) and the real alsa-lib (ABI case); proves the binary runs on glibc 2.27. That image has
#      no ffmpeg: the AAC cuts the tests make are kept (--keep-cuts) and
#   3. measured in the Debian 12 dev image (--measure-kept): sync and sound of the glibc 2.27 run.
# In both containers /lib/ld-linux-x86-64.so.2 (the unit's loader path, MGU_COMPATIBILITY §1) is a
# symlink to the distribution's loader; Debian/Ubuntu keep it under /lib64.
#
#   sh native/player/release/test_release.sh [BINARY] [-k NAME]
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
BIN=${1:-$ROOT/dist/cinedrive-playerd-x86_64}
[ $# -gt 0 ] && shift
PLATFORM=linux/amd64
DOCKERFILE_HASH=$( (sha256sum 2>/dev/null || shasum -a 256) < "$HERE/docker/Dockerfile" | cut -c1-12)
DEV_IMAGE=${CD_PLAYER_IMAGE:-cinedrive-player-dev:df-$DOCKERFILE_HASH}   # the image run_docker.sh builds
RT_IMAGE=cinedrive-player-glibc227-test:asound   # + libasound2 (the real-alsa ABI case)
FAKES=$HERE/build/release-fakes                    # FAKE libasound.so.2 built by build.sh (glibc 2.27)
# shellcheck disable=SC1091
. "$HERE/release/ffmpeg.lock"
[ -f "$BIN" ] || { echo "test_release.sh: no binary at $BIN (run release/build.sh)" >&2; exit 2; }
[ -f "$FAKES/fake_asound/libasound.so.2" ] || { echo "test_release.sh: no $FAKES (run release/build.sh)" >&2; exit 2; }
if [ "$(uname -s)" = "Darwin" ]; then TAR_FLAGS="--no-xattrs --no-mac-metadata"; export COPYFILE_DISABLE=1; else TAR_FLAGS=""; fi

docker image inspect "$DEV_IMAGE" >/dev/null 2>&1 || docker build --platform "$PLATFORM" -t "$DEV_IMAGE" "$HERE/docker" >&2
if ! docker image inspect "$RT_IMAGE" >/dev/null 2>&1; then
    printf 'FROM %s\nRUN apt-get update && apt-get install -y --no-install-recommends python3 procps libasound2 && rm -rf /var/lib/apt/lists/*\n' \
        "$BASE_IMAGE" | docker build --platform "$PLATFORM" -t "$RT_IMAGE" - >&2
fi

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/cd-player-reltest.XXXXXX")
CID=""
cleanup() { if [ -n "$CID" ]; then docker rm -f "$CID" >/dev/null 2>&1 || true; fi; rm -rf "$STAGE"; }
trap cleanup EXIT INT TERM
mkdir -p "$STAGE/src" "$STAGE/media"
# shellcheck disable=SC2086
(cd "$HERE" && tar $TAR_FLAGS --exclude ./build --exclude ./out -cf - .) | (cd "$STAGE/src" && tar -xf -)
cp "$BIN" "$STAGE/src/cinedrive-playerd-release"
mkdir -p "$STAGE/src/release-fakes"
cp -R "$FAKES/." "$STAGE/src/release-fakes/"
mkdir -p "$HERE/build/release-test"
status=0

echo "== [1/3] Debian 12 dev image, release binary, all integration tests" >&2
CID=$(docker create --platform "$PLATFORM" -w /src "$DEV_IMAGE" sh -c '
  set -e
  ln -sf /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2
  mkdir -p out
  cmake -S . -B build >/dev/null && cmake --build build -j"$(nproc)" --target fake_slow_dns fake_msdk fake_asound fake_asound_nosym >out/build.log 2>&1
  sh test/gen_media.sh /tmp/cd-media >out/gen_media.log 2>&1
  ./cinedrive-playerd-release --version
  set +e
  python3 -I test/integration.py --bin ./cinedrive-playerd-release --media /tmp/cd-media \
      --dns-shim build/libfake_slow_dns.so --fake-msdk build/libfake_msdk.so \
      --fake-asound build/fake_asound/libasound.so.2 --fake-asound-nosym build/fake_asound_nosym/libasound.so.2 \
      "$@" >out/integration-release-debian12.log 2>&1
  rc=$?
  cat out/integration-release-debian12.log
  exit $rc' sh "$@")
docker cp "$STAGE/src/." "$CID:/src"
docker start -a "$CID" || status=1
docker cp "$CID:/src/out/integration-release-debian12.log" "$HERE/build/release-test/" >/dev/null 2>&1 || true
docker cp "$CID:/tmp/cd-media/." "$STAGE/media/"
docker rm -f "$CID" >/dev/null
CID=""

echo "== [2/3] Ubuntu 18.04 (glibc 2.27), release binary, integration tests without shims" >&2
CID=$(docker create --platform "$PLATFORM" -w /src "$RT_IMAGE" sh -c '
  set -e
  ln -sf /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2
  mkdir -p out
  ldd --version | head -1
  ./cinedrive-playerd-release --version
  set +e
  python3 -I test/integration.py --bin ./cinedrive-playerd-release --media /media --keep-cuts /src/out/kept \
      --fake-asound release-fakes/fake_asound/libasound.so.2 --fake-asound-nosym release-fakes/fake_asound_nosym/libasound.so.2 "$@" \
      >out/integration-release-glibc227.log 2>&1
  rc=$?
  cat out/integration-release-glibc227.log
  exit $rc' sh "$@")
docker cp "$STAGE/src/." "$CID:/src"
docker cp "$STAGE/media/." "$CID:/media"
docker start -a "$CID" || status=1
docker cp "$CID:/src/out/integration-release-glibc227.log" "$HERE/build/release-test/" >/dev/null 2>&1 || true
mkdir -p "$STAGE/kept"
docker cp "$CID:/src/out/kept/." "$STAGE/kept/" >/dev/null 2>&1 || true
docker rm -f "$CID" >/dev/null
CID=""

if [ -f "$STAGE/kept/cuts.jsonl" ]; then
    echo "== [3/3] Debian 12 dev image: sync of the AAC cuts the glibc 2.27 run made" >&2
    CID=$(docker create --platform "$PLATFORM" -w /src "$DEV_IMAGE" python3 -I test/integration.py --measure-kept /kept)
    docker cp "$STAGE/src/." "$CID:/src"
    docker cp "$STAGE/kept/." "$CID:/kept"
    docker start -a "$CID" || status=1
else
    echo "== [3/3] no cuts kept by the glibc 2.27 run (no test that checks sync was selected)" >&2
fi
exit $status
