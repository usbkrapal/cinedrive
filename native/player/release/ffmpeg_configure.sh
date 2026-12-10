#!/bin/sh
# SPDX-License-Identifier: MIT
# The one FFmpeg configure line of the cinedrive-playerd release build (ADR-0003, ADR-0004, ADR-0006,
# docs/PLAYER.md §11). Run from inside the unpacked FFmpeg source tree:
#   sh ffmpeg_configure.sh PREFIX
# It prints the exact command before running it; build.sh stores that line in the release.
#
# LGPL-2.1-or-later only: never --enable-gpl, --enable-nonfree or --enable-version3 (test_release.sh
# checks config.h). No network protocols (our own HTTP client feeds a custom AVIO), no devices,
# filters, programs or external libraries (--disable-autodetect). One encoder: FFmpeg's own AAC.
#
# Components (allow-list after --disable-everything; audit_elf.sh checks the exact set):
#   demuxers  matroska (also WebM), mov (MP4/M4V/MOV), mpegts (TS/M2TS)
#   parsers   h264, hevc, aac, ac3 (also E-AC-3), dca, mlp (TrueHD), mpegaudio, opus, vorbis, flac
#             (stream info and frame splitting; parsers decode nothing)
#   decoders  h264                        (software fallback, ADR-0003)
#             hevc                        (compiled in, OFF at run time: used only with --sw-hevc for
#                                          the owner's U-V3 measurement on the car, ADR-0003 "HEVC is
#                                          enabled only if ... SW HEVC measures acceptable")
#             audio turned into AAC (ADR-0004 revision 3, docs/PLAYER.md §4.3a; owner's decision for
#             0.1.6, all LGPL-2.1 parts of FFmpeg, no GPL/nonfree/version3):
#             ac3, eac3, dca (DTS; the player decodes the core only, also of DTS-HD), truehd,
#             mp3float, mp2float, opus, vorbis, flac, aac (only AAC that ADTS cannot carry; other AAC
#             is copied, never decoded), pcm_s16le/be, pcm_s24le/be, pcm_s32le/be, pcm_f32le/be,
#             pcm_f64le, pcm_u8, pcm_bluray
#   encoders  aac                         (FFmpeg's native AAC-LC encoder, the one encoder)
#   bsfs      h264_mp4toannexb, hevc_mp4toannexb (MSDK wants Annex-B), aac_adtstoasc
#   libs      avformat, avcodec, avutil, swscale, swresample (downmix and 48 kHz for the encoder)
set -eu
PREFIX=${1:?usage: ffmpeg_configure.sh PREFIX}
set -- ./configure \
    --prefix="$PREFIX" \
    --enable-static --disable-shared --enable-pic \
    --disable-everything --disable-autodetect \
    --disable-programs --disable-doc --disable-network --disable-debug \
    --disable-avdevice --disable-avfilter --disable-postproc \
    --enable-avformat --enable-avcodec --enable-avutil --enable-swscale --enable-swresample \
    --enable-demuxer=matroska,mov,mpegts \
    --enable-parser=h264,hevc,aac,ac3,dca,mlp,mpegaudio,opus,vorbis,flac \
    --enable-decoder=h264,hevc \
    --enable-decoder=ac3,eac3,dca,truehd,mp3float,mp2float,opus,vorbis,flac,aac \
    --enable-decoder=pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_u8,pcm_bluray \
    --enable-encoder=aac \
    --enable-bsf=h264_mp4toannexb,hevc_mp4toannexb,aac_adtstoasc \
    --extra-cflags="-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2"
echo "configure line: $*"
"$@"
