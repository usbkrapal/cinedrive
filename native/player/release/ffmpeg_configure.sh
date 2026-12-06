#!/bin/sh
# SPDX-License-Identifier: MIT
# The one FFmpeg configure line of the cinedrive-playerd release build (ADR-0003, ADR-0004, ADR-0006,
# docs/PLAYER.md §11). Run from inside the unpacked FFmpeg source tree:
#   sh ffmpeg_configure.sh PREFIX
# It prints the exact command before running it; build.sh stores that line in the release.
#
# LGPL-2.1-or-later only: never --enable-gpl, --enable-nonfree or --enable-version3 (test_release.sh
# checks config.h). No encoders, no network protocols (our own HTTP client feeds a custom AVIO), no
# devices, filters, programs or external libraries (--disable-autodetect).
#
# Components (allow-list after --disable-everything):
#   demuxers  matroska (also WebM), mov (MP4/M4V/MOV), mpegts (TS/M2TS)
#   parsers   h264, hevc, aac, ac3        (stream info and codec detection; parsers decode nothing)
#   decoders  h264                        (software fallback, ADR-0003)
#             hevc                        (compiled in, OFF at run time: used only with --sw-hevc for
#                                          the owner's U-V3 measurement on the car, ADR-0003 "HEVC is
#                                          enabled only if ... SW HEVC measures acceptable")
#   bsfs      h264_mp4toannexb, hevc_mp4toannexb (MSDK wants Annex-B), aac_adtstoasc
# Not compiled (ADR-0004 legal gate, CD_AUDIO_TRANSCODE off): aac/ac3/eac3/dca decoders and every
# encoder. AAC is remuxed to ADTS, never decoded.
set -eu
PREFIX=${1:?usage: ffmpeg_configure.sh PREFIX}
set -- ./configure \
    --prefix="$PREFIX" \
    --enable-static --disable-shared --enable-pic \
    --disable-everything --disable-autodetect \
    --disable-programs --disable-doc --disable-network --disable-debug \
    --disable-avdevice --disable-avfilter --disable-swresample --disable-postproc \
    --enable-avformat --enable-avcodec --enable-avutil --enable-swscale \
    --enable-demuxer=matroska,mov,mpegts \
    --enable-parser=h264,hevc,aac,ac3 \
    --enable-decoder=h264,hevc \
    --enable-bsf=h264_mp4toannexb,hevc_mp4toannexb,aac_adtstoasc \
    --extra-cflags="-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2"
echo "configure line: $*"
"$@"
