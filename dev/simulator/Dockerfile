# SPDX-License-Identifier: MIT
# Image of the CINEDRIVE desktop simulator (simulator.sh builds it once). It holds only tools and the synthetic
# test film: the app, Core, the player and the TMDB key are piped into memory at every start, never baked in.
FROM debian:bookworm-slim AS film
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends ffmpeg >/dev/null && rm -rf /var/lib/apt/lists/*
# 3 min, 1280x720, 25 fps, about 4 Mbit/s: moving pattern with a clock; a white square and a beep every second
# (picture and sound together) and a quiet steady tone (a gap in the sound is heard at once). Two sound tracks:
# Russian AC-3 5.1 (default; the 0.1.6 player turns it into AAC, ADR-0033) and English AAC stereo (copied).
RUN ffmpeg -hide_banner -loglevel error -threads 2 -f lavfi -i "testsrc2=size=1280x720:rate=25:duration=180" \
    -f lavfi -i "aevalsrc=0.06*sin(2*PI*220*t)+0.5*sin(2*PI*880*t)*lt(mod(t\,1)\,0.08):s=48000:d=180" \
    -filter_complex "[0:v]drawbox=x=540:y=260:w=200:h=200:color=black:t=fill,drawbox=x=540:y=260:w=200:h=200:color=white:t=fill:enable='lt(mod(t,1),0.08)'[v];[1:a]asplit=2[s][st];[s]pan=5.1|FL=c0|FR=c0|FC=c0|LFE=0*c0|BL=0.5*c0|BR=0.5*c0[a51];[st]pan=stereo|FL=c0|FR=c0[a2]" \
    -map "[v]" -map "[a51]" -map "[a2]" \
    -c:v libx264 -threads 2 -preset veryfast -profile:v high -pix_fmt yuv420p -g 50 -b:v 4M -minrate 4M -maxrate 4M -bufsize 4M -x264-params nal-hrd=cbr \
    -c:a:0 ac3 -b:a:0 448k -c:a:1 aac -b:a:1 128k \
    -metadata:s:a:0 language=rus -metadata:s:a:0 "title=FIXTURE AC-3 5.1" -metadata:s:a:1 language=eng -metadata:s:a:1 "title=FIXTURE AAC" \
    -disposition:v:0 default -disposition:a:0 default -disposition:a:1 0 /film.mkv

FROM --platform=linux/amd64 node:8.16.2-slim AS node8

FROM --platform=linux/amd64 node:20-bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends python3-minimal libpython3-stdlib iproute2 openssl ca-certificates >/dev/null \
    && rm -rf /var/lib/apt/lists/* \
    && { [ -e /lib/ld-linux-x86-64.so.2 ] || ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2; }
COPY --from=node8 /usr/local/bin/node /opt/node8/bin/node
COPY --from=film /film.mkv /opt/film/cinedrive_test_film.mkv
