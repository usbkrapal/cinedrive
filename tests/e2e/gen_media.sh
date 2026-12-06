#!/bin/sh
# SPDX-License-Identifier: MIT
# E2E only: makes the synthetic clip the MOCK TorrServer streams (FFmpeg lavfi testsrc2 + 440 Hz tone, no
# third-party media), in Docker (image cinedrive-player-dev has ffmpeg; no FFmpeg on the Mac).
#   sh tests/e2e/gen_media.sh OUTDIR     -> OUTDIR/fixture_e2e_h264_aac_720p_60s.mkv
# Needs DOCKER_HOST/DOCKER_CONFIG as in CLAUDE.md. The VM does not mount /private/tmp: docker cp is used.
set -eu
OUT=$1
mkdir -p "$OUT"
NAME=fixture_e2e_h264_aac_720p_60s.mkv
IMAGE=${CINEDRIVE_PLAYER_IMAGE:-cinedrive-player-dev}
CID=$(docker create --platform linux/amd64 "$IMAGE" sh -c "ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=1280x720:rate=30:duration=60 -f lavfi -i sine=frequency=440:sample_rate=48000:duration=60 \
  -ac 2 -c:v libx264 -preset veryfast -profile:v high -pix_fmt yuv420p -g 30 -c:a aac -b:a 128k /tmp/$NAME")
trap 'docker rm -f "$CID" >/dev/null 2>&1 || true' EXIT
docker start -a "$CID"
docker cp "$CID:/tmp/$NAME" "$OUT/$NAME"
ls -l "$OUT/$NAME"
