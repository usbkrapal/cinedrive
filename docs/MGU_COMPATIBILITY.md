# CINEDRIVE Native: MGU (iDrive 7) platform compatibility

Status: research document, 2026-12-05. Scope: what the BMW MGU head unit (iDrive 7, "ID7", 1920x720
centre display) gives a native, non-WebView app installed through the MGU Store, and what CINEDRIVE
can rely on. Nothing here was measured by us on a car. Every statement cites where it comes from.

## 0. How to read this document

Evidence labels:

- **VERIFIED**: stated by source code or by the maintainers' own docs at the cited path. When the
  source says it was observed on a car, the text says "on-car (reported)". That is a third-party
  report, not our measurement.
- **INFERRED**: our conclusion from several VERIFIED facts. It still needs a check.
- **UNKNOWN**: no source we have answers it.

Reference checkouts are read-only. We ran none of their code. Commits:

| Short | Path | Commit |
|---|---|---|
| IA | `<scratch>/cdrefs/cauliflowermossgrape_idrive7-apps` | `15736131e39186c15e5e7641c525fbed6d63db68` |
| MC | `<scratch>/cdrefs/leschi_mgu-media-client` | `78b3a951da22ba338959b92ccbc83ede7cc6289c` |
| RT | `<scratch>/cdrefs/JustAnotherPU_ridetube` | `cad4a9b48996f5770949e2a9d8802cb42cea880a` |
| ML | `.../scratch-2026-12-03-2de7e3/mgu-lampa` (ours, MIT) | `4581dba25b7c22f5aac305ebc5d9297b590f6400` (its `.kit` = IA at `9b5e9cf8a49399939d51d3458fb29b6a3cec8346`, `ML/.kit/KIT_COMMIT`) |
| MB | `<scratch>/refs/pllanaio_mgu-browser` | `fe5398a284e701a14a2cc2e13217e3c1a5467ee3` |
| HX | `<scratch>/refs/hexlay_idrive7-system-monitor` | `145ca1f72b1e3e13ea9b2fb33ab3300700378077` |

The renderer docs in `IA/kit/renderd/` describe **mgu-render**, which is Robert Nisipeanu's and
IterioDev's renderer from `robertnisipeanu/mgu-store` (`native/mgu-render`), built in IA as
`idrive7-renderd`. IA's copy matches mgu-store commit `1d9dfec` (`IA/kit/renderd/README.mgu-render.md`
line 1). **We do not have the mgu-store repository.** So everything below about the Store's own
`mgu-render` 0.6.21 is INFERRED from that copy. The Store version may differ.

### Target configuration

Target: firmware `P18_23w24.2-1-5`, MGU Render 0.6.21, MGU Python 1.0.3, MGU Deploy 0.8.19,
App Privacy 1.7.2. Treat this as unverified until someone reads it from the car (see section 13).

- Firmware: the closest data points are IA, developed on `P18_23w44.2` (`IA/README.md` line 234),
  and RideTube, tested on `P18_23w44.2-1-3` (`RT/README.md`, "Tested on"). Neither has
  `23w24.2`. **UNKNOWN** whether 23w24 differs in anything below.
- Version floors that published components require: mgu-render 0.6.11
  (`RT/native/jap-ridetube-d/component.json`, `ML/mgu-repo.json`), mgu-deploy 0.7.0 / 0.7.17
  (RT, `ML/release/build.py` `REQUIRES`), mgu-python 1.0.2 (RT). The target's 0.6.21 / 0.8.19 /
  1.0.3 are at or above these. INFERRED: they are compatible, assuming the Store kept backwards
  compatibility.
- App Privacy 1.7.2: no reference mentions it. **UNKNOWN** what it does or whether it limits
  network, signals or files for third-party apps. This must be checked on the car.

---

## 1. CPU, OS, ABI, glibc floor

| Fact | Evidence | Label |
|---|---|---|
| CPU: Intel Apollo Lake, x86-64. GPU: Intel (i915 / Mesa, EGL + GLES2) | `IA/README.md` §4.1 "Hardware" table | VERIFIED |
| GPU is Intel HD 505 | `RT/native/ytdec/README.md` line 3; `IA/kit/renderd/README.mgu-render.md` "On the car" (HD 505) | VERIFIED |
| 4 logical CPUs | ytdec measurements report "system 158 → 214 % of 400" (`RT/native/ytdec/README.md`, "Measured on the unit") | INFERRED |
| Linux 4.14 (`-apl`), systemd, BusyBox userland | `IA/README.md` §4.1 | VERIFIED |
| About 5.6 GB RAM, about 2 GB available, zram swap | `RT/native/jap-ridetube-d/README.md`, "Videos in RAM (WP8)" | VERIFIED (on-car, reported) |
| Read-only root fs; writable `/var/opt` (apps in `/var/opt/public`); a ~90 GB writable HDD share at `/var/opt/hdshare` | `IA/README.md` §4.1 "Storage" | VERIFIED |
| **glibc 2.27**, loader `/lib/ld-linux-x86-64.so.2` | IA builds the renderer in Ubuntu 18.04 "glibc 2.27, like the unit" (`IA/kit/renderd/README.md` "Build"; `Makefile` `UNIT_LD`). The unit's own `/lib/libdl-2.27.so` is listed in `RT/native/ytdec/abi/libdl.symbols` | VERIFIED |
| libstdc++ 6.0.24 (gcc 7.5 era) | `RT/native/ytdec/docker/Dockerfile` header comment | VERIFIED |
| Prebuilt `mgu-renderd`: ELF x86-64 PIE, needs at most GLIBC_2.17 | `file` and `strings` on `IA/kit/renderd/prebuilt/mgu-renderd` (we ran them) | VERIFIED |
| Third-party native binary built for glibc 2.27 with zig (`-target x86_64-linux-gnu.2.27`) links `libasound.so.2`, `libc`, `libdl`, `libm`, `libpthread` from the unit | `MC/tools/airplay/src/build.sh`; `strings MC/tools/airplay/prebuilt/mgu-airplay` shows GLIBC_2.27 at most | VERIFIED (built); on-car **not** confirmed: MC README says AirPlay is "Not tried on a car yet" |
| Unit libraries a native player can link: `/usr/lib/libmfxhw64.so` (Intel Media SDK 2017, API 1.24, no dispatcher `libmfx.so`), `libva.so.1`, `libva-drm.so.1`, VP9 plugin `/usr/lib/mediasdk/libmfx_vp9d_hw64.so`, `libvsomeip3.so.3.1.34` | `RT/native/ytdec/abi/*.symbols` headers; `RT/native/ytdec/README.md` "VP9" | VERIFIED |
| `/dev/dri/renderD128` is `root:video 0660` | `RT/native/ytdec/README.md`, "MGVF output" | VERIFIED (on-car, reported) |
| Static musl helpers also run | ML builds `lampa-backend-launch` and `lampa-browser-launch` as static musl (`ML/release/README.md` "Runtime tool") | VERIFIED (built); on-car partly (section 12) |

**Recommended ABI rule:** native helpers target x86-64 and glibc ≤ 2.27 with the stock loader
`/lib/ld-linux-x86-64.so.2`, or are fully static (musl). Pin symbol versions the way
`ML/native/audio_bridge.c` does (`.symver dlopen@GLIBC_2.2.5` …), or build in Ubuntu 18.04 or with zig
`x86_64-linux-gnu.2.27`. Audit every ELF with `readelf` or `make check-target` style checks
(`IA/kit/renderd/Makefile` target `check-target`; `ML/release/README.md`).

## 2. JavaScript runtime

### 2.1 System Node (what OAP apps run on)

- Apps run under **Node.js 8**, inside MainApp's platform (`IA/README.md` §4.3). VERIFIED.
- **8.16.2 on current firmware, 8.9.4 on 2019 units** (firmware `D_19w31`): `HX/.github/workflows/tests.yml`
  lines 3-4 and its CI matrix `['8.9.4', '8.16.2']`. IA's CI pins 8.16.2 and comments "The head unit
  runs Node 8.16.2" (`IA/.github/workflows/app-tests.yml` lines 135-143). VERIFIED in docs.
- On-car: MB's headunit readiness table says "Node 8.16.2 / N-API 4, beide Addons geladen" (both
  addons loaded) for the author's own unit (`MB/docs/HEADUNIT_READINESS.md`, "Offene Freigabepunkte",
  row "Node / N-API / glibc"). VERIFIED (on-car, reported, one unit).
- `/usr/bin/node` is the same system Node. Root tool services start it directly:
  `ExecStart=/usr/bin/node ...` in `ML/units/mgu-lampa-backend.service`,
  `MC/tools/airplay/mgu-media-airplay.service` and
  `RT/native/jap-ridetube-d/systemd/jap-ridetube-d.service`. VERIFIED.
- Node 8 limits that matter:
  - no `?.`, `??`, class fields, ESM, object spread, `Array.prototype.flat`, `fs.rmSync`,
    recursive `mkdirSync`, `catch {}` without a binding, `Promise.prototype.finally`
    (`ML/docs/DEVELOPMENT.md` "Правило Node 8"; `RT/tools/check_node8.sh` `NEWER` regex). VERIFIED.
  - HTTP response headers are capped at 8 kB unless you pass `--max-http-header-size`
    (`RT/.../systemd/jap-ridetube-d.service`, comment above `ExecStart`). VERIFIED.
  - Node 8 TLS cannot skip only the certificate's date check (`RT/native/jap-ridetube-d/README.md`,
    "Security notes"). VERIFIED.
- The OpenSSL version of the service's Node: **VERIFIED (on-car, reported by a human, 0.1.2, one unit)**:
  Node 8.16.2 with OpenSSL 1.1.1t. TLS 1.3 support of that build is not recorded here (Node 8 with
  OpenSSL 1.1.1 may have it, but nothing was measured): **UNKNOWN**. TMDB, the parser and the TorrServer
  preload worked over the car's network with 0.1.2 (human report).

### 2.2 Shipping a newer runtime: yes, as a Store tool

- `jap-node22` **22.23.4** is a Store tool: "Node.js 22 LTS for the background services of Moonride
  and RideTube (BMW's apps keep the system Node 8)". It is about 49 MB (size 49203293) and
  `requires: {mgu-deploy: 0.7.0}` (`RT/tools/release.py` `NODE22`, `NODE22_ENTRY`). RideTube's service
  requires it (`RT/native/jap-ridetube-d/component.json` `requires`), and RideTube's `thumb.js` runs
  on it (`RT/native/jap-ridetube-d/README.md`, "Architecture"). VERIFIED. On-car (reported): RideTube
  was tested on a car (`RT/README.md`, "Tested on").
- The OAP **app** itself always runs on MainApp's Node 8. Only tool services can use another runtime.
  INFERRED from `NODE22_ENTRY` ("BMW's apps keep the system Node 8") and IA §4.3.
- Precedent for shipping whole private engines: `mgu-browser-engine` (Debian Chromium 156 with private
  libraries) is a Store tool (`MB/docs/MGU_STORE.md` component table; `ML/README.md` "Known
  limitations"). VERIFIED.
- `mgu-python` (the Store's Python) runs tool code (`/var/opt/mgu-python/current/bin/python3 -I`,
  `RT/native/jap-ridetube-d/README.md`, "Architecture"). VERIFIED. Its version and stdlib modules
  (for example `sqlite3`): **UNKNOWN**.

**Recommendation:** keep the OAP app (UI) on Node 8 syntax and builtins. Put heavy work (parser
HTTP, JSON, TorrServer client, storage, image decoding) into a tool service. Either use the system
Node 8 for it (no extra dependency), or require `jap-node22`. Do not depend on `jap-node22` from
another publisher without deciding first who owns that dependency. Section 13 lists this as a
decision.

## 3. Renderers available

There are three, and they are different things:

| Renderer | What it is | Socket / transport | Label |
|---|---|---|---|
| **mgu-render** (the Store's, `/var/opt/mgu-render/current/`) | GPU renderer for the centre display: draw ops, pictures, pixmaps, video, touch, controller | `/run/mgu-render/render.sock` (0660, group `tm_oap_app`, socket-activated) | VERIFIED in IA's copy (`IA/kit/renderd/README.mgu-render.md` "Install, files, units"; `PROTOCOL.md` intro) |
| **idrive7-renderd** (IA's build of mgu-render, Store tool from IA's source) | the same engine, IA's paths | `/run/mgu-renderd/renderd.sock`, the community socket (`IA/kit/renderd/prebuilt/idrive7-renderd.service` `ExecStart`) | VERIFIED |
| **cluster-render** (robertnisipeanu/idrive-apps) | layers on the **instrument cluster and HUD**, not on the centre display | its own protocol (`MC/apps/media/cluster_render_client.js` header; MPL-2.0) | VERIFIED that it exists; its protocol doc is not in our refs |

- Both centre-display renderers can be installed together. Each serves its own apps, and they keep
  separate ivi ids, touch tables and ports (`IA/kit/renderd/README.md`, "Updating, and other
  renderers"; `README.mgu-render.md`, "Beside other renderers"). VERIFIED.
- **Client choice:** `IA/kit/renderd/js/mgu_render_client.js` (Node 8, `net`/`fs`/`events` only,
  "copy it into the app") connects to `/run/mgu-render/render.sock` first, then to the community
  socket (`IA/kit/renderd/README.md`, "Using it in an app"). VERIFIED.
- **Without a renderer** an app can only push PNGs into the HMI's image component, at 4-15 fps
  (`IA/README.md` §4.4). That is not usable for video. VERIFIED.

**Recommendation:** target the Store's `mgu-render` (≥ 0.6.11; the target unit has 0.6.21) through
the `mgu-render/1` native dialect, with layer placement (section 4.6). Use the same fallback order as
`mgu_render_client.js`. Do not depend on `idrive7-renderd` or `cluster-render`.

## 4. mgu-render protocol (what we draw with)

Source: `IA/kit/renderd/PROTOCOL.md` (all numbers below) and `IA/kit/renderd/src/proto.h`. All
VERIFIED as documentation of mgu-render at mgu-store `1d9dfec`. Whether 0.6.21 behaves the same:
INFERRED.

### 4.1 Framing and handshake

- Each message is `u32 type, u32 length, payload`, little endian. A message over 24 MiB, or a
  malformed one, ends the connection. Unknown types are ignored.
- The native dialect is requested in HELLO as `"<app id>\0proto=mgu-render/1"`. mgu-render answers
  `X_READY` (0x4d520101) and then `READY` (101). An older renderer answers `READY` only, and the
  client falls back.
- `X_READY` carries: version, offered modes (bit 0 layer, bit 1 embed), caps (1 touch routing,
  2 controller gate, 4 front gate, 8 pixmaps, **16 video**, 32 zero-copy embed), the embed box, the
  app area, the largest pixmap side, and the refresh rate in mHz.
- Pacing: `TICK` (102) means "send the next frame". `FPS` (12) caps the frame rate. An app that sends
  nothing for **3 s** is taken as hung and hidden, so a shown app must send at least one message a
  second (`PROTOCOL.md` "Video"; `IA/kit/renderd/README.md` "Never in the way").

### 4.2 Draw ops (FRAME payload)

`CLEAR, RECT, GRAD, RRECT, RSTROKE, CARD, RAMPRECT, ARC, LINE, TRIS, GLYPHS, LAYER, CLIP, NOCLIP,
QUAD, ALPHA, XF, IMAGE (18), VIDEO (19)` (`PROTOCOL.md`, "Draw ops"). Coordinates are f32 logical
px. Colours are `0xRRGGBBAA`. Static parts can be drawn once into cached `LAYER`s (type 6).
VERIFIED.

### 4.3 Text, fonts, Cyrillic

- The renderer has **no text engine**. Apps upload alpha glyph atlases (`ATLAS`, type 4,
  w and h ≤ 4096, `IA/kit/renderd/src/main.c` line 1204) and draw `GLYPHS` runs. The kit bakes
  atlases offline from TTFs (`kit/tools/bake_fonts.py`; loader `IA/kit/runtime/fonts.js`). VERIFIED.
- **Cyrillic is proven in the ecosystem.** IA's `fonts.js` switches to a `cyrillic` family for
  U+0400-04FF. `build.py --language ru` copies `kit/localization/fonts/cyrillic-ru.json`
  (`IA/kit/tools/build.py` lines 715-716, `IA/kit/tools/bake_cyrillic.py`). RT ships `*_cyr.json`
  atlases baked from Ubuntu (UFL) (`RT/kit/runtime/fonts/`). RideTube credits Cyrillic text to a
  contributor (`RT/README.md`, "Contributors"). Our ML app's UI is Russian and uses the kit with
  Ubuntu fonts (`ML/docs/DEVELOPMENT.md` "Эмулятор"). VERIFIED. On-car for Cyrillic:
  INFERRED (RideTube is tested on a car and offers Русский).
- **Atlas limits (on-car, reported):** mgu-render keeps every app's glyph atlases in one shared
  texture of two 1024 x 4096 columns. An atlas taller than the free rows in a column fails to show,
  so RT splits atlases taller than 2048 rows into 512-row pieces (`RT/CHANGELOG.md`, "App 0.7.1",
  first bullet). An atlas over 4096 rows closes the connection (`RT/kit/runtime/fonts.js` comment).
  VERIFIED.
- **Consequence for CINEDRIVE:** film titles and descriptions from TMDB are arbitrary Unicode. A
  static atlas covers Latin + Cyrillic (Ubuntu or Noto subset). CJK, Arabic, Hebrew, Thai and emoji
  will be missing glyphs unless we bake extra atlases. Missing glyphs need a fallback such as "draw
  the base letter" (RT did this for accented letters: `RT/README.md`, "Contributors"). Right-to-left
  shaping and complex scripts are **not supported** by anything in the references. INFERRED.

### 4.4 Images (posters, backdrops)

| Kind | Message | Limits | Source |
|---|---|---|---|
| Picture (iterio / native) | `IMAGE` type 10: id, w, h **1..1024**, premultiplied RGBA; op 18 `x y w h r id` (filtered, corner radius) | 64 pictures + pixmaps per app; 96 MiB for all apps; **32 MiB of pictures per app** | `PROTOCOL.md` "Where the dialects differ", "Native dialect" |
| Pixmap (native) | `X_PIXMAP` id, w, h **1..2048** (X_READY gives the largest side), RGBA / opaque RGBA / INDEX8; `X_PIXELS` region updates (≤ 64 rects) | same budget | `PROTOCOL.md` "Native dialect" |

- Budget example: a 500x750 poster is about 1.43 MiB RGBA, so about 22 posters fit in 32 MiB.
  A grid has to evict pictures it no longer shows (`DROP_IMAGE`, type 11). INFERRED from the limits.
- **No image decoder on the car for us.** RideTube says "the car has no image library" and decodes
  JPEG with vendored pure-JS `jpeg-js` (BSD-3-Clause) on Node 22 (`RT/native/jap-ridetube-d/README.md`,
  "Architecture", Thumbnails). MC decodes PNG in JS (`MC/apps/media/png.js`). ML ships a libjpeg-turbo
  N-API addon with a private `libjpeg.so.62` (`ML/native/jpeg_frame.c`, `ML/release/README.md`).
  TMDB serves JPEG, so CINEDRIVE needs a JPEG decoder: jpeg-js in the tool, or the ML addon. VERIFIED
  (the precedents); the choice is ours.

### 4.5 Video: `/dev/shm` I420 frame file (MGVF)

From `PROTOCOL.md`, "Video" (IterioDev protocol 4, same in the iterio and native dialects). VERIFIED.

- **Path:** `/dev/shm/mgu-video-<name>`. The name uses `[A-Za-z0-9._-]`, does not start with `.`, and
  is at most 64 characters. It must be a regular file (opened `O_NOFOLLOW`) **owned by the app's
  uid, by root, or by `nobody`**. Anything else gets `ERROR`, and op 19 draws nothing. At most
  **4 videos per app**.
- **The app** names the file with `VIDEO` (type 13: u32 id + NUL-padded path) and draws op 19
  `VIDEO x y w h r id`. The newest frame is fitted into the rectangle, aspect kept, centred, with
  corner radius r. Op 19 does nothing inside a `LAYER`, and nothing before the first frame.
- **File layout:** a 64-byte header of u32 words: `0 magic 0x4656474d ("MGVF")`, `1 version 1`,
  `2,3 w,h` (even, 16..2048), `4 seq`, `5 slot`, `6 nslot` (1..4), `7 matrix` (0 BT.601, 1 BT.709),
  `8 range` (0 limited, 1 full), `9-15 zero`. Then `nslot` frames of `w*h*3/2` bytes: I420 (Y, then U,
  then V, no row padding).
- **Write protocol:** fill slot `(slot+1) % nslot`, then store `slot`, then `seq+1`. The renderer reads
  the header, then that slot, with `pread` and not `mmap`, so shrinking the file is safe
  (`RT/native/ytdec/README.md`, "MGVF output"). The renderer polls every 5 ms while a shown app has a
  video, and redraws the app's last frame by itself.
- **Limits:** a video counts `w*h*3` bytes: at most **12 MiB per app** (one 2048x2048 or two 1080p)
  and **32 MiB for all apps**. A frame size past the limit is not shown. A new `PLACE` size drops
  every video, so the client sends `VIDEO` again.
- **Hidden while a camera or video HMI surface is up** (`yield_surfaces 0x197, 0x198, 0x19d, 0x19f`,
  `IA/kit/renderd/mgu-render.conf`). The reversing camera therefore always wins. VERIFIED (config);
  the camera surface ids are on the "only the car can show" list (`README.mgu-render.md`, "On the car").
- Writer implementations to learn from: `MC/apps/media/shmvideo.js` (pure Node 8: `ftruncate` +
  `writeSync`, 3 slots, BT.709 limited) and `RT/native/ytdec/src/mgvf.cpp` (C++, `fchown` to `nobody`).
  VERIFIED.

**Ownership constraint (important):** if our decoder runs as a tool with its **own service uid**
(ML's pattern, uid 3917), the renderer refuses its file: that uid is neither the app's uid, root,
nor `nobody`. Options are to run the decoder as root and `fchown` to `nobody` (RT: ytdec as root,
`RT/native/jap-ridetube-d/README.md` "Security notes"), to run it as `nobody` with
`SupplementaryGroups=video` (`RT/native/ytdec/README.md` "MGVF output"), or to write the file from
the app process itself (MC: `shmvideo.js` in the app). INFERRED from the PROTOCOL.md owner rule.

### 4.6 Placement: layer vs embed

| | layer | embed |
|---|---|---|
| What | the app's own Winston surface on its own ivi layer over the HMI; empty input region | drawn inside the app's own HMI page (template `LT_State_A4A_WelcomeApp`) through the HMI's compositor (`wayland-1`) |
| Box on ID7 | `app_area` 108,82,1790,638 by default; IA's kit "full screen" layout covers 1920x720 right of the back column x 0..84 | `embed_area` 104,88,1796,632 |
| When available | always | only after the page template is built at install **and** the HMI has restarted (next head-unit start); `X_READY` offers it then |
| HMI title, popups, BACK/HOME | the app hides while an HMI popup has focus; the kit draws its own header | behave as on a stock page |
| Video | used by RideTube (it sends `X_MODE` layer: `RT/kit/runtime/renderd.js` lines 35-36, 83) | not proven: the embed rows of the on-car checklist are unticked |

Sources: `IA/kit/renderd/mgu-render.conf`; `PROTOCOL.md` "Placement"; `README.mgu-render.md` "On the
car" (unticked boxes); `IA/kit/runtime/display.js` lines 17, 63-65. VERIFIED.

- The renderer follows where the compositor shows the HMI and maps 1920x720 logical px onto it
  (`IA/kit/renderd/README.md`, "Screen size"). VERIFIED.
- **Only the app in front shows.** A foreground gate reads the HMI's `RemoteHmiApplication` holder
  for the connection's peer uid (`PROTOCOL.md`, "In front"). VERIFIED.

**Recommendation:** use **layer** mode with a 1920x720 full-screen layout, as RideTube does. Keep
embed as a later option once it is proven on a car.

## 5. Input

### 5.1 Touch

- Apps `CLAIM` up to 16 rects (type 9 in the iterio/native dialects). While the app is shown, an
  nftables rule diverts the display's touch PDUs (UDP 30567) to the renderer, and gestures that
  start in a claim arrive as `TOUCH` (105: phase 1 down, 2 move, 3 up; f32 x, y). Everything else
  goes on to the HMI (`PROTOCOL.md`, "Touch and controller"). VERIFIED.
- A layer app that claims is **hidden and gets `CLOSED` (106)** when the HMI is touched outside its
  claims. VERIFIED.
- **Touch area by Store version** (its CHANGELOG 0.6.11, 0.6.25): before 0.6.11 84,76 1836x644; 0.6.11 to 0.6.24
  84,0 1836x720; from 0.6.25 the whole screen. Claims outside it are ignored without an error. VERIFIED in source,
  not on a car. The next item describes the newest versions.
- **Touch area on ID7.** The Store mgu-render's `touch_area auto` is 0,0,1920,720
  (`IA/kit/renderd/mgu-render.conf`). IA's renderer changed its own default to the whole screen too
  (`IA/kit/renderd/CHANGELOG.md` line 6). The HMI's back-arrow column (x 0..84) closes the app when
  tapped unless the app claims it. The optional tool `mgu-render-id7-touch` gives full-width touch to
  both renderers (`RT/native/mgu-render-id7-touch/component.json` description). VERIFIED.
- The display's coordinates and finger PDU format on the car are on the unticked checklist
  (`README.mgu-render.md`, "On the car", Touch). On-car INFERRED from RideTube and Lampa using touch
  (section 12).

### 5.2 iDrive controller

- **Without a gate:** the app reads FrontCCU over SOME/IP (`de.bmw.infotainment.controlelements.FrontCCU`
  `statusRotaryEncoderState`, declared in app.json `signals`). The HMI still sees every event and
  takes north (its menu) and west (BACK) itself (`IA/kit/runtime/display.js` lines 236-258;
  `MC/apps/media/app.json` signals). VERIFIED.
- **With `mgu-inputgate`** (a Store tool from IA, `LD_PRELOAD` into `HmiMain3D`): `GRAB` / `X_GRAB`
  holds the knob, press and tilt from the HMI while the app is shown. Events arrive as `CCU` /
  `X_CCU` (u8 seq, u16 BE knob, u8 press, u8 tilt). The **buttons (BACK, MENU, …; event 0x8001) and
  touch are never held**. The gate opens within 0.7 s once grabs stop
  (`IA/kit/renderd/README.md` "Controller gate"). VERIFIED.
- The gate loads only at the next head-unit start. Restarting the HMI on a car **reboots the head
  unit**, and the boot guard leaves the gate out after two unhealthy starts (`IA/kit/renderd/README.md`;
  `inputgate/tool/README.md`). VERIFIED.
- RideTube requires `mgu-inputgate` 1.0.0 (`RT/README.md` "Requirements"), and MC requires it too
  (`MC/mgu-repo.json`). Doom on IA uses it. VERIFIED.

### 5.3 Back button and HOME

- With layer placement the HMI keeps BACK. The kit closes the app's screen on "controller pushed left"
  (`IA/kit/runtime/display.js` lines 312-315). ML maps a **long press to "back"** inside its own UI
  and keeps `BTN_BACK` / `BTN_HOME` HMI buttons (`ML/apps/lampa/app.json`; `ML/docs/DEVELOPMENT.md`
  "Как устроено приложение"). VERIFIED.
- The long-press encoding on the car is listed as unverified for ML (`ML/docs/DEVELOPMENT.md`,
  "Что проверено только на компьютере"). UNKNOWN.

## 6. App lifecycle

- MainApp (`oapcontroller.service`, `/usr/lib/oap-mainapp`, uid 12201) installs, starts, stops and
  supervises apps. Each app is an npm-style package in `/var/opt/public/oap/oap_<uid>/` and runs as
  its own Linux user (uid 12203 and up) (`IA/README.md` §4.3). VERIFIED.
- Visibility and focus: the kit exposes `ui.onVisible(fn)` and `ui.onFocus(fn)`; focus is false while
  an HMI popup covers the screen (`IA/kit/runtime/mgu.js` lines 367-385). The renderer sends
  `X_STATE` {mode, onScreen, front} (`PROTOCOL.md`). VERIFIED.
- Shutdown: MainApp emits `shutdown` and the kit exits 0 after 200 ms (`IA/kit/runtime/mgu.js` line 709).
  VERIFIED.
- **An unexpected exit is costly.** MainApp's `CorruptAppsHandler` wipes the app's data folder on an
  unexpected exit, and uninstalls the app the second time. Never kill an app process by hand
  (`IA/README.md` §4.3). VERIFIED (maintainer statement).
  - The kit only logs fatal errors (`mgu.js` line 685) but still calls `process.exit(1)` on
    `uncaughtException` (line 127). A safe-boot mode follows two failed starts (`mgu.js` line 718).
  - **Consequence:** keep CINEDRIVE's state that must survive (bookmarks, history, parser config)
    in the **tool's** data dir, not only in the app's data folder. INFERRED.
- Background running: app.json `"autostart"` makes the platform start the app with
  `impl.background` and no screens (`IA/kit/tools/build.py` lines 643-646). VERIFIED. Whether an app
  keeps running (and keeps receiving signals) while another app is in front: the kit's emulator says
  "the app keeps running hidden, as on the car" (`IA/docs/emulator.md`, "The app list"). VERIFIED (doc).
- Resource limits come from `package.json` `oapAppSettings`, generated from app.json `maxDiskUsage`
  (default 20 MiB), `cpuLimit` (60) and `memoryKB` (196608) (`IA/kit/tools/build.py` lines 636-638).
  ML raised `maxDiskUsage` to 32 MiB (`ML/apps/lampa/app.json`). VERIFIED. How strictly they are
  enforced: UNKNOWN.
- Tool services are plain systemd units. `recmgr` lists them in `/etc/recmgr-restartlist.conf`
  (`Whitelist` sections), and **only from the next boot**, hence the Store's "reboot once" request
  after a first install (`ML/runtime/activate.js`; `RT/native/jap-ridetube-d/README.md` "Rules").
  "The lifecycle manager reboots the head unit when a service stops" on this firmware
  (`IA/kit/renderd/README.md`, "Controller gate"). VERIFIED (maintainer statement).

## 7. Vehicle signals and the park gate

- Signals are SOME/IP fields declared in app.json `signals`. MainApp generates the app's ACL from the
  manifest at install, and an app reaches only what it declares (`IA/README.md` §4.3). VERIFIED.
- **Speed:** `de.bmw.infotainment.vehicle.Vehicle2` `statusCarSpeed2`, value
  `speedVehicleCentreOfGravity * 0.015625` km/h, with 65535 meaning invalid
  (`MC/apps/media/parkgate.js` `speed()`; `IA/kit/runtime/parked.js` lines 9-24). It is re-read every
  2 s because a standing car may send no new notification. VERIFIED.
- **Gear / selector:** `de.bmw.infrastructure.VehicleInformation` `statusGearboxDrive.statusActualStageDrive`
  (P = 1 or 'P') and `DataPowerTrain2.statusGearSelectionDrive` (P = 3 or 'P'; 4 = 'NP', "N or P, not
  told apart") (`MC/apps/media/parkgate.js` lines 24-27; `MC/apps/media/app.json`). VERIFIED (code).
  On-car: UNKNOWN (MC does not state it was tested on a car).
- Existing gate policies:
  - MC: parked = fresh speed < 1 km/h **and** P; data older than 10 s means not parked.
  - RT: a speed older than 5 s counts as driving (`RT/README.md` "Settings").
  - ML: 3 km/h threshold; unknown for over 5 s means moving (`ML/docs/DEVELOPMENT.md`).
  - IA's `kit/runtime/parked.js` is **lenient**: no speed counts as parked, for bench use
    (`MC/apps/media/parkgate.js` header). VERIFIED.
- **WARNING:** `MC/apps/media/parkgate.js` at commit `78b3a95` has `return true;` as the first line of
  `isParked()`, marked "TEST OVERRIDE - FORCES "PARKED" ALWAYS … NEVER SHIP". Do **not** copy that file
  as-is. VERIFIED (we read it).

**Recommendation:** use a fail-closed gate. Picture only with a fresh speed < 1-3 km/h, plus P where
the selector signal is available. Unknown or stale data counts as driving. Audio may continue. Make
both speed and selector `_optional` in app.json so that install never fails.

## 8. Audio (platform facts only)

- BMW MediaPlayer over SOME/IP plays **local files only and rejects URLs**. It keeps a file's length as
  it was at open (`MC/README.md`, "How it works" / "Known limits"). RideTube plays `audio.m4a` with
  `playFile` from a root daemon (source 1046 → sink 1024) (`RT/native/jap-ridetube-d/README.md`).
  VERIFIED (on-car, reported, RT).
- PCM path: ALSA/SmartX through the CarLifeMedia source (GENIVI 287 → 1024) and the `mgu_alsa` group
  (`MB/docs/MGU_STORE.md` "0.12.0"; `ML/native/audio_bridge.c`). Not verified through the speakers in ML
  (`ML/README.md`). `libasound.so.2` exists on the unit (`MC/tools/airplay/prebuilt/mgu-airplay`
  imports it). VERIFIED (exists) / UNKNOWN (works for us).
- Which codecs MediaPlayer accepts (AC-3, E-AC-3, DTS are common in torrents): **UNKNOWN**.
- PCM into the MediaSink: media-client's receiver opens `smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`
  through `dlopen` of libasound (`mmc-ro/receiver.c`, the default device; GPL-3.0, read for facts only, nothing
  copied). REPORTED by its author as heard in a car; **UNKNOWN** for us.
- 0.1.7 uses both PCM devices (ADR-0004 revision 5, docs/PLAYER.md §4.3b). Its open questions, all **UNKNOWN** until
  a human runs CAR_TEST_PLAN "0.1.7 звук PCM":
  - whether either device is audible from our player uid; which one the car takes first;
  - the MediaSink lock name `/run/smartx/smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock`
    (**INFERRED** from the CarLife lock name), whether it exists before an open and who owns it;
  - whether the `mgu_alsa` group exists on 23w24, its gid, and that a writer with it as primary group passes SmartX;
  - whether BMW's MediaPlayer playing our silent card on the same MediaSink conflicts with our PCM (detected:
    `device_open -16` or `alsa_write` within 5 s of the card → the card is turned off);
  - whether copying L/R into all 8 MediaSink channels is right (bass, centre) and the cabin latency behind SmartX
    (the compiled-in offset is 0);
  - whether the AudioManager connect of CarLifeMedia 287 needs HMI focus, and the spoofed availability's side effects.
- What the logs will prove: the player's `pcm: open route=.. device=.. ch=.. buffer_ms=.. period_ms=.. lock=.. gid=..`
  line (the device opened, the lock state and gid), `pcm: stats written= … xruns= starves= stalls= snaps= delay_ms=
  drift_ms=` every 10 s (the device consumes in real time), `audioOut failed <reason>` events (why not), the launcher's
  `smartxGid` in `--check` / status.json, and the report's `pcm:` / `pcm try:` / `carlife spoof=` lines. None of these
  says the sound was **audible**: only a human in the car can.

## 9. Hardware video decode (for the player)

- H.264 and VP9 profile 0 decode on the GPU through the unit's Intel Media SDK. 720p30 costs about
  17 % of a core for ytdec and about 55 % of one core system-wide (`RT/native/ytdec/README.md`,
  "Measured on the unit"). VERIFIED (on-car, reported).
- An idle open MSDK session costs about 4 % of a core, so ytdec closes it after 60 s of pause
  (`RT/native/ytdec/README.md`, "Idle"). VERIFIED (on-car, reported).
- **HEVC (H.265), AV1, 10-bit and HDR:** nothing in the references decodes HEVC in hardware on the
  unit. RideTube does not play AV1 or HDR (`RT/README.md`, "Known limits"). MC's AirPlay receiver
  decodes HEVC in **software** (static FFmpeg, `MC/tools/airplay/src/build.sh`), and it is untested on
  a car. **UNKNOWN** whether an MSDK HEVC plugin exists on the unit. Many torrent releases are HEVC,
  so this is a major product risk.
- Demuxing MKV/MP4 from a TorrServer HTTP stream: ytdec only reads Annex-B H.264 plus its own index
  (MGYI). CINEDRIVE needs its own demuxer, for example static libavformat built for glibc 2.27 (as in
  MC's build.sh). INFERRED.

## 10. Store packaging

### 10.1 Source repository manifest: `mgu-repo.json` (schema 1, the Store builds from source)

Fields seen: `schema`; `apps.path` (`apps/*`), `manifest` (`app.json`), `icon` (`icon.png`), `mguHmi`,
`requires`, and `build` {`python`, `args` (`{id}`, `{version}`, `{dir}`), `sdk: "oap-sdk"`, `output`,
`network`, `shared`}; `tools[]` {`id`, `path`, `title`, `description`, `needs`, `optional`,
`uninstallable`, `mguHmi`} (`IA/mgu-repo.json`, `MC/mgu-repo.json`, `ML/mgu-repo.json`). VERIFIED. The
Store builds the app with BMW's `oap-sdk`, which is extracted from an app already on the car. It is
never shipped (`IA/README.md` §3.1; `RT/tools/release.py` docstring). VERIFIED.

### 10.2 Release channel: `catalog.json` (schema 2, GitHub Releases)

`{"schema": 2, "components": [{id, kind: "app"|"tool", title, description, version,
artifact: {name, size, sha256, url}, requires, uninstallable, mguHmi, optional?, icon, iconSha256}]}`.
It is uploaded to a release tagged `catalog`, and the user adds the source as `owner/repo` and picks
"Releases" (`RT/tools/release.py` `main()`; `RT/README.md` "Install"; `ML/release/README.md`). The app
artifact must not contain `node_modules/oap-sdk`. Icons are ≤ 128 KiB (`RT/tools/release.py`).
Published bytes are never replaced (`ML/release/README.md` "Rules"). VERIFIED.

### 10.3 App manifest: `app.json` (IA kit format)

Keys seen: `id, title, description, version, vendor, loggingId (4 chars), iconGlyph, internet,
maxDiskUsage, cpuLimit, memoryKB, mguHmi, autostart, signals{service: {field: "rs"|"r"|"s"|"w",
_methods, _broadcasts, _instances, _optional}}, screens[{name, kind: canvas|menu, title, bar, hmi,
fill, bg, buttons, items, settings}], settings[{key, label, type: choice|bool, default, options, reset}],
config` (`IA/kit/tools/build.py`; `MC/apps/media/app.json`; `RT/apps/jap_ridetube/app.json`;
`ML/apps/lampa/app.json`). VERIFIED.

`_optional` marks a signal the app can live without. INFERRED from its use: each value describes what
is lost.

### 10.4 Tool manifest: `component.json` (mgu-deploy)

Fields seen: `id, kind: "tool", version, title, description, license, mguHmi, optional, uninstallable,
requires{component: minVersion}, internet, uids` (a list, or a path to a file the tool writes),
`files[{path, from, mode}], units[{name, from}], enable[{unit, target}], dropins[{unit, name, from}],
recmgr[], crashNames[], restart[], keepRunning, postInstall[], activate[], deactivate[], check[],
mguProvides` (`IA/kit/renderd/prebuilt/component.json`, `IA/kit/renderd/inputgate/tool/component.json`,
`RT/native/jap-ridetube-d/component.json`, `RT/native/mgu-render-id7-touch/component.json`,
`MC/tools/airplay/component.json`, `ML/release/build.py` `component_metadata`,
`README.mgu-render.md` "mguProvides: renderer"). VERIFIED that the fields are used. Exact semantics
come from mgu-deploy, which we do not have. Notes:

- **Own service uid and internet.** `"internet": true` with `"uids"` makes the deploy tool register
  the uids with `mgu-uplink` (`/var/opt/mgu-uplink/uids.d/<tool>`). The uplink lets out **only listed
  uids, never root** (`RT/native/jap-ridetube-d/README.md`, "Internet: the fetch uid"). ML uses a
  fixed uid 3917 (`ML/src/shared/identity.json`) with collision checks against `/etc/passwd` and
  `uids.d` (`ML/runtime/setup.js`). RT picks a free uid above MainApp's ranges at run time and writes
  it to `state/internet-uids`. VERIFIED.
  - **Consequence:** every process of ours that talks to the user's parsers or TorrServer, or to TMDB,
    must run under a registered non-root uid. INFERRED.
  - **No system resolver through the uplink (found in the first car test of 0.1.1).** mgu-uplink
    routes the registered uids but does not provide name resolution: the unit's `/etc/resolv.conf`
    (reportedly `127.0.0.1`) does not answer internet names. Allowed processes must resolve names
    themselves through the `dns` servers in `/run/mgu-uplink/lease.json` (mgu-store
    `native/mgu-uplink/README.md`; the file is `0644` in a `0755` folder, present only while online,
    rewritten on every Wi-Fi or hotspot change, `dns` entries `ip` or `ip:port`). Only IPv4 leaves
    through the uplink (nft allows `nfproto ipv4`). Peers do this on Node 8 in real cars: RideTube
    `uplinkLookup` (`native/jap-ridetube-d/ytd.js`), mgu-media-client `apps/media/dns.js`,
    mgu-updater `fetch.js` `lookupVia`. CINEDRIVE: Core `packages/networking/uplink_dns.js` and the
    player `native/player/src/dns.c` (ADR-0027). Symptom in 0.1.1: TorrServer by IP address worked,
    TMDB and parsers by host name showed «Сервер недоступен».
    **Car status:** the root cause is INFERRED from the README and the symptom; CINEDRIVE has not
    measured the lease or the resolver on a car, and the 0.1.2 fix is UNVERIFIED ON CAR. Also
    unverified: that uids 3941 and 3942 can read the lease file and send UDP to its DNS servers.
    **Car follow-up with 0.1.2 (human report, one unit):** Core found **no** mgu-uplink lease file, and
    host names resolved through the system DNS (one earlier ETIMEOUT). So the explanation above was **not
    confirmed** for this car, and **why 0.1.1 failed is UNKNOWN**. Whether the file exists only while the
    uplink is online, or is somewhere else, or is unreadable for uids 3941/3942, is UNKNOWN.
    **https TorrServer (owner-confirmed on the car, human report):** the owner's TorrServer address is
    `https`. `cinedrive-playerd` speaks only plain http, so 0.1.3 relays https through Core on loopback
    (ADR-0029); this is desk-tested only and **UNVERIFIED ON CAR**.
  - **UNKNOWN:** whether the uplink is needed at all when the car is on the user's home Wi-Fi via the
    Store's uplink, versus a LAN-only TorrServer. The head unit has **no internet route of its own**;
    BMW traffic goes through the TCB (`IA/README.md` §4.7).
- Tool files land in `/var/opt/<tool>/current/` (`IA/kit/renderd/prebuilt/idrive7-renderd.service`
  `ExecStart`; `ML/units/*.service`). INFERRED from `enginePrefix .../versions/` in
  `ML/src/shared/identity.json`: earlier versions are kept in `/var/opt/<tool>/versions/`.
- `keepRunning: true` means an update does not stop the running daemon
  (`README.mgu-render.md`, "Install, files, units"). VERIFIED. mgu-deploy adds `LimitCORE=1` to every
  tool unit (`RT/.../systemd/jap-ridetube-d.service` comment). VERIFIED.

### 10.5 Install, update, rollback, persistence

- Install order follows `requires`. The Store installs dependencies automatically and may ask for a
  head-unit reboot (recmgr) (`ML/README.md` "Install"; `MB/docs/MGU_STORE.md`). VERIFIED.
- Rollback: "A bad update can be undone in the Store while the previous version is kept"
  (`RT/README.md`, "Uninstall"). mgu-deploy snapshots the files and unit configuration it touches. An
  actual restore was **not yet tested** in MB (`MB/docs/HEADUNIT_READINESS.md`). VERIFIED (claims);
  rollback behaviour itself UNKNOWN for us.
- Persistence:
  - The app's data folder (`oap_<uid>/data`, the app's cwd, `IA/kit/runtime/mgu.js` lines 37-40)
    survives reinstalls of the same app but not IA's `restore` (`IA/README.md` §3.4), and is wiped by
    CorruptAppsHandler (section 6).
  - Tool data dirs such as `/var/opt/mgu-lampa/data` (`ML/units/mgu-lampa-backend.service`
    `HOME=`) and `/var/opt/jap-ridetube-d/{cache,state,log}` (RT unit `ExecStartPre`) are under
    `/var/opt`, which units mount with `RequiresMountsFor=/var/opt` and order after
    `persistency-fs.target`. VERIFIED (unit files).
  - Whether uninstalling a tool deletes its data dir: UNKNOWN.

## 11. Emulators and test tools

| Tool | What | Video op? | Source |
|---|---|---|---|
| IA `kit/tools/emu.js` + `kit/emu/` | the real `gfx.c` compiled to WebAssembly, WebGL 2 in the browser; stubbed head unit (`hu-stub.js`); touch, controller keys, signals panel | **No**: "No video frames" (`IA/docs/emulator.md` "Limits"); `MI_VIDEO` is ignored and "op 19 draws nothing" (`IA/kit/emu/wasm/emu_gfx.c` line 190; `kit/emu/wasm/README.md` line 52) | VERIFIED |
| MC `kit/tools/emu.js` | IA's emulator; parses VIDEO / DROP_VIDEO as resources only | No real frames (lines 197, 340-341) | VERIFIED |
| ML `dev/emu.js` (ours) | IA's emulator + fake backend, keys, speed signal | No video | VERIFIED (`grep` found no video handling) |
| `mgu-renderd --replay FILE --out F.pam [--raw]` | offscreen replay of a recorded stream in Docker (Mesa) | `make test` reads `/dev/shm` frame files in `test/test_video.c` | VERIFIED (`IA/kit/renderd/README.md` "Test without a car"; `README.mgu-render.md` "Build and test") |
| `kit/tools/preview.js` | PNGs of an app's screens | n/a | VERIFIED |

**Recommendation:** extend our emulator so it reads an MGVF file and draws op 19, then test the MGVF
writer against `IA/kit/renderd/test/test_video.c` semantics. This is new work: nobody has it today.

## 12. Storage options

- **Node 8 has no built-in SQLite**, and no reference ships an SQLite native module for the car.
  We found no evidence of `libsqlite3` or a `sqlite3` CLI on the unit (searches of IA, MC, RT, MB and
  IterioDev only found desktop tooling: `IA/kit/tools/import_diagnostic_ru.py`). UNKNOWN on the unit.
- What the references actually use:
  - atomic JSON files at mode 0600: `ML` `lampa-state.json` via `lampa_store.js`
    (`ML/docs/DEVELOPMENT.md`); RT `state/account.json`, `positions.json`; MB has bounded JSON with a
    256 KiB budget for history and bookmarks (`MB/docs/HEADUNIT_READINESS.md`).
  - packed read-only data: `IA/kit/runtime/pack.js`.
- Options for bookmarks and history (Lampa-like scale: thousands of rows):
  1. Append-only JSON-lines log plus periodic compaction, with atomic rename. Works on Node 8 with no
     dependencies. **Recommended.**
  2. `node:sqlite` on `jap-node22` 22.23.4: INFERRED available. Node 22 ships `node:sqlite` as
     experimental, and whether 22.23.4 needs a flag must be checked. This adds a dependency on a
     third-party runtime.
  3. Python `sqlite3` in mgu-python: UNKNOWN whether the module was built in.
  4. A self-built SQLite N-API addon (N-API 3/4 works on the car: MB). More build and audit work.

## 13. Recommended decisions

1. **Split: app plus tool.** The OAP app (Node 8, kit-style) does UI, input, the park gate and
   drawing through mgu-render/1 in layer mode. A Store tool `cinedrive-d` (root launcher plus a
   non-root internet uid registered via `internet`/`uids`) handles parser and TorrServer HTTP, TMDB,
   JPEG decode, storage and the player. This follows ML and RT. INFERRED best fit.
2. **Video path:** a native player (C/C++, glibc ≤ 2.27) that demuxes (static libavformat), decodes
   H.264/VP9 with MSDK (as ytdec), and writes MGVF to `/dev/shm/mgu-video-cinedrive` owned by
   `nobody`, running with `SupplementaryGroups=video`. The app draws op 19. Fall back to a clear
   "codec not supported" message for HEVC/AV1 until HEVC is proven.
3. **Audio:** first spike BMW MediaPlayer `playFile` on a local, growing file versus the PCM bridge.
   Both have open on-car questions (section 8).
4. **Requires:** `mgu-render ≥ 0.6.11` (better: pin to what we test, ≥ 0.6.21), `mgu-deploy` (the
   tested version), `mgu-inputgate` optional, and `mgu-render-id7-touch` optional. Avoid
   `jap-node22` unless SQLite or modern TLS forces it.
5. **No preset sources:** nothing in the platform requires shipping URLs or keys. Parser and
   TorrServer URLs are user input, stored in the tool's 0600 state.
6. **Before coding, verify on the target car** (read-only commands): `node --version`;
   `node -p process.versions.openssl`; `ls /usr/lib/mediasdk/`; `ls -l /dev/dri`;
   `cat /var/opt/mgu-render/current/*.conf` (or `systemctl cat mgu-render`);
   `ls /usr/lib | grep -i sqlite`; the os-release `VERSION`; and what App Privacy 1.7.2 is.

## 14. Evidence summary: proven on a real car / documented only / unknown

"Proven on a car" means a reference **reports** it was observed on a real car. It is never our own
measurement.

| Capability | Proven on a real car (reported) | Documented only (code/docs, emulator, VM) | Unknown |
|---|---|---|---|
| x86-64 Apollo Lake, Linux 4.14, glibc 2.27 | yes: binaries built for 2.27 run (RT ytdec, MB addons) | | |
| System Node 8.16.2 + N-API addons | yes: MB on one unit (`HEADUNIT_READINESS.md`) | 8.9.4 on 2019 units (HX CI) | the target firmware `P18_23w24.2` |
| Shipping Node 22 as a Store tool | yes: RT (`jap-node22`) on an X5, `P18_23w44.2-1-3` | | |
| Shipping a private engine with its own libs (Chromium) | partly: ML/MB report lampa.mx shown and Wi-Fi in a car | | |
| mgu-render layer mode, draw ops, glyph atlases | yes: IA/RT apps; RT atlas-limit fix "on the car" | | |
| Cyrillic text | | RT ships Cyrillic atlases and Русский; ML UI is Russian | an explicit on-car Cyrillic report |
| IMAGE pictures (posters) on the car | yes: RT thumbnails; ML page frames | | per-app 32 MiB behaviour under pressure |
| `/dev/shm` MGVF video + op 19 (layer mode) | yes: RT, decoded on the GPU into the video layer, on an X5 | MC `shmvideo.js` (the MC README advises "Compatible" mode if it stays black) | 0.6.21-specific changes |
| HW decode H.264 / VP9 via MSDK | yes: RT ytdec measurements (2026-11-02, 2026-11-24) | | **HEVC / AV1 / 10-bit** |
| Embed (in-page) placement | | IA/mgu-render docs, emulator, VM | yes: all embed rows unticked |
| Touch CLAIM / TOUCH | yes: RT and ML use touch in the car | finger PDU details on the checklist | |
| Controller via FrontCCU signal | yes: RT and IA apps | | |
| Controller GRAB via mgu-inputgate | yes: IA CHANGELOG (knob re-centre bug seen on a car) | | |
| Long press = back encoding | | ML implementation | yes (ML lists it as unverified) |
| Speed signal `statusCarSpeed2` | yes: RT parked check on a car | ML marks it unverified for its app | |
| Gear / selector signals | | MC `parkgate.js` | yes |
| BMW MediaPlayer `playFile` audio | yes: RT (log reports from cars) | MC | codecs (AC-3/DTS) |
| PCM via SmartX / CarLifeMedia | | MB/ML audio bridge | yes: speakers unverified |
| PCM via SmartX / MediaSink (8 ch) | | MC receiver (reported heard by its author) | yes: everything for our app (0.1.7) |
| Store schema-1 build and schema-2 Releases catalog | yes: RT, ML installed from Store | | |
| Tool with own uid + `internet`/`uids` via mgu-uplink | yes: RT fetch uid; ML/MB backend uid | | behaviour with App Privacy 1.7.2 |
| recmgr: reboot needed after first tool install | yes: ML/MB Store reboot request | | |
| Store rollback to the previous version | | RT README claim; mgu-deploy snapshots (MB) | yes: no tested restore |
| App data wiped on unexpected exit (CorruptAppsHandler) | yes (IA maintainer statement from a running unit) | | |
| Emulator with video op | | | none exists (IA/MC/ML emulators draw nothing for op 19) |
| SQLite on the unit | | | yes (no evidence either way) |
| App Privacy 1.7.2 effect | | | yes |
