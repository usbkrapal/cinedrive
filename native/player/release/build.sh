#!/bin/sh
# SPDX-License-Identifier: MIT
# Reproducible release build of cinedrive-playerd for the head unit (docs/PLAYER.md §11, ADR-0003,
# ADR-0006, ADR-0023). Host needs: docker (linux/amd64), curl, sha256sum or shasum.
#
#   sh native/player/release/build.sh                 # -> dist/ (repo root)
#   CD_RELEASE_VERSION=0.1.7 CD_DIST_DIR=/some/dir sh native/player/release/build.sh
#   CD_FFMPEG_TARBALL=/path/ffmpeg-5.1.11.tar.xz sh ...   # use a local copy (hash still checked)
#
# Steps: fetch the pinned FFmpeg tarball (ffmpeg.lock) and check its SHA-256 -> build (or reuse) the
# toolchain image (Ubuntu 18.04 by digest, glibc 2.27, FFmpeg built static with
# ffmpeg_configure.sh) -> compile, unit-test, audit and package inside a throwaway container
# (in_container.sh; source copied with docker cp, no bind mounts) -> copy to dist/:
#   cinedrive-playerd-x86_64, cinedrive-playerd-x86_64.debug, cinedrive-playerd-BUILDINFO.txt,
#   cinedrive-playerd-audit.txt, cinedrive-playerd-objects.tar, ffmpeg-<v>.tar.xz (the exact source),
#   ffmpeg-<v>-CONFIGURE_LINE.txt, LICENSE.FFmpeg-LGPL-2.1.txt, cinedrive-playerd-SHA256SUMS.
# Also (not a release file): native/player/build/release-fakes/, the test-only FAKE libasound.so.2 built with the
# release toolchain, for test_release.sh.
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd)          # native/player
ROOT=$(cd "$HERE/../.." && pwd)
REL="$HERE/release"
# shellcheck disable=SC1091
. "$REL/ffmpeg.lock"
# default: the repo's package.json version (release.yml also passes the tag's version explicitly)
PKG_VERSION=$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -n 1)
VERSION=${CD_RELEASE_VERSION:-$PKG_VERSION}
[ -n "$VERSION" ] || { echo "build.sh: no version (CD_RELEASE_VERSION or package.json)" >&2; exit 2; }
DIST=${CD_DIST_DIR:-$ROOT/dist}
PLATFORM=linux/amd64
CACHE="$HERE/build/release-cache"                # git-ignored
TARBALL="ffmpeg-$FFMPEG_VERSION.tar.xz"

command -v docker >/dev/null 2>&1 || { echo "build.sh: docker not found" >&2; exit 2; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
if [ "$(uname -s)" = "Darwin" ]; then TAR_FLAGS="--no-xattrs --no-mac-metadata"; export COPYFILE_DISABLE=1; else TAR_FLAGS=""; fi

# 1. FFmpeg source, hash-checked
mkdir -p "$CACHE"
if [ -n "${CD_FFMPEG_TARBALL:-}" ]; then
    cp "$CD_FFMPEG_TARBALL" "$CACHE/$TARBALL.part"
    mv "$CACHE/$TARBALL.part" "$CACHE/$TARBALL"
elif [ ! -f "$CACHE/$TARBALL" ]; then
    echo "build.sh: fetching $FFMPEG_URL" >&2
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 600 -o "$CACHE/$TARBALL.part" "$FFMPEG_URL"
    mv "$CACHE/$TARBALL.part" "$CACHE/$TARBALL"
fi
GOT=$(sha256 "$CACHE/$TARBALL")
if [ "$GOT" != "$FFMPEG_SHA256" ]; then
    echo "build.sh: SHA-256 mismatch for $TARBALL: got $GOT, want $FFMPEG_SHA256" >&2
    rm -f "$CACHE/$TARBALL"
    exit 1
fi
echo "build.sh: $TARBALL sha256 ok" >&2

# 2. Toolchain image (tag carries the inputs' hash: a changed configure line rebuilds FFmpeg)
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/cd-player-rel.XXXXXX")
CID=""
cleanup() { if [ -n "$CID" ]; then docker rm -f "$CID" >/dev/null 2>&1 || true; fi; rm -rf "$STAGE"; }
trap cleanup EXIT INT TERM
INPUTS=$(cat "$REL/Dockerfile" "$REL/ffmpeg_configure.sh" "$REL/ffmpeg.lock" | { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; } | cut -c1-12)
IMAGE="cinedrive-player-release:ffmpeg-$FFMPEG_VERSION-$INPUTS"
if [ "${CD_PLAYER_REBUILD:-0}" = 1 ] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "build.sh: building toolchain image $IMAGE (FFmpeg from source, takes minutes)" >&2
    mkdir -p "$STAGE/ctx"
    cp "$REL/Dockerfile" "$REL/ffmpeg_configure.sh" "$CACHE/$TARBALL" "$STAGE/ctx/"
    docker build --platform "$PLATFORM" --build-arg BASE_IMAGE="$BASE_IMAGE" \
        --build-arg FFMPEG_VERSION="$FFMPEG_VERSION" --build-arg FFMPEG_SHA256="$FFMPEG_SHA256" \
        -t "$IMAGE" "$STAGE/ctx" >&2
fi
IMAGE_ID=$(docker image inspect "$IMAGE" --format '{{.Id}}')

# 3. Build in a throwaway container
mkdir -p "$STAGE/src"
# shellcheck disable=SC2086
(cd "$HERE" && tar $TAR_FLAGS --exclude ./build --exclude ./out -cf - .) | (cd "$STAGE/src" && tar -xf -)
CID=$(docker create --platform "$PLATFORM" -w /src -e FFMPEG_VERSION="$FFMPEG_VERSION" -e FFMPEG_SHA256="$FFMPEG_SHA256" \
      "$IMAGE" sh /src/release/in_container.sh "$VERSION")
docker cp "$STAGE/src/." "$CID:/src"
docker start -a "$CID"
mkdir -p "$STAGE/out"
docker cp "$CID:/out/." "$STAGE/out/"

# 4. dist/
mkdir -p "$DIST"
cp "$STAGE/out/cinedrive-playerd-x86_64" "$STAGE/out/cinedrive-playerd-x86_64.debug" "$DIST/"
cp "$STAGE/out/BUILDINFO.txt" "$DIST/cinedrive-playerd-BUILDINFO.txt"
cp "$STAGE/out/audit.txt" "$DIST/cinedrive-playerd-audit.txt"
cp "$STAGE/out/playerd-objects.tar" "$DIST/cinedrive-playerd-objects.tar"
cp "$STAGE/out/ffmpeg-CONFIGURE_LINE.txt" "$DIST/ffmpeg-$FFMPEG_VERSION-CONFIGURE_LINE.txt"
cp "$STAGE/out/LICENSE.FFmpeg-LGPL-2.1.txt" "$DIST/"
cp "$CACHE/$TARBALL" "$DIST/$TARBALL"
# test-only FAKE libasound.so.2 built with the release toolchain (test_release.sh's glibc 2.27 run); not a release file
rm -rf "$HERE/build/release-fakes"
mkdir -p "$HERE/build/release-fakes"
cp -R "$STAGE/out/test-fakes/." "$HERE/build/release-fakes/"
{
    echo "source: $FFMPEG_URL"
    echo "ffmpeg source sha256: $FFMPEG_SHA256 (signature checked against key $FFMPEG_KEY_FPR when pinned)"
    echo "base image: $BASE_IMAGE"
    echo "toolchain image: $IMAGE ($IMAGE_ID)"
} >> "$DIST/cinedrive-playerd-BUILDINFO.txt"
(cd "$DIST" && for f in cinedrive-playerd-x86_64 cinedrive-playerd-x86_64.debug cinedrive-playerd-objects.tar \
     "$TARBALL" "ffmpeg-$FFMPEG_VERSION-CONFIGURE_LINE.txt" LICENSE.FFmpeg-LGPL-2.1.txt cinedrive-playerd-BUILDINFO.txt \
     cinedrive-playerd-audit.txt; do printf '%s  %s\n' "$(sha256 "$f")" "$f"; done) > "$DIST/cinedrive-playerd-SHA256SUMS"
echo "build.sh: release files in $DIST:" >&2
cat "$DIST/cinedrive-playerd-SHA256SUMS" >&2
