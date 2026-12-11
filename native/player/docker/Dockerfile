# SPDX-License-Identifier: MIT
#
# Build + test environment for the cinedrive-playerd PoC (docs/PLAYER.md).
#
# PoC ONLY: links Debian 12's shared FFmpeg 5.1 (libavformat/libavcodec/libavutil/libswscale) and
# glibc 2.36. The binary built here does NOT run on the head unit (glibc 2.27, no FFmpeg on the
# unit). The release build is a later, separate image: glibc <= 2.27 (Ubuntu 18.04 class) with a
# static LGPL FFmpeg subset built from a pinned, hash-checked source tarball with
# --disable-everything + allow-list (ADR-0003, ADR-0006); see docs/PLAYER.md "Release build plan".
#
# The ffmpeg CLI is installed only to GENERATE synthetic test clips (testsrc2 + sine) inside the
# container and to decode reference frames for the pixel checks. It is never shipped. Its encoders
# (AC-3, E-AC-3, DTS, TrueHD, MP3, Opus, ...) make the audio fixtures of the transcode tests: test
# image only, the release FFmpeg has the AAC encoder and nothing else (release/ffmpeg_configure.sh).
# libasound2 (alsa-lib, runtime only, no headers): the player's dlopen ABI test against the real library with a
# `type file` device (integration.py writes its asound.conf); the player never links it.
#
#   docker build --platform linux/amd64 -t cinedrive-player-dev native/player/docker
FROM debian:bookworm

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential cmake pkg-config \
      libavformat-dev libavcodec-dev libavutil-dev libswscale-dev libswresample-dev \
      ffmpeg python3 procps ca-certificates libasound2 \
 && rm -rf /var/lib/apt/lists/*

# Record exact versions in the image for the build log (docs/PLAYER.md asks for them in reports).
RUN (dpkg-query -W -f='${Package} ${Version}\n' libavformat-dev libavcodec-dev libavutil-dev \
      libswscale-dev libswresample-dev ffmpeg gcc cmake libc6) > /etc/cinedrive-player-dev.versions \
 && cat /etc/cinedrive-player-dev.versions

WORKDIR /src
