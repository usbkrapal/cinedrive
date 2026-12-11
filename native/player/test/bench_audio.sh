#!/bin/sh
# SPDX-License-Identifier: MIT
# CPU and memory of the audio transcoder (docs/PLAYER.md §4.3a), inside the dev image only:
#   CD_PLAYER_BENCH=1 sh native/player/test/run_docker.sh
#   sh bench_audio.sh ATRANS_TOOL DIR --pcm   (0.1.7: the PCM mode, decode + downmix + resample, no encoder)
# Makes 10-minute FIXTURE tracks (pink noise in every channel; then quiet and silent AC-3, E-AC-3 and DTS,
# which cost the AAC encoder more after the AC-3 decoders' dither) with the
# test image's encoders and turns each into AAC with build/atrans_tool on one thread: cpuMs is that
# thread's CPU time (CLOCK_THREAD_CPUTIME_ID) for decode + downmix + resample + encode, scaled to one hour
# of film; rssKb the tool's peak RSS. Desk numbers (linux/amd64 in Docker), not the car's.
set -eu
TOOL=${1:?usage: bench_audio.sh ATRANS_TOOL DIR [--pcm]}
DIR=${2:?usage: bench_audio.sh ATRANS_TOOL DIR [--pcm]}
MODE=""
[ "${3:-}" = "--pcm" ] && MODE="-p"
SECS=${CD_BENCH_SECS:-600}
mkdir -p "$DIR"
FF="ffmpeg -hide_banner -loglevel error -y"
N="anoisesrc=c=pink:r=48000:a=0.25:d=$SECS"
BED="$N:seed=1[a];$N:seed=2[b];$N:seed=3[c];$N:seed=4[d];$N:seed=5[e];$N:seed=6[f];[a][b][c][d][e][f]join=inputs=6:channel_layout=5.1"
bench() { # NAME ENCODER-ARGS...
    F="$DIR/fixture_bench_$1.mka"; shift
    [ -f "$F" ] || $FF -filter_complex "$BED" "$@" "$F"
    printf '%s ' "$(basename "$F")"
    # shellcheck disable=SC2086
    "$TOOL" "$F" $MODE
}
echo "== audio transcoder${MODE:+ (PCM mode)}: ${SECS} s of 5.1 pink noise per codec, one thread ($(nproc) CPUs in the container)"
grep -m1 'model name' /proc/cpuinfo || true
bench ac3_448k -c:a ac3 -b:a 448k
bench eac3_640k -c:a eac3 -b:a 640k
bench dts_1509k -c:a dca -strict -2 -b:a 1509k
bench truehd -c:a truehd -strict -2
bench opus_256k -c:a libopus -b:a 256k -mapping_family 1
# Quiet content: the AC-3 and E-AC-3 decoders dither zero mantissas (INFERRED cause), so silence decodes to a
# low noise floor the AAC encoder has to code: the most CPU of all (docs/PLAYER.md §4.3a). Same 5.1 layout.
Q="anoisesrc=c=pink:r=48000:a=0.0005:d=$SECS"
BED="$Q:seed=1[a];$Q:seed=2[b];$Q:seed=3[c];$Q:seed=4[d];$Q:seed=5[e];$Q:seed=6[f];[a][b][c][d][e][f]join=inputs=6:channel_layout=5.1"
echo "== quiet 5.1 (-66 dBFS pink noise)"
bench quiet_ac3_448k -c:a ac3 -b:a 448k
bench quiet_eac3_640k -c:a eac3 -b:a 640k
bench quiet_dts_1509k -c:a dca -strict -2 -b:a 1509k
BED="anullsrc=r=48000:cl=5.1:d=$SECS"
echo "== digital silence 5.1"
bench silent_ac3_448k -c:a ac3 -b:a 448k
bench silent_eac3_640k -c:a eac3 -b:a 640k
bench silent_dts_1509k -c:a dca -strict -2 -b:a 1509k
