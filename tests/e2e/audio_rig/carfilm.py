#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Audio rig: a 75-minute film like a typical release, made from your own short camera clips (README.md).

  python3 carfilm.py OUTDIR CLIP [CLIP ...] [--ffmpeg BIN] [--seconds 4500] [--skip-1080]

OUTDIR must be outside the repository: the clips and everything made from them never go into it.
  film.mp4    1280x536, 24000/1001 fps, H.264 High, B-frames, keyframes up to 10 s apart, about 1.3 Mbit/s
              with peaks; two AAC-LC stereo 48 kHz tracks; the index (moov) at the END
  film.mkv    the same streams; film1080.mp4: 1920x1080 at about 5 Mbit/s, the same sound
  film2.mp4   another film of 10 minutes; film_ac3.mkv: 5 minutes with AC-3 sound only
  film.json   the rig's index: the film time of every AAC frame, and per file where picture and sound start
The top 9 % of the picture is a bar code of the frame number: white, black, 18 bits (high bit first), parity,
inverted parity. film2 counts from frame 150000, so picture and sound tell which film is shown and heard.
The sound is the clips' own sound, a beep at every whole second and quiet noise that makes each AAC frame unique.
"""
import argparse
import array
import json
import os
import subprocess

FPS_N, FPS_D, BITS, RATE = 24000, 1001, 18, 48000
FRAME_MS = 1000.0 * FPS_D / FPS_N
FILM2_AT = 150000

ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("clips", nargs="+")
ap.add_argument("--ffmpeg", default="ffmpeg")
ap.add_argument("--seconds", type=int, default=4500)
ap.add_argument("--skip-1080", action="store_true")
ap.add_argument("--only-1080", action="store_true", help="add film1080.mp4 to a finished OUTDIR")
ap.add_argument("--film2-seconds", type=int, default=600)
A = ap.parse_args()
FF = [A.ffmpeg, "-hide_banner", "-loglevel", "error", "-y"]
PROBE = os.path.join(os.path.dirname(A.ffmpeg), "ffprobe")


def path(n):
    return os.path.join(A.out, n)


def run(args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE).stdout


def cells(n):
    bits = [(n >> (BITS - 1 - i)) & 1 for i in range(BITS)]
    par = sum(bits) & 1
    return bytes(235 if c else 16 for c in [1, 0] + bits + [par, 1 - par])


def mezzanine():
    """The clips one after the other: one short lossless piece that the films repeat."""
    graph, args = [], []
    for i, c in enumerate(A.clips):
        args += ["-i", c]
        graph.append("[%d:v]fps=%d/%d,scale=1920:982:force_original_aspect_ratio=increase:flags=bicubic,crop=1920:982,setsar=1,format=yuv420p[v%d];"
                     "[%d:a]aresample=%d,aformat=sample_fmts=s16:channel_layouts=stereo[a%d];" % (i, FPS_N, FPS_D, i, i, RATE, i))
    graph.append("".join("[v%d][a%d]" % (i, i) for i in range(len(A.clips))) + "concat=n=%d:v=1:a=1[v][a]" % len(A.clips))
    run(FF + args + ["-filter_complex", "".join(graph), "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "12", path("mezz.mkv"),
                     "-map", "[a]", path("mezz.wav")])
    run(FF + ["-i", path("mezz.mkv"), "-vf", "scale=1280:488:force_original_aspect_ratio=increase,crop=1280:488", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "12", path("mezz1280.mkv")])


def sound(out, secs, seed, codec):
    """Two tracks: the same clips' sound with other beeps and other noise."""
    args, graph = ["-stream_loop", "-1", "-i", path("mezz.wav")], ["[0:a]asplit=2[c0][c1]"]
    for t, beep in enumerate((1000, 1600)):
        args += ["-f", "lavfi", "-i", "aevalsrc='0.22*sin(2*PI*%d*t)*lt(mod(t,1),0.1)':s=%d" % (beep, RATE),
                 "-f", "lavfi", "-i", "anoisesrc=r=%d:a=0.012:seed=%d" % (RATE, seed + t)]
        graph.append("[c%d]volume=0.6[d%d];[d%d][%d:a][%d:a]amix=inputs=3:normalize=0:duration=longest,aformat=channel_layouts=stereo[a%d]" % (t, t, t, 1 + 2 * t, 2 + 2 * t, t))
    run(FF + args + ["-filter_complex", ";".join(graph), "-map", "[a0]", "-map", "[a1]", "-t", str(secs)] + codec +
        ["-metadata:s:a:0", "language=rus", "-metadata:s:a:1", "language=eng", out])


def film(out, w, h, secs, kbit, peak, audio, first=0, preset="veryfast", extra=()):
    strip = round(h * 0.09 / 2) * 2
    frames = int(secs * FPS_N / FPS_D)
    # grain for 30 s in every 5 minutes: the peaks of a real release
    graph = ("[0:v]scale=%d:%d:flags=neighbor:in_range=tv:out_range=tv,format=yuv420p,setsar=1,settb=%d/%d,setpts=N[s];[1:v]settb=%d/%d,setpts=N,scale=%d:%d:flags=fast_bilinear,"
             "noise=alls=14:allf=t:enable='between(mod(t,300),200,230)',format=yuv420p,setsar=1[p];[s][p]vstack=shortest=1[v]" % (w, strip, FPS_D, FPS_N, FPS_D, FPS_N, w, h - strip))
    p = subprocess.Popen(FF + ["-f", "rawvideo", "-pix_fmt", "gray", "-color_range", "tv", "-s", "%dx2" % (BITS + 4), "-r", "%d/%d" % (FPS_N, FPS_D), "-i", "pipe:0",
                               "-stream_loop", "-1", "-i", path("mezz.mkv" if w > 1280 else "mezz1280.mkv"), "-i", audio, "-filter_complex", graph, "-map", "[v]", "-map", "2:a",
                               "-frames:v", str(frames), "-r", "%d/%d" % (FPS_N, FPS_D), "-c:v", "libx264", "-profile:v", "high", "-preset", preset, "-b:v", "%dk" % kbit,
                               "-maxrate", "%dk" % peak, "-bufsize", "%dk" % (peak * 2), "-bf", "3", "-g", "240", "-c:a", "copy"] + list(extra) + [out], stdin=subprocess.PIPE)
    try:
        for n in range(frames):
            p.stdin.write(cells(first + n) * 2)
        p.stdin.close()
    except BrokenPipeError:
        pass
    if p.wait() != 0:
        raise SystemExit("ffmpeg failed: " + out)


def packets(f, sel):
    out = run([PROBE, "-v", "error", "-select_streams", sel, "-show_entries", "packet=pts_time,size", "-of", "csv=p=0", f]).decode()
    rows = [x.split(",") for x in out.split()]
    return [(float(r[0]) * 1000.0, int(r[1])) for r in rows]


def adts(f, track):
    b = run([A.ffmpeg, "-v", "error", "-i", f, "-map", "0:a:%d" % track, "-c", "copy", "-f", "adts", "-"])
    i, out = 0, []
    while i + 7 <= len(b):
        n = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5)
        h = 7 if b[i + 1] & 1 else 9
        out.append(b[i + h:i + n])
        i += n
    return out


def check(f, w, h, at, track, beep, first):
    """Decodes 6 s at `at`: the bar code and the beeps must be where the index says."""
    strip_row = round(16 * h / 360)
    raw = run([A.ffmpeg, "-v", "error", "-ss", str(at), "-i", f, "-map", "0:v", "-frames:v", "1", "-vf", "crop=%d:2:0:%d,format=gray" % (w, strip_row // 2 * 2), "-f", "rawvideo", "-"])
    bits = [raw[int((i + 0.5) * w / (BITS + 4))] > 125 for i in range(BITS + 4)]
    n = 0
    for b in bits[2:2 + BITS]:
        n = n * 2 + b
    off = (n - first) * FRAME_MS - at * 1000
    if not bits[0] or bits[1] or not -1 <= off <= FRAME_MS + 1:
        raise SystemExit("%s: bar code at %d s is %.0f ms off" % (f, at, off))
    pcm = array.array("h", run([A.ffmpeg, "-v", "error", "-ss", str(at), "-i", f, "-map", "0:a:%d" % track, "-t", "6", "-af",
                                "bandpass=f=%d:width_type=h:w=120,bandpass=f=%d:width_type=h:w=120" % (beep, beep), "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]))
    worst = 0.0
    for s in range(1, 5):
        # middle of the loudest 100 ms in the second around the beep
        win = [sum(abs(x) for x in pcm[i:i + 800]) for i in range(s * 8000 - 4000, s * 8000 + 3200, 40)]
        worst = max(worst, abs((win.index(max(win)) * 40 - 4000) / 8.0))
    if worst > 30:
        raise SystemExit("%s: beeps of track %d at %d s are %.1f ms off" % (f, track, at, worst))
    return worst


def index(main, others, first, shift):
    tracks = []
    for t, beep in ((0, 1000), (1, 1600)):
        pk, fr = packets(main, "a:%d" % t), adts(main, t)
        if [n for _, n in pk] != [len(f) for f in fr]:
            raise SystemExit("%s track %d: packets and ADTS frames differ" % (main, t))
        keys, dup = {}, 0
        for (ms, n), f in zip(pk, fr):
            k = "%d:%s" % (n, f[8:56].hex())
            if k in keys:
                dup += 1
                keys[k] = -1
            else:
                keys[k] = round(ms + shift, 1)
        if dup > 4:
            raise SystemExit("%s track %d: %d AAC frames are not unique" % (main, t, dup))
        tracks.append({"frames": {k: x for k, x in keys.items() if x != -1}, "beepHz": beep, "endMs": pk[-1][0] + shift + 1024000.0 / RATE, "first": pk[0][0]})
    files = {}
    for f, w, h in others:
        v, a0 = packets(f, "v:0"), packets(f, "a:0")[0][0]
        secs = max(t for t, _ in v) / 1000.0
        per = [0] * (int(secs) + 2)
        for t, n in v:
            per[int(max(0, t) / 1000)] += n * 8
        worst = max(check(f, w, h, at, t, b, first) for at in (3, int(secs * 0.63), int(secs) - 8) for t, b in ((0, 1000), (1, 1600)))
        files[os.path.basename(f)] = {"video0Ms": min(t for t, _ in v), "audioShiftMs": round(a0 - tracks[0]["first"], 1), "width": w, "height": h, "frames": len(v), "bytes": os.path.getsize(f),
                                      "firstFrame": first, "durationMs": round(len(v) * FRAME_MS), "videoKbit": {"mean": int(sum(per) / secs / 1000), "max1s": max(per) // 1000}}
        print(os.path.basename(f), files[os.path.basename(f)], "beeps within %.1f ms" % worst, flush=True)
    return tracks, files


def write(with_1080):
    """film.json; the film files are complete when it names them."""
    others = [(path("film.mp4"), 1280, 536), (path("film.mkv"), 1280, 536)] + ([(path("film1080.mp4"), 1920, 1080)] if with_1080 else [])
    two, f2 = index(path("film2.mp4"), [(path("film2.mp4"), 1280, 536)], FILM2_AT, FILM2_AT * FRAME_MS)
    one, f1 = index(path("film.mp4"), others, 0, 0)
    idx = {"note": "car film of tests/e2e/audio_rig/carfilm.py", "fps": FPS_N / FPS_D, "codeBits": BITS, "video0Ms": f1["film.mp4"]["video0Ms"], "durationMs": f1["film.mp4"]["durationMs"],
           "film2AtMs": FILM2_AT * FRAME_MS, "files": dict(f1, **f2), "audio": one, "audio2": two}
    with open(path("film.json.tmp"), "w") as f:
        json.dump(idx, f)
    os.rename(path("film.json.tmp"), path("film.json"))


def main():
    if not A.only_1080:
        mezzanine()
        aac = ["-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k"]
        sound(path("a1.mka"), A.seconds, 11, aac)
        sound(path("a2.mka"), A.film2_seconds, 77, aac)
        sound(path("ac3.mka"), 300, 5, ["-c:a", "ac3", "-b:a", "192k"])
        film(path("film2.mp4"), 1280, 536, A.film2_seconds, 1300, 5000, path("a2.mka"), FILM2_AT)
        film(path("film_ac3.mkv"), 1280, 536, 300, 1300, 5000, path("ac3.mka"))
        film(path("film.mp4"), 1280, 536, A.seconds, 1300, 5000, path("a1.mka"))
        run(FF + ["-i", path("film.mp4"), "-map", "0", "-c", "copy", path("film.mkv")])
        write(False)
        with open(path("DONE"), "w") as f:
            f.write("all but film1080.mp4 (DONE-1080)\n")
    if not A.skip_1080:
        film(path("part1080.mp4"), 1920, 1080, A.seconds, 5000, 12000, path("a1.mka"), preset="superfast")
        os.rename(path("part1080.mp4"), path("film1080.mp4"))
        write(True)
        with open(path("DONE-1080"), "w") as f:
            f.write("film1080.mp4\n")


main()
