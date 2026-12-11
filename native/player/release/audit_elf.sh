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
#   5. FFmpeg components: exactly the allow-list below (ffmpeg_configure.sh), nothing else: from the
#      symbol table (unstripped binary) and, with FFMPEG_CONFIG_H, from config.mak. Every component kind
#      FFmpeg 5.1 has is checked: decoder encoder hwaccel demuxer muxer parser bsf protocol indev outdev
#      filter. No protocol, no muxer, no device, no filter, no hwaccel, one encoder (aac).
#      (test_audit.sh, run by in_container.sh, proves that extra components of each kind fail.)
#   6. with FFMPEG_CONFIG_H: CONFIG_GPL 0, CONFIG_NONFREE 0, CONFIG_VERSION3 0
#   7. 0.1.7 PCM (docs/PLAYER.md §4.3b): libasound is loaded with dlopen, never linked (not in NEEDED, no snd_*
#      import), and both compiled-in SmartX device strings are in the binary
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
echo " $NEEDED" | grep -q ' libasound' && bad "libasound is linked (it must be loaded with dlopen)" || ok "libasound not in NEEDED"
readelf --dyn-syms -W "$BIN" | awk '$7 == "UND" { print $8 }' | grep -q '^snd_' && bad "snd_* symbols imported" || ok "no snd_* imports"
for dev in 'smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL' 'plug:smartx:CarLifeMedia_CF_48_STEREO' 'libasound.so.2'; do
    LC_ALL=C grep -a -q -F "$dev" "$BIN" && ok "string $dev" || bad "string $dev missing"
done

DYN=$(readelf -d -W "$BIN")
echo "$DYN" | grep -q '(RPATH)\|(RUNPATH)' && bad "RPATH/RUNPATH set" || ok "no RPATH/RUNPATH"
echo "$DYN" | grep -q 'BIND_NOW\|FLAGS.*NOW' && ok "BIND_NOW" || bad "no BIND_NOW"
readelf -l -W "$BIN" | grep -q 'GNU_RELRO' && ok "RELRO" || bad "no RELRO"
readelf -l -W "$BIN" | grep 'GNU_STACK' | grep -q 'RWE' && bad "executable stack" || ok "non-executable stack"

# The exact FFmpeg components (ffmpeg_configure.sh; ADR-0004 revision 3 for the audio ones). A change here
# needs the same change there and a review of LGPL-only and of the patent note in docs/PLAYER.md §11.
ALLOW_DECODER="aac ac3 dca eac3 flac h264 hevc mp2float mp3float opus pcm_bluray pcm_f32be pcm_f32le pcm_f64le \
pcm_s16be pcm_s16le pcm_s24be pcm_s24le pcm_s32be pcm_s32le pcm_u8 truehd vorbis"
ALLOW_ENCODER="aac"
ALLOW_DEMUXER="matroska mov mpegts"
ALLOW_PARSER="aac ac3 dca flac h264 hevc mlp mpegaudio opus vorbis"
ALLOW_BSF="aac_adtstoasc h264_mp4toannexb hevc_mp4toannexb"
ALLOW_MUXER=""
ALLOW_PROTOCOL=""
ALLOW_INDEV=""
ALLOW_OUTDEV=""
ALLOW_FILTER=""
ALLOW_HWACCEL=""
# Linked but never registered (codec_list.c / demuxer_list.c follow the configure line): FFmpeg defines them
# in the same source file as an allowed one (aacdec.c, mpegts.c). Accepted in the symbol table only.
SIBLING_DECODER="aac_latm"
SIBLING_DEMUXER="mpegtsraw"
words() { tr ' ' '\n' | sed '/^$/d' | sort -u | tr '\n' ' '; }
compare() { # KIND FOUND (space-separated)
    want=$(eval "echo \$ALLOW_$(echo "$1" | tr a-z A-Z)" | words)
    got=$(echo "$2" | words)
    if [ "$want" = "$got" ]; then ok "$3 $1: ${got:-none}"; else bad "$3 $1: got '${got}', allowed '${want}'"; fi
}
SYMS=$(readelf -s -W "$BIN" 2>/dev/null | awk '$4 == "OBJECT" && $7 != "UND" { print $8 }' || true)
if echo "$SYMS" | grep -q '^ff_h264_decoder$'; then
    # (devices are ff_*_demuxer / ff_*_muxer objects in libavdevice: the demuxer and muxer lists hold them)
    for kind in decoder encoder hwaccel demuxer muxer parser bsf protocol; do
        found=$(echo "$SYMS" | sed -n "s/^ff_\(.*\)_$kind\$/\1/p" | tr '\n' ' ')
        for x in $(eval "echo \${SIBLING_$(echo "$kind" | tr a-z A-Z):-}"); do found=$(echo " $found " | sed "s/ $x / /"); done
        compare "$kind" "$found" "symbols:"
    done
    # libavfilter's filters are ff_vf_*, ff_af_*, ff_asrc_*, ff_vsrc_*, ff_asink_*, ff_vsink_*, ff_avf_*, ff_avsrc_*
    # (not "*_filter": libavcodec has tables of that name, e.g. ff_silk_model_ltp_filter of the Opus decoder)
    found=$(echo "$SYMS" | sed -n 's/^ff_\(vf\|af\|asrc\|vsrc\|asink\|vsink\|avf\|avsrc\)_\(.*\)$/\1_\2/p' | tr '\n' ' ')
    compare filter "$found" "symbols:"
else
    ok "symbols stripped: the component list is checked on the unstripped binary (in_container.sh)"
fi
if [ -n "$CONF" ]; then
    # FFmpeg 5.1 keeps the component switches in config.mak (and config_components.h), not in config.h
    MAK="$(dirname "$CONF")/config.mak"
    if [ -f "$MAK" ]; then
        for kind in decoder encoder hwaccel demuxer muxer parser bsf protocol indev outdev filter; do
            K=$(echo "$kind" | tr a-z A-Z)
            found=$(sed -n "s/^CONFIG_\(.*\)_${K}=yes\$/\1/p" "$MAK" | grep -v '^FRAME_THREAD$' | tr A-Z a-z | tr '\n' ' ')
            compare "$kind" "$found" "config.mak:"
        done
    else
        bad "no config.mak next to $CONF"
    fi
    grep -q '^#define CONFIG_SWRESAMPLE 1' "$CONF" && grep -q '^#define CONFIG_AVFILTER 0' "$CONF" \
        && grep -q '^#define CONFIG_AVDEVICE 0' "$CONF" && grep -q '^#define CONFIG_NETWORK 0' "$CONF" \
        && ok "config.h: swresample on; avfilter, avdevice, network off" || bad "config.h: library set"
fi

if [ -n "$CONF" ]; then
    for k in GPL NONFREE VERSION3; do
        grep -q "^#define CONFIG_$k 0" "$CONF" && ok "CONFIG_$k 0" || bad "CONFIG_$k is not 0"
    done
fi
[ $fail -eq 0 ] && echo "audit: PASS" || echo "audit: FAIL"
exit $fail
