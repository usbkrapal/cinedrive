# SPDX-License-Identifier: MIT
#
# Builder for the native files of the cinedrive-d tool (release/native_build.py):
# Ubuntu 18.04 = glibc 2.27 like the head unit (MGU_COMPATIBILITY §1), gcc 7.5, and the Node 8.16.2
# headers taken from the official node image (N-API addon). Base images pinned by digest; the
# toolchain packages are pinned to exact Ubuntu 18.04 (bionic, end of standard support, archive
# frozen) versions so a rebuilt image installs the same compiler, libc headers and binutils. The full
# installed package list is recorded in /etc/cinedrive-native-dev.versions.
#
#   docker build --platform linux/amd64 -t cinedrive-native-dev native/docker
FROM node:8.16.2-slim@sha256:a6c4abfff049e6ca98c0f8ff714cb499c97d0c153ebf6cacfc3cf4a6d6077049 AS node8

FROM ubuntu:18.04@sha256:152dc042452c496007f07ca9127571cb9c29697f42acbfad72324b2bb2e43c98
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      gcc=4:7.4.0-1ubuntu2.3 gcc-7=7.5.0-3ubuntu1~18.04 cpp-7=7.5.0-3ubuntu1~18.04 \
      libgcc-7-dev=7.5.0-3ubuntu1~18.04 \
      binutils=2.30-21ubuntu1~18.04.9 binutils-x86-64-linux-gnu=2.30-21ubuntu1~18.04.9 \
      libbinutils=2.30-21ubuntu1~18.04.9 \
      libc6=2.27-3ubuntu1.6 libc6-dev=2.27-3ubuntu1.6 linux-libc-dev=4.15.0-213.224 \
      python3=3.6.7-1~18.04 python3.6=3.6.9-1~18.04ubuntu1.12 libpython3.6-minimal=3.6.9-1~18.04ubuntu1.12 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node8 /usr/local/include/node /opt/node-v8.16.2/include/node
RUN dpkg-query -W -f='${Package} ${Version}\n' > /etc/cinedrive-native-dev.versions \
 && grep -E '^(gcc-7|libc6-dev|binutils|python3) ' /etc/cinedrive-native-dev.versions
WORKDIR /src
