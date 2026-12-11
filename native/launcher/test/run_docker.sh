#!/bin/sh
# SPDX-License-Identifier: MIT
# Root-in-a-container test of the cinedrive-d tool: launcher, peer_uid.node, supervisor, real Core.
#
#   sh native/launcher/test/run_docker.sh          uses build/native (runs release/docker_build.sh if missing)
#
# 1. native files (Ubuntu 18.04 builder), 2. a dry-run tool package (release/build.py), 3. a fresh
# node:8.16.2-slim container (linux/amd64) running native/launcher/test/container_test.js as root,
# 4. peer_uid.node load check on node:8.9.4-slim, 5. the launcher's exact argv starts the REAL
# release player (real_player_test.sh, ubuntu:18.04) when one is given:
#      CINEDRIVE_PLAYER_BIN=<release cinedrive-playerd>   (default: build/player/cinedrive-playerd if present)
#      CINEDRIVE_REQUIRE_REAL_PLAYER=1                     fail instead of skipping without one (release)
# Nothing here talks to a head unit.
set -eu
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
PLATFORM=linux/amd64
IMAGE=${CINEDRIVE_NODE8_IMAGE:-node:8.16.2-slim}
NATIVE=$ROOT/build/native
[ -f "$NATIVE/native-provenance.json" ] || sh "$ROOT/release/docker_build.sh" "$NATIVE"

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/cinedrive-launcher-test.XXXXXX")
CID=""
cleanup() { if [ -n "$CID" ]; then docker rm -f "$CID" >/dev/null 2>&1 || true; fi; rm -rf "$STAGE"; }
trap cleanup EXIT INT TERM
python3 "$ROOT/release/build.py" --out "$STAGE/out" --native "$NATIVE" --dry-run >/dev/null
mkdir -p "$STAGE/work/ipc"
cp "$STAGE"/out/cinedrive-d@*.tgz "$STAGE/work/"
cp "$ROOT/native/launcher/test/container_test.js" "$STAGE/work/"
cp "$ROOT"/packages/ipc/ipc_client.js "$ROOT"/packages/ipc/ipc_framing.js "$STAGE/work/ipc/"

CID=$(docker create --platform "$PLATFORM" -w /work "$IMAGE" node /work/container_test.js)
docker cp "$STAGE/work/." "$CID:/work"
set +e
docker start -a "$CID"
STATUS=$?
set -e
docker rm -f "$CID" >/dev/null 2>&1 || true
CID=""

# peer_uid.node on the 2019 units' Node 8.9.4 (N-API experimental there).
CID=$(docker create --platform "$PLATFORM" -w /work node:8.9.4-slim node -e '
const net=require("net"),a=require("/work/peer_uid.node");
const s=net.createServer(c=>{const u=a.peerUid(c._handle.fd);console.log("peer_uid.node on "+process.version+": uid "+u);process.exit(u===0?0:1);});
s.listen("/tmp/p.sock",()=>net.connect("/tmp/p.sock"));')
docker cp "$NATIVE/services/cinedrive-core/peer_uid.node" "$CID:/work/peer_uid.node"
set +e
docker start -a "$CID"
STATUS894=$?
set -e
docker rm -f "$CID" >/dev/null 2>&1 || true
CID=""

# Case 7 of the group rule: the real player accepts the launcher's argv (incl. --smartx-gid).
PLAYER_BIN=${CINEDRIVE_PLAYER_BIN:-}
if [ -z "$PLAYER_BIN" ] && [ -f "$ROOT/build/player/cinedrive-playerd" ]; then PLAYER_BIN=$ROOT/build/player/cinedrive-playerd; fi
STATUSREAL=0
if [ -n "$PLAYER_BIN" ]; then
    mkdir -p "$STAGE/real"
    cp "$NATIVE/bin/cinedrive-launch" "$PLAYER_BIN" "$ROOT/native/launcher/test/real_player_test.sh" "$STAGE/real/"
    [ "$(basename "$PLAYER_BIN")" = cinedrive-playerd ] || mv "$STAGE/real/$(basename "$PLAYER_BIN")" "$STAGE/real/cinedrive-playerd"
    CID=$(docker create --platform "$PLATFORM" -w /work "${CINEDRIVE_GLIBC227_IMAGE:-ubuntu:18.04}" sh /work/real_player_test.sh)
    docker cp "$STAGE/real/." "$CID:/work"
    set +e
    docker start -a "$CID"
    STATUSREAL=$?
    set -e
elif [ "${CINEDRIVE_REQUIRE_REAL_PLAYER:-0}" = 1 ]; then
    echo "run_docker.sh: no release player for the real-player argv case (set CINEDRIVE_PLAYER_BIN)" >&2
    STATUSREAL=1
else
    echo "skip real player argv case: no release player (set CINEDRIVE_PLAYER_BIN or build build/player)"
fi
[ "$STATUS" -eq 0 ] && [ "$STATUS894" -eq 0 ] && [ "$STATUSREAL" -eq 0 ]
