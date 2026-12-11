#!/bin/sh
# SPDX-License-Identifier: MIT
# Runs inside the cinedrive-player-dev image (see run_docker.sh). Not meant for the host.
set -eu
cd /src
mkdir -p out
echo "== toolchain"; cat /etc/cinedrive-player-dev.versions
SAN=OFF
[ "${CD_PLAYER_SANITIZE:-0}" = 1 ] && SAN=ON
echo "== build (sanitize=$SAN)"
cmake -S . -B build -DCD_SANITIZE=$SAN >out/cmake.log
cmake --build build -j"$(nproc)" >out/build.log 2>&1 || { cat out/build.log; exit 1; }
if grep -E "warning|error" out/build.log; then echo "build: compiler warnings are errors here"; exit 1; fi
if [ "${CD_PLAYER_BENCH:-0}" = 1 ] || [ "${CD_PLAYER_BENCH:-0}" = pcm ]; then
    # CD_PLAYER_BENCH=pcm: the 0.1.7 PCM mode (decode + downmix + resample, no encoder)
    M=""; [ "$CD_PLAYER_BENCH" = pcm ] && M="--pcm"
    echo "== audio transcoder measurement (no tests) $M"
    # shellcheck disable=SC2086
    sh test/bench_audio.sh build/atrans_tool /tmp/cd-bench $M 2>&1 | tee out/bench_audio.log
    exit 0
fi
echo "== unit tests"
(cd build && ctest --output-on-failure)
echo "== test media (synthetic)"
sh test/gen_media.sh /tmp/cd-media >out/gen_media.log 2>&1 || { cat out/gen_media.log; exit 1; }
ls -l /tmp/cd-media
echo "== integration tests"
EXTRA=""
[ "$SAN" = ON ] && EXTRA="--sanitized"
# shellcheck disable=SC2086
set +e
python3 -I test/integration.py --bin build/cinedrive-playerd --media /tmp/cd-media \
    --dns-shim build/libfake_slow_dns.so --fake-msdk build/libfake_msdk.so \
    --fake-asound build/fake_asound/libasound.so.2 --fake-asound-nosym build/fake_asound_nosym/libasound.so.2 \
    $EXTRA "$@" >out/integration.log 2>&1
rc=$?
cat out/integration.log
exit $rc
