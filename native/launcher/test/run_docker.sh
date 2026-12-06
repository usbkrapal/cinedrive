#!/bin/sh
# SPDX-License-Identifier: MIT
# Root-in-a-container test of the cinedrive-d tool: launcher, peer_uid.node, supervisor, real Core.
#
#   sh native/launcher/test/run_docker.sh          uses build/native (runs release/docker_build.sh if missing)
#
# 1. native files (Ubuntu 18.04 builder), 2. a dry-run tool package (release/build.py), 3. a fresh
# node:8.16.2-slim container (linux/amd64) running native/launcher/test/container_test.js as root,
# 4. peer_uid.node load check on node:8.9.4-slim. Nothing here talks to a head unit.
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
[ "$STATUS" -eq 0 ] && [ "$STATUS894" -eq 0 ]
