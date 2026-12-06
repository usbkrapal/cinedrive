#!/bin/sh
# SPDX-License-Identifier: MIT
# Entry point for the release pipeline (.github/workflows/release.yml, release/build.py --player):
#   sh native/player/release/build_docker.sh OUTDIR
# Runs build.sh (pinned FFmpeg, Ubuntu 18.04 / glibc 2.27, audit, unit tests) with OUTDIR as the
# dist dir and adds OUTDIR/cinedrive-playerd (the stripped binary under the name the tool package
# uses). Every file in OUTDIR is a release asset: the LGPL-2.1 obligations (ADR-0006, docs/PLAYER.md
# §11) need the FFmpeg source tarball, its configure line, the licence text and our object files
# published next to the binary.
set -eu
OUT=${1:?usage: build_docker.sh OUTDIR}
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
CD_DIST_DIR="$OUT" sh "$HERE/build.sh"
cp "$OUT/cinedrive-playerd-x86_64" "$OUT/cinedrive-playerd"
chmod 0755 "$OUT/cinedrive-playerd"
echo "build_docker.sh: $OUT/cinedrive-playerd" >&2
