#!/bin/sh
# SPDX-License-Identifier: MIT
# Runs inside the cinedrive-player-release image (see build.sh). Not meant for the host.
# Builds cinedrive-playerd with gcc 7.5 against glibc 2.27 and the static LGPL FFmpeg in /opt/ffmpeg,
# runs the C unit tests with the same toolchain, audits the ELF and writes /out:
#   cinedrive-playerd-x86_64        stripped release binary (debuglink to the .debug file)
#   cinedrive-playerd-x86_64.debug  separate debug info
#   BUILDINFO.txt                   versions, image, configure line, exact compile/link lines (relinking)
#   ffmpeg-CONFIGURE_LINE.txt       FFmpeg's own record of its configure line
#   LICENSE.FFmpeg-LGPL-2.1.txt     FFmpeg's COPYING.LGPLv2.1
#   audit.txt                       audit_elf.sh output
#   playerd-objects.tar             our object files, so the binary can be relinked against a modified
#                                   FFmpeg (LGPL-2.1 §6; our source is MIT and published as well)
set -eu
VERSION=${1:?version}
cd /src
OUT=/out
rm -rf "$OUT" obj
mkdir -p "$OUT" obj
FF=/opt/ffmpeg
CC=gcc
LOADER=/lib/ld-linux-x86-64.so.2
CFLAGS="-std=c11 -D_GNU_SOURCE -O2 -g -fPIE -Wall -Wextra -Wno-unused-parameter -Wformat=2 -Wshadow -Werror \
-fstack-protector-strong -D_FORTIFY_SOURCE=2 -fdebug-prefix-map=/src=. -Isrc -Ithird_party/mfx -I$FF/include"
LDFLAGS="-pie -Wl,-z,relro,-z,now -Wl,-z,noexecstack -Wl,--as-needed -Wl,--build-id=sha1 -Wl,--dynamic-linker=$LOADER"
LIBS="$FF/lib/libavformat.a $FF/lib/libavcodec.a $FF/lib/libswscale.a $FF/lib/libavutil.a -lm -lpthread -ldl"
SRCS="state json adts mgvf http dns source log tracks vdec msdk player main"

echo "== toolchain"; cat /etc/cinedrive-release.versions
echo "== compile"
for s in $SRCS; do
    extra=""
    [ "$s" = main ] && extra="-DCD_VERSION=\"$VERSION\""
    # shellcheck disable=SC2086
    $CC $CFLAGS $extra -c "src/$s.c" -o "obj/$s.o"
done
echo "== link"
# shellcheck disable=SC2086
$CC $LDFLAGS -o obj/cinedrive-playerd obj/*.o $LIBS

echo "== unit tests (gcc 7.5 / glibc 2.27)"
for t in state json adts tracks mgvf http_url dns net_timeouts; do
    # shellcheck disable=SC2086
    $CC $CFLAGS -o "obj/test_$t" "test/test_$t.c" obj/state.o obj/json.o obj/adts.o obj/mgvf.o obj/http.o obj/dns.o obj/source.o obj/log.o obj/tracks.o -lm -lpthread
    "obj/test_$t"
done

echo "== audit (unstripped)"
sh release/audit_elf.sh obj/cinedrive-playerd "$FF/config.h" | tee "$OUT/audit.txt"
for s in ff_h264_decoder ff_hevc_decoder ff_matroska_demuxer ff_mov_demuxer ff_mpegts_demuxer ff_h264_mp4toannexb_bsf; do
    readelf -s -W obj/cinedrive-playerd | grep -q " $s\$" || { echo "missing $s" | tee -a "$OUT/audit.txt"; exit 1; }
done
echo "audit ok:   allow-listed FFmpeg components present" | tee -a "$OUT/audit.txt"

echo "== package"
objcopy --only-keep-debug obj/cinedrive-playerd "$OUT/cinedrive-playerd-x86_64.debug"
objcopy --strip-unneeded --add-gnu-debuglink="$OUT/cinedrive-playerd-x86_64.debug" obj/cinedrive-playerd "$OUT/cinedrive-playerd-x86_64"
chmod 0755 "$OUT/cinedrive-playerd-x86_64"
sh release/audit_elf.sh "$OUT/cinedrive-playerd-x86_64" >/dev/null || { echo "stripped binary fails the audit"; exit 1; }
(cd obj && tar --owner=0 --group=0 --numeric-owner --mtime=@0 --sort=name -cf "$OUT/playerd-objects.tar" ./*.o)
cp "$FF/COPYING.LGPLv2.1" "$OUT/LICENSE.FFmpeg-LGPL-2.1.txt"
sed -n 's/^#define FFMPEG_CONFIGURATION "\(.*\)"$/\1/p' "$FF/config.h" > "$OUT/ffmpeg-CONFIGURE_LINE.txt"
{
    echo "cinedrive-playerd $VERSION (x86_64, glibc <= 2.27, static LGPL-2.1 FFmpeg subset)"
    echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ) in $(sed -n 's/^PRETTY_NAME="\(.*\)"/\1/p' /etc/os-release)"
    echo "toolchain:"; sed 's/^/  /' /etc/cinedrive-release.versions
    echo "ffmpeg: ${FFMPEG_VERSION:-?} (source sha256 ${FFMPEG_SHA256:-?}, tarball shipped next to the binary)"
    echo "ffmpeg configure: $(cat "$OUT/ffmpeg-CONFIGURE_LINE.txt")"
    echo "compile (each src/*.c): $CC $CFLAGS -c src/<name>.c   (main.c also -DCD_VERSION=\"$VERSION\")"
    echo "link: $CC $LDFLAGS -o cinedrive-playerd *.o $LIBS"
    echo "relink against a modified FFmpeg: build FFmpeg with the same configure line, unpack"
    echo "  cinedrive-playerd-objects.tar (the release asset) and run the link line with your libav*.a (docs/PLAYER.md §11)."
    echo "audit: $(tail -1 "$OUT/audit.txt")"
} > "$OUT/BUILDINFO.txt"
ls -l "$OUT"
