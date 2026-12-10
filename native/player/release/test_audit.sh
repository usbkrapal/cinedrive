#!/bin/sh
# SPDX-License-Identifier: MIT
# Negative test of audit_elf.sh (inside the release image, run by in_container.sh): a test ELF with every
# FFmpeg component object of the real player plus one extra of a kind must FAIL the audit for that kind,
# and a config.mak with one extra component line must FAIL too. Exit 0 = the audit catches each one.
#   sh test_audit.sh UNSTRIPPED_PLAYER FFMPEG_CONFIG_H WORKDIR
set -eu
BIN=${1:?usage: test_audit.sh PLAYER config.h WORKDIR}
CONF=${2:?usage}
W=${3:?usage}
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$W"
fail=0
REAL=$(readelf -s -W "$BIN" | awk '$4 == "OBJECT" && $7 != "UND" { print $8 }' \
       | grep -E '^ff_.*_(decoder|encoder|demuxer|muxer|parser|bsf|protocol)$' | sort -u)
expect_fail() { # WHAT PATTERN AUDIT-ARGS...
    what=$1; pat=$2; shift 2
    if out=$(sh "$HERE/audit_elf.sh" "$@" 2>&1); then
        echo "test_audit: FAIL: $what passed the audit"; fail=1
    elif echo "$out" | grep -q "AUDIT FAIL: $pat"; then
        echo "test_audit: ok: $what caught ($(echo "$out" | grep "AUDIT FAIL: $pat" | head -1))"
    else
        echo "test_audit: FAIL: $what failed for another reason:"; echo "$out" | grep 'AUDIT FAIL'; fail=1
    fi
}
for extra in ff_h264_vaapi_hwaccel ff_vf_scale ff_af_aresample ff_vsink_buffer ff_ac3_encoder ff_alsa_demuxer ff_file_protocol; do
    case $extra in
        *_hwaccel) pat="symbols: hwaccel" ;; *_encoder) pat="symbols: encoder" ;;
        *_demuxer) pat="symbols: demuxer" ;; *_protocol) pat="symbols: protocol" ;; *) pat="symbols: filter" ;;
    esac
    {
        echo "/* test_audit.sh: FIXTURE objects named like FFmpeg's components */"
        for s in $REAL $extra; do echo "const int $s = 1;"; done
        echo "int main(void) { return 0; }"
    } > "$W/fake.c"
    gcc -O0 -fPIE -pie -Wl,-z,relro,-z,now -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 -o "$W/fake" "$W/fake.c"
    expect_fail "$extra in the symbol table" "$pat" "$W/fake"
done
mkdir -p "$W/conf"
cp "$CONF" "$W/conf/config.h"
for line in CONFIG_H264_VAAPI_HWACCEL=yes CONFIG_SCALE_FILTER=yes CONFIG_ALSA_INDEV=yes CONFIG_AC3_ENCODER=yes; do
    { cat "$(dirname "$CONF")/config.mak"; echo "$line"; } > "$W/conf/config.mak"
    k=$(echo "$line" | sed 's/.*_\([A-Z]*\)=yes/\1/' | tr A-Z a-z)
    expect_fail "$line in config.mak" "config.mak: $k" "$BIN" "$W/conf/config.h"
done
[ $fail -eq 0 ] && echo "test_audit: PASS" || echo "test_audit: FAIL"
exit $fail
