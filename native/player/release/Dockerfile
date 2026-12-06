# SPDX-License-Identifier: MIT
#
# Release toolchain for cinedrive-playerd (docs/PLAYER.md §11, ADR-0003, ADR-0006).
# Ubuntu 18.04 = glibc 2.27 (the head unit's glibc, MGU_COMPATIBILITY §1), gcc 7.5, pinned by digest
# (BASE_IMAGE in ffmpeg.lock; build.sh passes it). The static LGPL FFmpeg subset is built here from
# the hash-checked source tarball that build.sh puts into the build context. Nothing else is
# downloaded except Ubuntu's own packages (versions printed into /etc/cinedrive-release.versions).
#
# Built only by native/player/release/build.sh; do not run by hand.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential nasm pkg-config xz-utils binutils file \
 && rm -rf /var/lib/apt/lists/* \
 && (dpkg-query -W -f='${Package} ${Version}\n' gcc-7 libc6 libc6-dev nasm binutils) > /etc/cinedrive-release.versions

ARG FFMPEG_VERSION
ARG FFMPEG_SHA256
COPY ffmpeg-${FFMPEG_VERSION}.tar.xz ffmpeg_configure.sh /build/
# Second hash check inside the image (build.sh checked it on the host already).
RUN cd /build \
 && echo "${FFMPEG_SHA256}  ffmpeg-${FFMPEG_VERSION}.tar.xz" | sha256sum -c - \
 && tar -xJf ffmpeg-${FFMPEG_VERSION}.tar.xz \
 && cd ffmpeg-${FFMPEG_VERSION} \
 && sh /build/ffmpeg_configure.sh /opt/ffmpeg > /build/ffmpeg-configure.log 2>&1 \
 || (tail -40 /build/ffmpeg-configure.log; tail -40 ffbuild/config.log; exit 1)
RUN cd /build/ffmpeg-${FFMPEG_VERSION} \
 && make -j"$(nproc)" > /build/ffmpeg-make.log 2>&1 || (tail -60 /build/ffmpeg-make.log; exit 1)
RUN cd /build/ffmpeg-${FFMPEG_VERSION} \
 && make install > /dev/null \
 && cp ffbuild/config.mak config.h /opt/ffmpeg/ \
 && grep '^configure line:' /build/ffmpeg-configure.log | sed 's/^configure line: //' > /opt/ffmpeg/CONFIGURE_LINE \
 && cp COPYING.LGPLv2.1 /opt/ffmpeg/ \
 && rm -rf /build/ffmpeg-${FFMPEG_VERSION}
WORKDIR /src
