#!/bin/sh
# SPDX-License-Identifier: MIT
# DESK TEST ONLY (tests/e2e/real_chain/README.md): makes the three synthetic FIXTURE releases the real-chain
# run seeds over BitTorrent (FFmpeg lavfi testsrc2 + 440/660 Hz tones; no third-party media), in Docker
# (image cinedrive-player-dev has ffmpeg):
#   A  "The General (1926) [720p] [FIXTURE]/"  one MP4 with the moov atom at the END (as YTS releases),
#      plus a poster JPEG and a .txt (non-video files in the torrent)
#   B  one MKV (single-file torrent)
#   C  "The.General.1926.720p.2in1.FIXTURE/"  two videos of equal size (the file picker path)
#   sh tests/e2e/real_chain/gen_media_real.sh OUTDIR     -> OUTDIR/data/{A,B,C}/...
set -eu
OUT=$1
DUR=${CINEDRIVE_RC_MEDIA_SECONDS:-90}
IMAGE=${CINEDRIVE_PLAYER_IMAGE:-cinedrive-player-dev}
mkdir -p "$OUT"
CID=$(docker create --platform linux/amd64 "$IMAGE" sh -c "set -e
  enc() { ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=size=1280x720:rate=30:duration=\$1 \
    -f lavfi -i sine=frequency=\$2:sample_rate=48000:duration=\$1 -ac 2 -c:v libx264 -preset veryfast -profile:v high \
    -pix_fmt yuv420p -g 30 -b:v 3M -maxrate 4M -bufsize 6M -c:a aac -b:a 128k \"\$3\"; }
  A='/m/A/The General (1926) [720p] [FIXTURE]'; B=/m/B; C=/m/C/The.General.1926.720p.2in1.FIXTURE
  mkdir -p \"\$A\" \$B \$C
  enc $DUR 440 \"\$A/The.General.1926.720p.WEB.x264.AAC-[FIXTURE].mp4\"
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=size=300x450:rate=1:duration=1 -frames:v 1 \"\$A/FIXTURE.jpg\"
  printf 'FIXTURE release made by tests/e2e/real_chain/gen_media_real.sh (synthetic test pattern)\n' > \"\$A/www.FIXTURE.txt\"
  enc $DUR 660 \$B/The.General.1926.720p.HDTV.x264.AAC-FIXTURE.mkv
  enc 40 440 \$C/The.General.1926.Part.1.FIXTURE.mkv
  enc 40 660 \$C/The.General.1926.Part.2.FIXTURE.mkv
  ls -lR /m")
trap 'docker rm -f "$CID" >/dev/null 2>&1 || true' EXIT
docker start -a "$CID"
rm -rf "$OUT/data"
docker cp "$CID:/m" "$OUT/data"
