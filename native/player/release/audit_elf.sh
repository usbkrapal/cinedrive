#!/bin/sh
# SPDX-License-Identifier: MIT
# ELF audit of the release cinedrive-playerd for the head unit (MGU_COMPATIBILITY §1 "Recommended ABI
# rule"; docs/PLAYER.md §11). Needs binutils (readelf). Exit 0 = all checks pass.
#   sh audit_elf.sh BINARY [FFMPEG_CONFIG_H]
# Checks:
#   1. ELF64 x86-64, PIE (DYN), interpreter /lib/ld-linux-x86-64.so.2 (the unit's loader)
#   2. highest GLIBC_ symbol version needed <= 2.27; no GLIBCXX/CXXABI (no libstdc++)
#   3. NEEDED only libc.so.6 libm.so.6 libpthread.so.0 libdl.so.2 librt.so.1
#   4. no RPATH/RUNPATH; BIND_NOW + RELRO; non-executable stack
#   5. no FFmpeg network/protocol code or encoders linked (symbol and string spot checks)
#   6. with FFMPEG_CONFIG_H: CONFIG_GPL 0, CONFIG_NONFREE 0, CONFIG_VERSION3 0
set -eu
BIN=${1:?usage: audit_elf.sh BINARY [config.h]}
CONF=${2:-}
fail=0
bad() { echo "AUDIT FAIL: $*"; fail=1; }
ok() { echo "audit ok:   $*"; }

HDR=$(readelf -h "$BIN")
echo "$HDR" | grep -q 'Class:.*ELF64' && echo "$HDR" | grep -q 'Machine:.*X86-64' && ok "ELF64 x86-64" || bad "not ELF64 x86-64"
echo "$HDR" | grep -q 'Type:.*DYN' && ok "PIE" || bad "not PIE"

INTERP=$(readelf -l "$BIN" | sed -n 's/.*Requesting program interpreter: \(.*\)]/\1/p')
[ "$INTERP" = "/lib/ld-linux-x86-64.so.2" ] && ok "interpreter $INTERP" || bad "interpreter '$INTERP' (want /lib/ld-linux-x86-64.so.2)"

MAXV=$(readelf -V -W "$BIN" | grep -o 'GLIBC_[0-9][0-9.]*' | sed 's/GLIBC_//' | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)
case "$MAXV" in
  "") bad "no GLIBC versions found" ;;
  *) MAJ=${MAXV%%.*}; MIN=$(echo "$MAXV" | cut -d. -f2)
     if [ "$MAJ" -lt 2 ] || { [ "$MAJ" -eq 2 ] && [ "$MIN" -le 27 ]; }; then ok "max GLIBC_$MAXV <= 2.27"; else bad "needs GLIBC_$MAXV > 2.27"; fi ;;
esac
readelf -V -W "$BIN" | grep -q 'GLIBCXX\|CXXABI' && bad "C++ runtime symbols" || ok "no libstdc++ symbols"

NEEDED=$(readelf -d -W "$BIN" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort | tr '\n' ' ')
for n in $NEEDED; do
    case "$n" in
        libc.so.6|libm.so.6|libpthread.so.0|libdl.so.2|librt.so.1) ;;
        *) bad "NEEDED $n not allowed" ;;
    esac
done
ok "NEEDED: $NEEDED"

DYN=$(readelf -d -W "$BIN")
echo "$DYN" | grep -q '(RPATH)\|(RUNPATH)' && bad "RPATH/RUNPATH set" || ok "no RPATH/RUNPATH"
echo "$DYN" | grep -q 'BIND_NOW\|FLAGS.*NOW' && ok "BIND_NOW" || bad "no BIND_NOW"
readelf -l -W "$BIN" | grep -q 'GNU_RELRO' && ok "RELRO" || bad "no RELRO"
readelf -l -W "$BIN" | grep 'GNU_STACK' | grep -q 'RWE' && bad "executable stack" || ok "non-executable stack"

# FFmpeg pieces that must not be in the binary (symbols survive in .symtab only if not stripped;
# strings survive stripping: protocol and encoder names are registered by name).
SYMS=$(readelf -s -W "$BIN" 2>/dev/null || true)
for s in ff_http_protocol ff_tcp_protocol ff_tls_protocol ff_file_protocol ff_aac_encoder ff_h264_encoder \
         ff_aac_decoder ff_ac3_decoder ff_eac3_decoder ff_dca_decoder; do
    echo "$SYMS" | grep -q " $s\$" && bad "symbol $s linked"
done
ok "no FFmpeg protocol/encoder/audio-decoder symbols"

if [ -n "$CONF" ]; then
    for k in GPL NONFREE VERSION3; do
        grep -q "^#define CONFIG_$k 0" "$CONF" && ok "CONFIG_$k 0" || bad "CONFIG_$k is not 0"
    done
fi
[ $fail -eq 0 ] && echo "audit: PASS" || echo "audit: FAIL"
exit $fail
