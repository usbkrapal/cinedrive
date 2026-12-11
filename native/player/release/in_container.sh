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
LIBS="$FF/lib/libavformat.a $FF/lib/libavcodec.a $FF/lib/libswresample.a $FF/lib/libswscale.a $FF/lib/libavutil.a -lm -lpthread -ldl"
SRCS="state json adts mgvf http dns source log tracks id3tag quiet aring card pcm vdec msdk atrans player main"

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
CORE="obj/state.o obj/json.o obj/adts.o obj/mgvf.o obj/http.o obj/dns.o obj/source.o obj/log.o obj/tracks.o obj/id3tag.o obj/quiet.o obj/aring.o obj/card.o obj/pcm.o"
for t in state json adts tracks id3tag quiet mgvf http_url dns net_timeouts aring; do
    # shellcheck disable=SC2086
    $CC $CFLAGS -o "obj/test_$t" "test/test_$t.c" $CORE -lm -lpthread -ldl
    "obj/test_$t"
done
# the audio transcoder against the release FFmpeg itself (PCM in, AAC out, decoded again by the AAC decoder;
# 0.1.7 PCM mode) and the car card with our silent frame from the release AAC encoder
# shellcheck disable=SC2086
$CC $CFLAGS -o obj/test_atrans test/test_atrans.c obj/atrans.o $CORE $LIBS
obj/test_atrans
# shellcheck disable=SC2086
$CC $CFLAGS -o obj/test_card test/test_card.c obj/atrans.o $CORE $LIBS
obj/test_card
# 0.1.7 PCM: the test-only FAKE libasound.so.2 (and one without snd_pcm_delay) built with this toolchain (glibc
# 2.27), for test_pcm here and for test_release.sh's Ubuntu 18.04 run; never part of the release files.
mkdir -p "$OUT/test-fakes/fake_asound" "$OUT/test-fakes/fake_asound_nosym"
FAKE_CFLAGS="-std=c11 -D_GNU_SOURCE -O2 -fPIC -shared -Wall -Wextra -Wno-unused-parameter -Werror"
# shellcheck disable=SC2086
$CC $FAKE_CFLAGS -Wl,-soname,libasound.so.2 -o "$OUT/test-fakes/fake_asound/libasound.so.2" test/fake_asound.c -lm
# shellcheck disable=SC2086
$CC $FAKE_CFLAGS -DFAKE_ASOUND_NO_DELAY -Wl,-soname,libasound.so.2 -o "$OUT/test-fakes/fake_asound_nosym/libasound.so.2" test/fake_asound.c -lm
# shellcheck disable=SC2086
$CC $CFLAGS -o obj/test_pcm test/test_pcm.c $CORE -lm -lpthread -ldl
obj/test_pcm "$OUT/test-fakes/fake_asound/libasound.so.2" "$OUT/test-fakes/fake_asound_nosym/libasound.so.2"

echo "== audit (unstripped)"
# (not `| tee`: the pipeline's status would be tee's and a failed audit would pass)
arc=0
sh release/audit_elf.sh obj/cinedrive-playerd "$FF/config.h" > "$OUT/audit.txt" || arc=$?
cat "$OUT/audit.txt"
[ "$arc" -eq 0 ] || { echo "audit failed"; exit 1; }
echo "== audit catches extra components (negative test)"
sh release/test_audit.sh obj/cinedrive-playerd "$FF/config.h" obj/test_audit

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
