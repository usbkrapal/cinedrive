# Emulator video support (VIDEO, DROP_VIDEO, op 19)

Development only (TASKS.md E-2, ARCHITECTURE §10.2 option 1). Nothing here ships.
Protocol facts: docs/MGU_COMPATIBILITY.md §4.5 (class D facts; no renderer code copied).

## Try it

```sh
python3 tools/fetch_kit.py                  # once
node dev/emu_video_demo/run.js              # demo app + fake test pattern, http://localhost:8079/
```

or, with your own app drawing op 19:

```sh
node dev/mgvf/fake_writer.js --name cinedrive    # writes .dev/shm/mgu-video-cinedrive at 30 fps
npm run emu                                       # the app sends VIDEO 13 "/dev/shm/mgu-video-cinedrive"
```

`CINEDRIVE_SHM_DIR` moves the stand-in for `/dev/shm` (default `<repo>/.dev/shm`); writer and
emulator must agree.

## How it works

| Part | File | Job |
|---|---|---|
| patch module | `../20_video.js` | exact-text patches of the staged kit's MIT files (`tools/emu.js`, `emu/web/emu-app.js`, `emu/web/index.html`); writes `tools/cinedrive-video.js`, a loader with the absolute path of `server.js` |
| server | `server.js` | VIDEO/DROP_VIDEO as the renderer: path and name rules, `O_NOFOLLOW`, regular file, owner = this uid, root or nobody, ≤ 4 videos, 12 MiB per app; ERROR (103) to the app otherwise (the app's path cut to 128 characters, control characters escaped; at most 16 entries kept, failed ones included); X_READY offers cap 16; a new PLACE size, a new or closed connection drop the videos (a scale-only PLACE keeps them, and keeps their replay entries for a reloaded page); HTTP: `/cinedrive/video/<id>?seq=N` (200 header + I420, 204 unchanged), `/cinedrive/videos` (JSON) |
| stream tracker | `frame_ops.js` | walks every FRAME's ops (XF, CLIP, ALPHA, op 19) with the renderer's limits (XF only for 0 < s < 64 and finite offsets; GRAD/CARD > 64 bands or TRIS/GLYPHS > 100000 stop the list); for op 19 with a known frame size inserts CLIP + CLEAR 0 strips (the fitted picture, corners as 1-px stairs) right after the op, then restores the app's clip. Each strip is whole device px, and its logical CLIP is chosen by redoing the renderer's float32 scissor maths (`x*s+ox`, floor / ceil), so the cut-out equals the strip at any scale (no 1-px seam); the app clip is taken rounded out the same way |
| page | `video_page.js` | pulls frames once per display refresh while the app is shown, converts I420 → RGB (`dev/mgvf/yuv.js`, matrix and range from the header), draws them on `#cdvideo` UNDER the WebGL canvas through those holes; panel section "Video"; debug hook `window.cinedriveVideo` |

Why holes: the WebGL draw engine (GPL, untouched) draws nothing for op 19, but its canvas has
alpha, and CLEAR honours CLIP (checked in the browser: a CLIP + CLEAR 0x00000000 leaves (0,0,0,0)
there). So the app's own content before op 19 is cleared where the picture goes, content after
op 19 (an OSD) is drawn over it, and the video shows through: the car's painter's order.

## Debug hook

`window.cinedriveVideo.state()`, `.composite()` (canvas: screen as shown, video included),
`.probe([[x, y], ...])`, `.videoPoint(id, u, v)`. `dev/emu_video_demo/page_check.js` uses them for
the end-to-end check (bars, counter advancing ~30/s, OSD on top, pillarbox). The page's Screenshot
button includes the video.

## Known differences from the car's renderer

- Polls at the browser's refresh rate (60 Hz) instead of every 5 ms.
- Op 19 under ALPHA < 1: the hole is fully cleared, so the picture blends with the page background,
  not with the app content under it.
- The picture is scaled by the browser (bilinear/"high"), not by the GPU shader of mgu-render;
  inside the picture, pixels can differ slightly. The edges of the cut-out and the picture match
  exactly (whole device px), but the car's picture edge is its own shader's, which may differ by
  up to one pixel from the rounded fitted rect used here.
- Embed placement (X_MODE 2) is not modelled; layer only.
- The 32 MiB all-apps limit is not modelled (one app at a time here).
- The file is opened once at VIDEO time and kept open. What the car does when the writer replaces
  the file is UNKNOWN; writers should keep the file and rewrite it in place.
- Nothing here is a car result.
