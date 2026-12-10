#!/bin/sh
# SPDX-License-Identifier: MIT
# DESK TEST ONLY, never a car (README.md, phase car). A long film over a bad mobile link:
#   tracker, seeder (aria2), ts (REAL TorrServer MatriX.152, https), player (release binary), app (car_film.js:
#   REAL Core + REAL UI + REAL audio code on the strict FAKE car of tests/e2e/audio_rig), and three side
#   containers (link_agent.sh) that shape seeder, ts and the car's own network with tc netem.
#   CINEDRIVE_RC_FILM=DIR sh tests/e2e/real_chain/run_car_film.sh          (or CINEDRIVE_RC_PHASES=car run_real_chain.sh)
# Env: CINEDRIVE_RC_FILM    folder made by tests/e2e/audio_rig/carfilm.py (film.json, film.mp4, film.mkv, film1080.mp4)
#      CINEDRIVE_RC_OUT     output folder; CINEDRIVE_RC_CASES: regex over the case names (car_film.js CASES)
#      CINEDRIVE_RC_ROOT    code and dist/ player to test (default: this checkout), e.g. a frozen snapshot
#      CINEDRIVE_RC_KEEP=1  keep the containers
#      CINEDRIVE_RC_SLOW_FSYNC=1  build slow_fsync.c (LD_PRELOAD for Core only; cases stutter-* set its delay;
#                           ADR-0034) in image $CINEDRIVE_RC_SHIM_IMAGE (default cinedrive-native-dev: Ubuntu 18.04 + gcc)
#      CINEDRIVE_RC_CAR_RMEM="MIN DEF MAX"  net.ipv4.tcp_rmem of the car's network namespace (player, app; Linux default
#                           4096 131072 6291456): a smaller maximum caps how much TorrServer can send while Core's loop is blocked
#      CINEDRIVE_RC_STUTTER_MBIT  link of the stutter-* cases (default 2)
#      CINEDRIVE_RC_CORE_RELAY=0  Core relays inside its own process as 0.1.5 did (CINEDRIVE_RELAY_PROCESS=0)
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${CINEDRIVE_RC_ROOT:-$(cd "$HERE/../../.." && pwd)}
FILM=${CINEDRIVE_RC_FILM:?CINEDRIVE_RC_FILM=DIR (made by tests/e2e/audio_rig/carfilm.py)}
PLATFORM=linux/amd64
TS_IMAGE=${CINEDRIVE_RC_TS_IMAGE:-ghcr.io/yourok/torrserver:MatriX.152}
BIN="$ROOT/dist/cinedrive-playerd-x86_64"
[ -x "$BIN" ] || { echo "no $BIN: build it with sh native/player/release/build.sh" >&2; exit 2; }
T=$(mktemp -d)
OUT=${CINEDRIVE_RC_OUT:-$T/out}/car
TAG=cdcar$$; NET=$TAG-net; VOL=$TAG-run
mkdir -p "$OUT" "$T/work/cert" "$T/work/node/bin" "$T/seed/data" "$T/ts/opt/ts/config"
log() { echo "# $(date +%H:%M:%S) $*" >&2; }
cleanup() {
    if [ "${CINEDRIVE_RC_KEEP:-0}" != 1 ]; then
        for c in l-car l-ts l-seeder app player ts seeder tracker; do docker rm -f "$TAG-$c" >/dev/null 2>&1 || true; done
        docker network rm "$NET" >/dev/null 2>&1 || true; docker volume rm "$VOL" >/dev/null 2>&1 || true
    fi
    rm -rf "$T/work" "$T/seed" "$T/ts"
}
trap cleanup EXIT
cpin() { (cd "$1" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - "$2") | docker cp - "$3"; }
docker image inspect "$TS_IMAGE" >/dev/null 2>&1 || docker pull --platform "$PLATFORM" "$TS_IMAGE"
docker image inspect cinedrive-realchain-seeder >/dev/null 2>&1 || printf 'FROM alpine:3.20\nRUN apk add --no-cache aria2\n' | docker build --platform "$PLATFORM" -t cinedrive-realchain-seeder -
docker image inspect cinedrive-realchain-net >/dev/null 2>&1 || printf 'FROM alpine:3.20\nRUN apk add --no-cache iproute2\n' | docker build --platform "$PLATFORM" -t cinedrive-realchain-net -

# ---- one torrent per film file (1 MiB pieces, usual for a release of this size) ----
for f in film.mp4 film.mkv film1080.mp4; do
    [ -f "$FILM/$f" ] || continue
    n=The.General.1926.$f
    ln -s "$FILM/$f" "$T/seed/data/$n"
    node "$HERE/make_torrent.js" --src "$T/seed/data/$n" --announce http://tracker:6969/announce --out "$T/seed/$f.torrent" --piece-kib 1024 > "$T/$f.json"
done
node -e '
const fs = require("fs"), d = process.argv[1], t = { "film.mp4": ["The General (1926) [720p] [WEB] [FIXTURE] MP4", 50], "film.mkv": ["The.General.1926.720p.WEB.x264.AAC-FIXTURE", 20], "film1080.mp4": ["The General (1926) [1080p] [WEB] [FIXTURE] MP4", 30] };
const r = Object.keys(t).filter(k => fs.existsSync(d + "/" + k + ".json")).map(k => Object.assign({ id: k, title: t[k][0], seeders: t[k][1] }, JSON.parse(fs.readFileSync(d + "/" + k + ".json", "utf8"))));
fs.writeFileSync(d + "/work/manifest.json", JSON.stringify({ announce: "http://tracker:6969/announce", releases: r }, null, 1));' "$T"
cp "$T/work/manifest.json" "$OUT/manifest.json"
cp "$FILM/film.json" "$T/work/film.json"

openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/work/cert/fake_e2e_key.pem" -out "$T/work/cert/fake_e2e_cert.pem" \
    -days 2 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 >/dev/null 2>&1
NID=$(docker create --platform "$PLATFORM" node:8.16.2-slim true)
docker cp "$NID:/usr/local/bin/node" "$T/work/node/bin/node"; docker rm -f "$NID" >/dev/null
(cd "$ROOT" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - apps packages services dev tests test/lib test/run.js fixtures package.json) | (cd "$T/work" && tar -xf -)
cp "$HERE"/*.js "$HERE"/*.sh "$T/work/tests/e2e/real_chain/"       # the rig from here, the product from ROOT
if [ "${CINEDRIVE_RC_SLOW_FSYNC:-0}" = 1 ]; then
    SID=$(docker create --platform "$PLATFORM" -w /b "${CINEDRIVE_RC_SHIM_IMAGE:-cinedrive-native-dev}" gcc -O2 -Wall -shared -fPIC -o /b/slow_fsync.so /b/slow_fsync.c -ldl)
    docker cp "$HERE/slow_fsync.c" "$SID:/b/slow_fsync.c"
    docker start -a "$SID" >&2 && docker cp "$SID:/b/slow_fsync.so" "$T/work/slow_fsync.so"; docker rm -f "$SID" >/dev/null
    [ -f "$T/work/slow_fsync.so" ] || { echo "slow_fsync.so not built" >&2; exit 2; }
fi

docker network create --internal "$NET" >/dev/null
docker volume create "$VOL" >/dev/null
docker run --rm --platform "$PLATFORM" -v "$VOL:/run/cd" ubuntu:18.04 mkdir -p /run/cd/shm /run/cd/media /run/cd/link
docker create --name "$TAG-tracker" --platform "$PLATFORM" --network "$NET" --network-alias tracker -w /t node:8.16.2-slim node fake_tracker.js --port 6969 >/dev/null
docker cp "$HERE/fake_tracker.js" "$TAG-tracker:/t/fake_tracker.js"
docker start "$TAG-tracker" >/dev/null
log "copying the films to the seeder"
docker create --name "$TAG-seeder" --platform "$PLATFORM" --network "$NET" --network-alias seeder cinedrive-realchain-seeder \
    sh -c 'cd /seed && exec aria2c -V --seed-ratio=0.0 --enable-dht=false --enable-dht6=false --bt-enable-lpd=false --enable-peer-exchange=false \
      --listen-port=6881 --max-concurrent-downloads=10 --bt-max-peers=0 --bt-tracker-interval=15 --summary-interval=60 --console-log-level=notice -d /seed/data *.torrent' >/dev/null
(cd "$T" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -chf - seed) | docker cp - "$TAG-seeder:/"
docker start "$TAG-seeder" >/dev/null

# TorrServer over https without a login, like the owner's. trackers.txt: after a restart TorrServer knows only the
# hash; on the internet DHT and its public trackers find the peers again, here our FAKE tracker stands in for them.
SUBNET=$(docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}' "$NET"); SAN=DNS:ts; i=2
while [ $i -le 40 ]; do SAN="$SAN,IP:${SUBNET%.*}.$i"; i=$((i + 1)); done
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/ts/opt/ts/config/ts_key.pem" -out "$T/ts/opt/ts/config/ts_cert.pem" -days 2 -subj /CN=ts -addext "subjectAltName=$SAN" >/dev/null 2>&1
cp "$T/ts/opt/ts/config/ts_cert.pem" "$T/work/cert/fake_ts_cert.pem"
echo http://tracker:6969/announce > "$T/ts/opt/ts/config/trackers.txt"
docker create --name "$TAG-ts" --platform "$PLATFORM" --network "$NET" --network-alias ts -e TS_SSL_ENABLE=1 -e TS_SSL_PORT=8091 -e TS_SSL_CERT_PATH=/opt/ts/config/ts_cert.pem \
    -e TS_SSL_KEY_PATH=/opt/ts/config/ts_key.pem --entrypoint sh "$TS_IMAGE" -c 'while :; do /docker-entrypoint.sh; echo "RIG: torrserver ended, again in 8 s"; sleep 8; done' >/dev/null
cpin "$T/ts" opt "$TAG-ts:/"
docker start "$TAG-ts" >/dev/null
TS_IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$TAG-ts")

set --; [ -n "${CINEDRIVE_RC_CAR_RMEM:-}" ] && set -- --sysctl "net.ipv4.tcp_rmem=$CINEDRIVE_RC_CAR_RMEM"
docker create --name "$TAG-player" --platform "$PLATFORM" --network "$NET" "$@" -v "$VOL:/run/cd" ubuntu:18.04 sh -c '
    [ -e /lib/ld-linux-x86-64.so.2 ] || ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2
    exec /p/cinedrive-playerd-x86_64 --socket /run/cd/player.sock --ctl-socket /run/cd/player-ctl.sock --mgvf /run/cd/shm/mgu-video-cinedrive --media-dir /run/cd/media --hw off --dns-lease ""' >/dev/null
mkdir -p "$T/p"; cp "$BIN" "$T/p/"; cpin "$T" p "$TAG-player:/"
docker start "$TAG-player" >/dev/null
for n in car:player ts:ts seeder:seeder; do
    PIDNS=''; [ "$n" = ts:ts ] && PIDNS="--pid container:$TAG-ts"
    # shellcheck disable=SC2086
    docker create --name "$TAG-l-${n%:*}" --platform "$PLATFORM" --network "container:$TAG-${n#*:}" $PIDNS --cap-add NET_ADMIN -v "$VOL:/run/cd" cinedrive-realchain-net sh /link_agent.sh "${n%:*}" >/dev/null
    docker cp "$HERE/link_agent.sh" "$TAG-l-${n%:*}:/link_agent.sh"
    docker start "$TAG-l-${n%:*}" >/dev/null
done
docker create --name "$TAG-app" --platform "$PLATFORM" --network "container:$TAG-player" -v "$VOL:/run/cd" -w /work -e "CASES=${CINEDRIVE_RC_CASES:-}" -e "TS_URL=https://$TS_IP:8091" \
    -e "CORE_RELAY=${CINEDRIVE_RC_CORE_RELAY:-}" -e "PLAY_S=${CINEDRIVE_RC_PLAY_S:-}" -e "STUTTER_MBIT=${CINEDRIVE_RC_STUTTER_MBIT:-}" ubuntu:18.04 \
    sh -c 'mkdir -p /out; exec /work/node/bin/node --max-old-space-size=1500 tests/e2e/real_chain/car_film.js' >/dev/null
cpin "$T" work "$TAG-app:/"
log "TorrServer https://$TS_IP:8091, player $(shasum -a 256 "$BIN" | cut -c1-12)"
set +e
docker start -a "$TAG-app" 2>&1 | tee "$OUT/run.log"
RC=$(docker inspect -f '{{.State.ExitCode}}' "$TAG-app")
docker cp "$TAG-app:/out/." "$OUT/" 2>/dev/null
for c in player ts seeder tracker; do docker logs -t "$TAG-$c" > "$OUT/$c.log" 2>&1; done
log "phase car exit $RC; results in $OUT"
exit "$RC"
