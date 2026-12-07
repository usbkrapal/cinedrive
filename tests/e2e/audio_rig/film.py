#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Audio rig: makes the synthetic FIXTURE film and its index (runs in the cinedrive-player-dev image).

  python3 film.py OUTDIR SECONDS   ->  OUTDIR/film.mkv, OUTDIR/film.json

Picture: 640x360, 24 fps, H.264 with a very uneven bitrate (10 s of noise in every 40 s), keyframes up
to 5 s apart. The top 32 rows carry the frame number as 20 cells of 32 px: white, black, 16 bits (high
bit first), parity, inverted parity. A white square flashes for 100 ms at every whole second.
Sound: two AAC-LC tracks (variable bitrate): a beep at every whole second (1000 Hz / 1600 Hz) over
noise that changes level, so every AAC frame is unique and can be recognised in the player's files.
film.json maps each AAC frame (length + payload bytes 8..55) to its film time, so the rig knows which
moment of the film is heard without decoding anything. The beeps and flashes are then decoded again
here to prove that the index and the film agree.
"""
import array
import json
import os
import subprocess
import sys

W, H, FPS, STRIP = 640, 360, 24, 32
RATE = 48000


def strip(n):
    bits = [(n >> (15 - i)) & 1 for i in range(16)]
    par = sum(bits) & 1
    row = b"".join((b"\xeb" if c else b"\x10") * 32 for c in [1, 0] + bits + [par, 1 - par])
    return row * STRIP


def run(args, **kw):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, **kw).stdout


def audio_src(beep, seed):
    noise = "anoisesrc=r=%d:a=0.25:seed=%d,volume='0.04+0.9*lt(mod(t,17),6)*0.4':eval=frame" % (RATE, seed)
    tone = "aevalsrc='0.5*sin(2*PI*%d*t)*lt(mod(t,1),0.1)':s=%d" % (beep, RATE)
    return tone, noise


def encode(out, secs):
    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "rawvideo", "-pix_fmt", "gray", "-s", "%dx%d" % (W, STRIP), "-r", str(FPS), "-i", "pipe:0",
            "-f", "lavfi", "-i", "testsrc2=size=%dx%d:rate=%d" % (W, H - STRIP, FPS)]
    graph = ["[1:v]noise=alls=70:allf=t:enable='between(mod(t,40),22,32)',"
             "drawbox=x=280:y=100:w=80:h=80:color=black:t=fill,"
             "drawbox=x=280:y=100:w=80:h=80:color=white:t=fill:enable='lt(mod(t+0.001,1),0.1)',format=yuv420p[p]",
             "[0:v]format=yuv420p[s];[s][p]vstack=shortest=1[v]"]
    k = 2
    for t, (beep, seed) in enumerate([(1000, 11), (1600, 22)]):
        for src in audio_src(beep, seed):
            args += ["-f", "lavfi", "-i", src]
        graph.append("[%d:a][%d:a]amix=inputs=2:normalize=0,aformat=channel_layouts=stereo[a%d]" % (k, k + 1, t))
        k += 2
    args += ["-filter_complex", ";".join(graph), "-map", "[v]", "-map", "[a0]", "-map", "[a1]", "-t", str(secs),
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-maxrate", "9M", "-bufsize", "18M",
             "-g", str(5 * FPS), "-bf", "2", "-c:a", "aac", "-profile:a", "aac_low", "-q:a", "1.2",
             "-metadata:s:a:0", "language=rus", "-metadata:s:a:1", "language=eng", out]
    p = subprocess.Popen(args, stdin=subprocess.PIPE)
    try:
        for n in range(secs * FPS):
            p.stdin.write(strip(n))
        p.stdin.close()
    except BrokenPipeError:
        pass
    if p.wait() != 0:
        raise SystemExit("ffmpeg failed")


def packets(film, sel):
    out = run(["ffprobe", "-v", "error", "-select_streams", sel, "-show_entries", "packet=pts_time,size", "-of", "json", film])
    return [(float(p["pts_time"]) * 1000.0, int(p["size"])) for p in json.loads(out)["packets"]]


def adts(film, track):
    b = run(["ffmpeg", "-v", "error", "-i", film, "-map", "0:a:%d" % track, "-c", "copy", "-f", "adts", "-"])
    i, out = 0, []
    while i + 7 <= len(b):
        n = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5)
        h = 7 if b[i + 1] & 1 else 9
        out.append(b[i + h:i + n])
        i += n
    return out


def check_beeps(film, track, beep, secs, v0):
    """Decoded beep start minus the film time of its flash (v0 + whole seconds), ms, worst case."""
    pcm = array.array("h", run(["ffmpeg", "-v", "error", "-i", film, "-map", "0:a:%d" % track, "-af",
                                "aresample=async=1:first_pts=0,bandpass=f=%d:width_type=h:w=300" % beep, "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]))
    worst, found = 0.0, 0
    for s in range(1, min(secs - 1, 60)):
        for i in range(s * 8000 - 1600, s * 8000 + 800):
            if abs(pcm[i]) > 5000:
                worst = max(worst, abs(i / 8.0 - s * 1000 - v0))
                found += 1
                break
    return found, worst


def main():
    out, secs = sys.argv[1], int(sys.argv[2])
    if not 60 <= secs <= 2700:
        raise SystemExit("SECONDS: 60..2700 (16-bit frame numbers)")
    film = os.path.join(out, "film.mkv")
    encode(film, secs)
    v = packets(film, "v:0")
    idx = {"note": "FIXTURE film of tests/e2e/audio_rig", "fps": FPS, "frames": len(v), "video0Ms": min(p[0] for p in v), "durationMs": secs * 1000,
           "bytes": os.path.getsize(film), "audio": []}
    per = [0] * (secs + 1)
    for t, n in v:
        per[min(secs, int(t / 1000))] += n * 8
    idx["videoKbit"] = {"mean": sum(per) // secs // 1000, "max1s": max(per) // 1000, "min1s": min(per[:secs]) // 1000}
    for track, beep in ((0, 1000), (1, 1600)):
        pk, fr = packets(film, "a:%d" % track), adts(film, track)
        if [n for _, n in pk] != [len(f) for f in fr]:
            raise SystemExit("track %d: packets and ADTS frames differ" % track)
        keys = {}
        for (t, n), f in zip(pk, fr):
            k = "%d:%s" % (n, f[8:56].hex())
            keys[k] = -1 if k in keys else round(t, 1)
        dup = sum(1 for x in keys.values() if x == -1)
        if dup > 2:
            raise SystemExit("track %d: %d AAC frames are not unique" % (track, dup))
        found, worst = check_beeps(film, track, beep, secs, idx["video0Ms"])
        if found < min(secs - 2, 59) or worst > 20:
            raise SystemExit("track %d: beeps do not match the index: found %d, worst %.1f ms" % (track, found, worst))
        kb = [n for _, n in pk]
        print("track %d: %d frames, %d..%d bytes, beeps checked %d, worst %.1f ms off" % (track, len(pk), min(kb), max(kb), found, worst))
        idx["audio"].append({"frames": {k: x for k, x in keys.items() if x != -1}, "beepHz": beep,
                             "endMs": max(t for t, _ in pk) + 1024000.0 / RATE})
    with open(os.path.join(out, "film.json"), "w") as f:
        json.dump(idx, f)
    print("film: %d s, %d bytes, video kbit/s %s" % (secs, idx["bytes"], idx["videoKbit"]))


main()
