#!/bin/sh
# SPDX-License-Identifier: MIT
# E2E with the REAL player: the whole desk stack in ONE linux/amd64 container (ubuntu:18.04 = glibc 2.27,
# as on the unit; laptop/Docker only, says nothing about the car):
#   MOCK servers + REAL Core + REAL UI app (headless) on Node 8.16.2 (binary copied from node:8.16.2-slim)
#   + the REAL release player dist/cinedrive-playerd-x86_64 (--hw off: no GPU in Docker, SW decode)
#   + film sound (0.1.7): the player's one PCM stream goes into the test-only FAKE libasound.so.2
#     (native/player/test/fake_asound.c, built with the release toolchain by release/build.sh into
#     native/player/build/release-fakes/; --pcm-test --pcm-lib). It plays a real-time device and records what it
#     consumed; nothing is audible and nothing here says anything about a car's sound.
# One container because the UI and Core talk to the player over Unix sockets, which do not cross the
# colima VM boundary. The TMDB mock certificate is made on the host (openssl) and copied in.
#
#   sh tests/e2e/run_docker.sh [MEDIA_FILE]      (default: makes one with tests/e2e/gen_media.sh)
# Env: CINEDRIVE_E2E_IMAGE (ubuntu:18.04), CINEDRIVE_NODE8_IMAGE (node:8.16.2-slim),
#      CINEDRIVE_E2E_OUT (folder for report.json and the logs; default a new temp folder).
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
IMAGE=${CINEDRIVE_E2E_IMAGE:-ubuntu:18.04}
NODE_IMAGE=${CINEDRIVE_NODE8_IMAGE:-node:8.16.2-slim}
PLATFORM=linux/amd64
BIN="$ROOT/dist/cinedrive-playerd-x86_64"
[ -x "$BIN" ] || { echo "no $BIN: build it with sh native/player/release/build.sh" >&2; exit 2; }
FAKE_ASOUND="$ROOT/native/player/build/release-fakes/fake_asound/libasound.so.2"
[ -f "$FAKE_ASOUND" ] || { echo "no $FAKE_ASOUND: sh native/player/release/build.sh makes it" >&2; exit 2; }
T=$(mktemp -d)
OUT=${CINEDRIVE_E2E_OUT:-$T/out}
mkdir -p "$OUT" "$T/work/cert" "$T/work/node/bin"
CID=''; NID=''
cleanup() { [ -n "$CID" ] && docker rm -f "$CID" >/dev/null 2>&1; [ -n "$NID" ] && docker rm -f "$NID" >/dev/null 2>&1; rm -rf "$T/work"; }
trap cleanup EXIT

MEDIA=${1:-}
if [ -z "$MEDIA" ]; then sh "$ROOT/tests/e2e/gen_media.sh" "$T/media" >&2; MEDIA="$T/media/fixture_e2e_h264_aac_720p_60s.mkv"; fi
cp "$MEDIA" "$T/work/media.mkv"
mkdir -p "$T/work/fake_asound" && cp "$FAKE_ASOUND" "$T/work/fake_asound/libasound.so.2"

# throw-away certificate for the TMDB mock at 127.0.0.1 (made here: the runtime image has no openssl)
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/work/cert/fake_e2e_key.pem" -out "$T/work/cert/fake_e2e_cert.pem" \
    -days 2 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 >/dev/null 2>&1

NID=$(docker create --platform "$PLATFORM" "$NODE_IMAGE" true)
docker cp "$NID:/usr/local/bin/node" "$T/work/node/bin/node"

(cd "$ROOT" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - apps packages services dev tests test/lib test/run.js fixtures \
    dist/cinedrive-playerd-x86_64 package.json) | (cd "$T/work" && tar -xf -)

# The release binary's interpreter is /lib/ld-linux-x86-64.so.2 (the unit's path, docs/PLAYER.md); Ubuntu has
# it in /lib64: the same symlink as native/player/release/test_release.sh.
CID=$(docker create --platform "$PLATFORM" -w /work "$IMAGE" sh -c '
    [ -e /lib/ld-linux-x86-64.so.2 ] || ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2
    /work/node/bin/node --version && /work/dist/cinedrive-playerd-x86_64 --version &&
    /work/node/bin/node tests/e2e/run.js --media /work/media.mkv --player-bin /work/dist/cinedrive-playerd-x86_64 \
        --fake-asound /work/fake_asound/libasound.so.2 --node-bin /work/node/bin/node --cert-dir /work/cert --frames-dir /out --report /out/report.json --keep >/out/e2e.log 2>&1;
    rc=$?; cat /out/e2e.log; for d in /tmp/cd-e2e-*; do cp "$d"/*.log "$d"/asound.jsonl /out/ 2>/dev/null; done; exit $rc')
(cd "$T" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - work) | docker cp - "$CID:/"
docker cp "$OUT" "$CID:/out" 2>/dev/null || true
set +e
docker start -a "$CID"
docker cp "$CID:/out/." "$OUT/" 2>/dev/null
RC=$(docker inspect -f '{{.State.ExitCode}}' "$CID")
set -e
grep -E '^(ok|FAIL|e2e:)' "$OUT/e2e.log" | tail -1 >&2 || true
echo "report and logs: $OUT" >&2
exit "$RC"
