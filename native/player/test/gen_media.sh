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
