#!/bin/sh
# SPDX-License-Identifier: MIT
# Generates the synthetic test clips (fixtures) for the player tests, inside Docker only.
# Content: FFmpeg's lavfi testsrc2 picture + sine tone. No third-party media.
#   sh gen_media.sh OUTDIR
set -eu
OUT=$1
mkdir -p "$OUT"
FF="ffmpeg -hide_banner -loglevel error -y"
V720="testsrc2=size=1280x720:rate=30"
TONE="sine=frequency=440:sample_rate=48000"
X264="-c:v libx264 -preset veryfast -profile:v high -pix_fmt yuv420p -g 30 -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv"

# 10 s H.264 High + AAC-LC stereo 48 kHz, MP4 (moov at the front) and MKV
$FF -f lavfi -i "$V720:duration=10" -f lavfi -i "$TONE:duration=10" -ac 2 $X264 -c:a aac -b:a 128k \
    -movflags +faststart "$OUT/fixture_h264_aac_720p.mp4"
$FF -i "$OUT/fixture_h264_aac_720p.mp4" -c copy "$OUT/fixture_h264_aac_720p.mkv"
# Matroska written as live (no Duration, no Cues): the container reports no duration
$FF -i "$OUT/fixture_h264_aac_720p.mp4" -c copy -live 1 -f matroska "$OUT/fixture_no_duration.mkv"
# MPEG-TS (Annex-B H.264 + ADTS AAC), as TorrServer serves .ts / .m2ts releases
$FF -i "$OUT/fixture_h264_aac_720p.mp4" -c copy -f mpegts "$OUT/fixture_h264_aac_720p.ts"
# MP4 with moov at the end (needs a tail Range read)
$FF -i "$OUT/fixture_h264_aac_720p.mp4" -c copy "$OUT/fixture_moov_end.mp4"
# 640x360 tagged BT.601 (SMPTE 170M) for the matrix check
$FF -f lavfi -i "testsrc2=size=640x360:rate=25:duration=3" -c:v libx264 -preset veryfast -pix_fmt yuv420p \
    -colorspace smpte170m -color_primaries smpte170m -color_trc smpte170m -an "$OUT/fixture_h264_sd_601.mkv"
# 1920x1080 to test the 1280x720 output cap
$FF -f lavfi -i "testsrc2=size=1920x1080:rate=25:duration=2" -c:v libx264 -preset ultrafast -pix_fmt yuv420p \
    -an "$OUT/fixture_h264_1080p.mp4"
# 1920x1080 full range (yuvj420p): range must survive the scale to 1280x720
$FF -f lavfi -i "testsrc2=size=1920x1080:rate=25:duration=2" -c:v libx264 -preset ultrafast -pix_fmt yuvj420p \
    -color_range pc -an "$OUT/fixture_h264_1080p_fullrange.mp4"
# 20 s, 640x360, keyframes only at 0 and 10 s (no scene cuts): video on mid-play, audio deletion
$FF -f lavfi -i "testsrc2=size=640x360:rate=30:duration=20" -f lavfi -i "$TONE:duration=20" -ac 2 \
    -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 300 -keyint_min 300 -sc_threshold 0 \
    -x264-params scenecut=0 -c:a aac -b:a 128k -movflags +faststart "$OUT/fixture_h264_aac_20s_gop10s.mp4"
# 60 s with noise as sound: every AAC packet is different (audio cuts)
$FF -f lavfi -i "testsrc2=size=640x360:rate=30:duration=60" -f lavfi -i "anoisesrc=r=48000:a=0.1:d=60:seed=1" -ac 2 \
    -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 60 -b:v 400k -c:a aac -b:a 128k "$OUT/fixture_noise_60s.mkv"
# 30 s of picture: sound that ends at 6 s, and sound with a hole from 8 to 16 s (packets dropped)
$FF -t 30 -i "$OUT/fixture_noise_60s.mkv" -t 6 -i "$OUT/fixture_noise_60s.mkv" -map 0:v -map 1:a -c copy "$OUT/fixture_audio_6s_of_30s.mkv"
$FF -t 30 -i "$OUT/fixture_noise_60s.mkv" -c copy -bsf:a "noise=amount=0:drop='between(pts*tb,8,16)'" "$OUT/fixture_audio_hole_8_16.mkv"
# AAC at other sampling rates (longer frames), MKV and TS; mkv24000 also becomes "HE-AAC" in integration.py
for R in 32000 24000 22050; do
    for C in mkv ts; do
        $FF -t 30 -i "$OUT/fixture_noise_60s.mkv" -c:v copy -c:a aac -ar $R -b:a 64k "$OUT/fixture_aac_$R.$C"
    done
done
# Several audio tracks: languages, titles, AC-3 next to AAC, commentary, no language tag (track choice, `info` titles)
A="$OUT/fixture_noise_60s.mkv"; LONG="Профессиональный многоголосый закадровый перевод студии FIXTURE, полная режиссёрская версия с субтитрами на надписи"
$FF -t 4 -i "$A" -t 4 -i "$A" -map 0:v -map 0:a -map 1:a -map 0:a -map 0:a -map 0:a -map 0:a -map 0:a -map_metadata -1 -c copy -c:a:1 ac3 -ac:a:1 6 \
    -metadata:s:a:0 language=eng -metadata:s:a:0 title="Original" -metadata:s:a:1 language=rus -metadata:s:a:1 title="Дубляж 5.1" \
    -metadata:s:a:2 language=rus -metadata:s:a:2 title="Комментарии режиссёра" -metadata:s:a:3 language=rus -metadata:s:a:3 title="$LONG" \
    -metadata:s:a:4 language=rus -metadata:s:a:4 title="Дубляж [FIXTURE]" -metadata:s:a:5 language=ger -metadata:s:a:6 title="Без языка" \
    -disposition:a 0 -disposition:a:1 default "$OUT/fixture_tracks.mkv"
$FF -t 4 -i "$A" -map 0:v -map 0:a -map 0:a -map 0:a -map_metadata -1 -c copy -c:a:2 ac3 \
    -metadata:s:a:0 language=eng -metadata:s:a:1 language=rus -metadata:s:a:1 handler_name="Дубляж FIXTURE" -metadata:s:a:2 language=ukr "$OUT/fixture_tracks.mp4"
# the only AAC track is a commentary (flag, no title)
$FF -t 4 -i "$A" -map 0:v -map 0:a -map 0:a -map_metadata -1 -c copy -c:a:0 ac3 -metadata:s:a:0 language=eng -metadata:s:a:1 language=eng \
    -disposition:a:0 default -disposition:a:1 comment "$OUT/fixture_tracks_commentary.mkv"
# 40 tracks with long titles; 62 with titles that double in JSON
many() { # COUNT TITLE FILE
    N=$1; T=$2; F=$3; I=0; set --
    while [ "$I" -lt "$N" ]; do set -- "$@" -map 0:a "-metadata:s:a:$I" language=rus "-metadata:s:a:$I" "title=$I $T"; I=$((I + 1)); done
    $FF -t 2 -i "$A" -map 0:v "$@" -map_metadata -1 -c copy "$F"
}
many 40 "$LONG" "$OUT/fixture_tracks_40.mkv"
many 62 "$(printf '%0130d' 0 | tr 0 '"')" "$OUT/fixture_tracks_62.mkv"
# HEVC (unsupported video path)
$FF -f lavfi -i "$V720:duration=2" -f lavfi -i "$TONE:duration=2" -c:v libx265 -preset ultrafast \
    -x265-params log-level=error -pix_fmt yuv420p -c:a aac "$OUT/fixture_hevc_aac.mkv"
# H.264 + AC-3 only (unsupported audio path, ADR-0004)
$FF -f lavfi -i "$V720:duration=2" -f lavfi -i "$TONE:duration=2" $X264 -c:a ac3 "$OUT/fixture_h264_ac3.mkv"
# H.264 10-bit (refused: MGVF is 8-bit I420)
$FF -f lavfi -i "$V720:duration=1" -c:v libx264 -preset ultrafast -pix_fmt yuv420p10le -an "$OUT/fixture_h264_10bit.mkv"
# 30 s high-bitrate clip for the bounded-memory test (~30 Mbit/s)
$FF -f lavfi -i "$V720:duration=30" -f lavfi -i "$TONE:duration=30" -ac 2 -c:v libx264 -preset ultrafast \
    -pix_fmt yuv420p -g 30 -b:v 30M -minrate 30M -maxrate 30M -bufsize 30M -x264-params nal-hrd=cbr \
    -c:a aac "$OUT/fixture_big_30s.mkv"
# Garbage and damaged inputs
head -c 300000 /dev/urandom > "$OUT/fixture_garbage.mp4"
cp "$OUT/fixture_h264_aac_720p.mkv" "$OUT/fixture_damaged.mkv"
SIZE=$(stat -c %s "$OUT/fixture_damaged.mkv")
dd if=/dev/urandom of="$OUT/fixture_damaged.mkv" bs=1 seek=$((SIZE / 2)) count=65536 conv=notrunc 2>/dev/null
# Reference picture: first frame of the source pattern itself (not of the encoded clip)
$FF -f lavfi -i "$V720" -frames:v 1 -pix_fmt yuv420p -f rawvideo "$OUT/ref_testsrc2_720p_f0.yuv"
$FF -f lavfi -i "$V720" -ss 5 -frames:v 1 -pix_fmt yuv420p -f rawvideo "$OUT/ref_testsrc2_720p_5s.yuv"
