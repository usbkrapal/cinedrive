#!/bin/sh
# SPDX-License-Identifier: MIT
# DESK TEST ONLY, never a car (tests/e2e/real_chain/README.md). The whole playback chain with real components
# on a PRIVATE docker network with no internet (docker network create --internal):
#   tracker  node:8.16.2-slim  tests/e2e/real_chain/fake_tracker.js (FAKE HTTP tracker, compact peers)
#   seeder   cinedrive-realchain-seeder (alpine + aria2) seeding the three FIXTURE torrents
#   ts       ghcr.io/yourok/torrserver:MatriX.152 (official image), HTTP Basic auth (FIXTURE account)
#   player   ubuntu:18.04 + dist/cinedrive-playerd-x86_64 (--hw off), sockets + MGVF on a shared volume,
#            --cpus as the phase says (the slow phase approximates the head unit)
#            The app shares the player's network namespace: one loopback, as on the car (ADR-0029 relay)
#   app      ubuntu:18.04 + Node 8.16.2: REAL Core + REAL UI (headless) + MOCK TMDB + MOCK parser,
#            tests/e2e/real_chain/run_real.js
#
#   sh tests/e2e/real_chain/run_real_chain.sh
# Env: CINEDRIVE_RC_OUT     output folder (report-<phase>.json, logs, frame PNGs); default a new temp folder
#      CINEDRIVE_RC_MEDIA   folder made by gen_media_real.sh (default: made now under the output folder)
#      CINEDRIVE_RC_PHASES  "full slow https" (default); https = TorrServer over TLS through Core's relay (ADR-0029)
#      CINEDRIVE_RC_SLOW_CPUS  player --cpus in the slow phase (default 0.3)
#      CINEDRIVE_RC_SLOW_APP_CPUS  app (Core+UI) --cpus in the slow phase (default: unlimited)
#      CINEDRIVE_RC_KEEP=1  keep the containers/network/volume for a look afterwards
#      Phase "car" (optional, not in the default list): a 75-minute film over a bad mobile link, run_car_film.sh;
#      needs CINEDRIVE_RC_FILM=DIR (tests/e2e/audio_rig/carfilm.py)
# Images needed once (internet only for these pulls/builds): ghcr.io/yourok/torrserver:MatriX.152,
# node:8.16.2-slim, ubuntu:18.04, alpine:3.20 (seeder build), cinedrive-player-dev (media).
set -eu
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
HERE="$ROOT/tests/e2e/real_chain"
PLATFORM=linux/amd64
TS_IMAGE=${CINEDRIVE_RC_TS_IMAGE:-ghcr.io/yourok/torrserver:MatriX.152}
SEEDER_IMAGE=cinedrive-realchain-seeder
NODE_IMAGE=node:8.16.2-slim
BASE_IMAGE=ubuntu:18.04
PHASES=${CINEDRIVE_RC_PHASES:-full slow https}
case " $PHASES " in *" car "*)
    CRC=0; sh "$HERE/run_car_film.sh" || CRC=1
    PHASES=$(echo " $PHASES " | sed 's/ car / /;s/^ *//;s/ *$//')
    [ -n "$PHASES" ] || exit "$CRC" ;;
esac
SLOW_CPUS=${CINEDRIVE_RC_SLOW_CPUS:-0.3}
SLOW_APP_CPUS=${CINEDRIVE_RC_SLOW_APP_CPUS:-}
BIN="$ROOT/dist/cinedrive-playerd-x86_64"
[ -x "$BIN" ] || { echo "no $BIN: build it with sh native/player/release/build.sh" >&2; exit 2; }
T=$(mktemp -d)
OUT=${CINEDRIVE_RC_OUT:-$T/out}
mkdir -p "$OUT" "$T/work/cert" "$T/work/node/bin" "$T/tor" "$T/tsconf"
TAG=cdrc$$
NET=$TAG-net
VOL=$TAG-run
log() { echo "# $(date +%H:%M:%S) $*" >&2; }
cleanup() {
    if [ "${CINEDRIVE_RC_KEEP:-0}" != 1 ]; then
        for c in app player ts seeder tracker; do docker rm -f "$TAG-$c" >/dev/null 2>&1 || true; done
        docker network rm "$NET" >/dev/null 2>&1 || true
        docker volume rm "$VOL" >/dev/null 2>&1 || true
    else log "kept: containers $TAG-*, network $NET, volume $VOL"; fi
    rm -rf "$T/work"
}
trap cleanup EXIT

# ---- images ----
docker image inspect "$TS_IMAGE" >/dev/null 2>&1 || docker pull --platform "$PLATFORM" "$TS_IMAGE"
docker image inspect "$SEEDER_IMAGE" >/dev/null 2>&1 || printf 'FROM alpine:3.20\nRUN apk add --no-cache aria2\n' | docker build --platform "$PLATFORM" -t "$SEEDER_IMAGE" -
TS_VERSION=$(docker run --rm --platform "$PLATFORM" --entrypoint torrserver "$TS_IMAGE" --version 2>&1 | head -1 || true)
log "TorrServer image: $TS_IMAGE ($TS_VERSION)"

# ---- media and torrents ----
MEDIA=${CINEDRIVE_RC_MEDIA:-}
if [ -z "$MEDIA" ]; then MEDIA="$OUT/media"; sh "$HERE/gen_media_real.sh" "$MEDIA" >&2; fi
ANNOUNCE="http://tracker:6969/announce"
A_SRC=$(ls -d "$MEDIA"/data/A/*); B_SRC=$(ls "$MEDIA"/data/B/*.mkv); C_SRC=$(ls -d "$MEDIA"/data/C/*)
node "$HERE/make_torrent.js" --src "$A_SRC" --announce "$ANNOUNCE" --out "$T/tor/A.torrent" > "$T/tor/A.json"
node "$HERE/make_torrent.js" --src "$B_SRC" --announce "$ANNOUNCE" --out "$T/tor/B.torrent" > "$T/tor/B.json"
node "$HERE/make_torrent.js" --src "$C_SRC" --announce "$ANNOUNCE" --out "$T/tor/C.torrent" > "$T/tor/C.json"
node -e '
const fs = require("fs"), d = process.argv[1];
const meta = { A: ["The General (1926) [720p] [WEB] [FIXTURE] MP4", 50], B: ["The.General.1926.720p.HDTV.x264.AAC-FIXTURE", 20], C: ["The.General.1926.720p.2in1.FIXTURE", 10] };
const releases = ["A", "B", "C"].map(id => Object.assign({ id: id, title: meta[id][0], seeders: meta[id][1] }, JSON.parse(fs.readFileSync(d + "/" + id + ".json", "utf8"))));
fs.writeFileSync(d + "/manifest.json", JSON.stringify({ announce: process.argv[2], releases: releases }, null, 2));
releases.forEach(r => console.error("# torrent " + r.id + " " + r.infohash + " " + r.size + " B, " + r.files.length + " file(s): " + r.name));
' "$T/tor" "$ANNOUNCE"
cp "$T/tor/manifest.json" "$OUT/manifest.json"

# throw-away certificate for the TMDB MOCK at 127.0.0.1 inside the app container
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/work/cert/fake_e2e_key.pem" -out "$T/work/cert/fake_e2e_cert.pem" \
    -days 2 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 >/dev/null 2>&1
NID=$(docker create --platform "$PLATFORM" "$NODE_IMAGE" true)
docker cp "$NID:/usr/local/bin/node" "$T/work/node/bin/node"; docker rm -f "$NID" >/dev/null
(cd "$ROOT" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - apps packages services dev tests test/lib test/run.js fixtures \
    dist/cinedrive-playerd-x86_64 package.json) | (cd "$T/work" && tar -xf -)
cp "$T/tor/manifest.json" "$T/work/manifest.json"

# ---- private network (no internet) and the shared run volume ----
docker network create --internal "$NET" >/dev/null
docker volume create "$VOL" >/dev/null

cpin() { (cd "$1" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - "$2") | docker cp - "$3"; }

# tracker
docker create --name "$TAG-tracker" --platform "$PLATFORM" --network "$NET" --network-alias tracker -w /t "$NODE_IMAGE" \
    node fake_tracker.js --port 6969 >/dev/null
docker cp "$HERE/fake_tracker.js" "$TAG-tracker:/t/fake_tracker.js"
docker start "$TAG-tracker" >/dev/null

# seeder: the data, the .torrent files; aria2 checks the data (-V) and seeds forever
docker create --name "$TAG-seeder" --platform "$PLATFORM" --network "$NET" --network-alias seeder "$SEEDER_IMAGE" \
    sh -c 'cd /seed && exec aria2c -V --seed-ratio=0.0 --enable-dht=false --enable-dht6=false --bt-enable-lpd=false \
      --enable-peer-exchange=false --listen-port=6881 --max-concurrent-downloads=10 --bt-max-peers=0 \
      --bt-tracker-interval=15 --summary-interval=30 --console-log-level=notice -d /seed/data A.torrent B.torrent C.torrent' >/dev/null
mkdir -p "$T/seed/data"
cp "$T"/tor/*.torrent "$T/seed/"
cp -R "$A_SRC" "$B_SRC" "$C_SRC" "$T/seed/data/"
cpin "$T" seed "$TAG-seeder:/"
docker start "$TAG-seeder" >/dev/null

# TorrServer: default settings, HTTP Basic auth with the FIXTURE account (typed in the wizard). Phase https
# is like the owner's server: https://<ip>:8091 without a login, here with a throw-away certificate that Core
# trusts (valid for "ts" and the first addresses of the private network: the container's IP is not known yet).
SUBNET=$(docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}' "$NET")
SAN=DNS:ts; i=2
while [ $i -le 40 ]; do SAN="$SAN,IP:${SUBNET%.*}.$i"; i=$((i + 1)); done
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/tsconf/ts_key.pem" -out "$T/tsconf/ts_cert.pem" \
    -days 2 -subj /CN=ts -addext "subjectAltName=$SAN" >/dev/null 2>&1
cp "$T/tsconf/ts_cert.pem" "$T/work/cert/fake_ts_cert.pem"
start_ts() {
    docker rm -f "$TAG-ts" >/dev/null 2>&1 || true
    TLS='-e TS_HTTPAUTH=1'
    [ "$1" = https ] && TLS="-e TS_SSL_ENABLE=1 -e TS_SSL_PORT=8091 -e TS_SSL_CERT_PATH=/opt/ts/config/ts_cert.pem -e TS_SSL_KEY_PATH=/opt/ts/config/ts_key.pem"
    # shellcheck disable=SC2086
    docker create --name "$TAG-ts" --platform "$PLATFORM" --network "$NET" --network-alias ts $TLS "$TS_IMAGE" >/dev/null
    printf '{"fixture":"FIXTUREfakepass"}' > "$T/tsconf/accs.db"
    mkdir -p "$T/tsc/opt/ts/config"; cp "$T/tsconf/accs.db" "$T/tsconf/ts_cert.pem" "$T/tsconf/ts_key.pem" "$T/tsc/opt/ts/config/"
    cpin "$T/tsc" opt "$TAG-ts:/"
    docker start "$TAG-ts" >/dev/null
    TS_IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$TAG-ts")
    TS_URL="http://$TS_IP:8090"
    [ "$1" = https ] && TS_URL="https://$TS_IP:8091"
    return 0
}

RC=${CRC:-0}
for PHASE in $PHASES; do
    CPUS=''; APPCPUS=''
    [ "$PHASE" = slow ] && CPUS="--cpus $SLOW_CPUS"
    [ "$PHASE" = slow ] && [ -n "$SLOW_APP_CPUS" ] && APPCPUS="--cpus $SLOW_APP_CPUS"
    start_ts "$PHASE"
    log "phase $PHASE: TorrServer at $TS_URL, player ${CPUS:-unlimited cpus}, app ${APPCPUS:-unlimited cpus}"
    docker rm -f "$TAG-player" "$TAG-app" >/dev/null 2>&1 || true
    docker run --rm --platform "$PLATFORM" -v "$VOL:/run/cd" "$BASE_IMAGE" sh -c 'rm -rf /run/cd/* && mkdir -p /run/cd/shm /run/cd/media' >/dev/null
    # shellcheck disable=SC2086
    docker create --name "$TAG-player" --platform "$PLATFORM" --network "$NET" --network-alias app $CPUS -v "$VOL:/run/cd" "$BASE_IMAGE" sh -c '
        [ -e /lib/ld-linux-x86-64.so.2 ] || ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2
        /p/cinedrive-playerd-x86_64 --version
        exec /p/cinedrive-playerd-x86_64 --socket /run/cd/player.sock --ctl-socket /run/cd/player-ctl.sock \
            --mgvf /run/cd/shm/mgu-video-cinedrive --media-dir /run/cd/media --hw off --dns-lease ""' >/dev/null
    mkdir -p "$T/p"; cp "$BIN" "$T/p/"
    cpin "$T" p "$TAG-player:/"
    docker start "$TAG-player" >/dev/null
    # shellcheck disable=SC2086
    docker create --name "$TAG-app" --platform "$PLATFORM" --network "container:$TAG-player" $APPCPUS -v "$VOL:/run/cd" -w /work "$BASE_IMAGE" sh -c "
        mkdir -p /out; /work/node/bin/node --version
        /work/node/bin/node tests/e2e/real_chain/run_real.js --phase $PHASE --manifest /work/manifest.json --ts-url $TS_URL --extra-ca /work/cert/fake_ts_cert.pem \
            --run-dir /run/cd --cert-dir /work/cert --out /out --node-bin /work/node/bin/node --label 'player ${CPUS:-unlimited}' > /out/run.log 2>&1
        rc=\$?; cat /out/run.log; exit \$rc" >/dev/null
    cpin "$T" work "$TAG-app:/"
    set +e
    docker start -a "$TAG-app"
    PRC=$(docker inspect -f '{{.State.ExitCode}}' "$TAG-app")
    set -e
    mkdir -p "$OUT/$PHASE"
    docker cp "$TAG-app:/out/." "$OUT/$PHASE/" 2>/dev/null || true
    docker logs "$TAG-player" > "$OUT/$PHASE/player.log" 2>&1 || true
    docker logs "$TAG-ts" > "$OUT/$PHASE/torrserver.log" 2>&1 || true
    docker logs "$TAG-seeder" > "$OUT/$PHASE/seeder.log" 2>&1 || true
    docker logs "$TAG-tracker" > "$OUT/$PHASE/tracker.log" 2>&1 || true
    { docker inspect -f 'player NanoCpus={{.HostConfig.NanoCpus}}' "$TAG-player"; docker inspect -f 'app NanoCpus={{.HostConfig.NanoCpus}}' "$TAG-app"; } > "$OUT/$PHASE/cpu_limits.txt" 2>/dev/null || true
    log "phase $PHASE exit $PRC; results in $OUT/$PHASE"
    [ "$PRC" = 0 ] || RC=1
    docker rm -f "$TAG-player" "$TAG-app" >/dev/null 2>&1 || true
done
echo "report and logs: $OUT" >&2
exit "$RC"
