# Third-party notices

CINEDRIVE's own code is MIT licensed (see `LICENSE`). Code copied or adapted from other projects
keeps its original copyright and licence; the licence texts are in `licenses/`. The MIT grant does
not relicense fonts, libraries or the BMW SDK. Rules for adding entries: `docs/LICENSE_AUDIT.md` §5.2.

This file lists only what is actually in the repository or fetched by its tools today. Update it in
the same change that copies anything.

## mgu-lampa (our earlier project) — MIT

Copyright (c) 2026 mgu-lampa contributors. Full text: `licenses/mgu-lampa-MIT.txt`.
Source: https://github.com/usbkrapal/mgu-lampa, commit `4581dba25b7c22f5aac305ebc5d9297b590f6400`.

Copied or adapted (each file says so in its header):

- `test/run.js` (modified: test discovery), `test/lib/node8_scan.js` (modified: BigInt, top-level
  await), `test/lib/tmp.js` (from `test/lib/runtime_tmp.js`, modified), `test/syntax_node8.test.js`
  (modified: directories);
- `tools/fetch_kit.py` (modified: no shutdown patch), `tools/make_icon.js` (modified: glyph, colour);
- `dev/emu.js` (modified: flat app bundle, patch hook), `dev/lib/kit_patch.js` (from `dev/emu.js`),
  `dev/oap-sdk-stub/` (verbatim apart from comments);
- `packages/ui/rotary.js` (from `src/frontend/rotary.js`, verbatim apart from the header);
- `native/peer_uid/peer_uid.c` (from `native/peer_uid.c`, copied; shipped in the tool as
  `peer_uid.node`), `native/launcher/cinedrive_launch.c` (from `native/backend_launch.c`, modified:
  CINEDRIVE identity and children; shipped as `bin/cinedrive-launch`);
- `services/supervisor/activate.js` (from `runtime/activate.js`, modified), `services/supervisor/check.js`
  (from `runtime/check.js`, modified), `services/supervisor/check.sh` (from `check.sh`, modified),
  `services/supervisor/identity.js` (from `runtime/identity.js`, modified), `services/supervisor/setup.js`
  (uids.txt parsing, passwd / mgu-uplink checks, readOwned/writeRoot adapted from `runtime/setup.js`);
- `tools/build_store.py` (modified), `tools/gen_paths.js` (modified), `release/build.py` (modified),
  `release/native_build.py` (modified), `release/publish.py` (modified), `.github/workflows/release.yml`
  (modified);
- `test/lib/untar.js` (from `test/release_component.test.js`, modified);
- `native/player/src/pcm.c` (`cd_pcm_lock_check` from `native/audio_bridge.c` `check_lock`, modified:
  the STRICT / ADOPT rules; `cd_pcm_device_name_ok` follows its `device_name` rule).

Checked by `test/static_guard.test.js`: every file whose header says it was copied, adapted or derived
from mgu-lampa or MGU Browser is named here.

mgu-lampa itself carries MIT code from MGU Browser (next section); the notice travels with it.

## MGU Browser (pllanaio/mgu-browser) — MIT

Copyright (c) 2026 Leon Pllana and contributors. Full text: `licenses/mgu-browser-MIT.txt`.
Upstream commit `fe5398a284e701a14a2cc2e13217e3c1a5467ee3` (v0.16.1).

- `tools/fetch_kit.py` adapts the kit download and verification logic of MGU Browser's
  `tools/build_store.py` (through mgu-lampa).
- The development-only emulator patch "touch claim before the HMI back column" in `dev/emu.js` is
  ported from MGU Browser's `dev/prepare.py` (through mgu-lampa).
- Through mgu-lampa (derived files, all modified): `native/launcher/cinedrive_launch.c` (MGU Browser
  `native/backend_launch.c`), `native/player/src/pcm.c` (`cd_pcm_lock_check` from mgu-lampa
  `native/audio_bridge.c` `check_lock`, Copyright (c) 2026 Leon Pllana), `tools/build_store.py` (MGU Browser `tools/build_store.py`),
  `release/build.py`, `release/native_build.py`, `release/publish.py`, and the supervisor hooks
  `services/supervisor/activate.js`, `identity.js`, `setup.js` (MGU Browser release and runtime
  scripts); `packages/ui/rotary.js` follows the counter maths of MGU Browser
  `src/browser_controller.js`.

## idrive7-apps app kit (cauliflowermossgrape/idrive7-apps) — MIT, fetched, not committed

Copyright (c) 2026 cauliflowermossgrape; Copyright (c) 2026 小白151 (GitHub: JackieZ123430), Chinese
translation. Full text: `licenses/idrive7-apps-MIT.txt`.

`tools/fetch_kit.py` downloads commit `9b5e9cf8a49399939d51d3458fb29b6a3cec8346` and verifies the
archive SHA-256 `153634148de77dfa88b21a3c7d9c1afd6d27ad528f932f79f98666e02dfeb150` (ADR-0010). Only
`kit/` and `LICENSE` are extracted into `.kit/` (git-ignored). The kit build (`kit/tools/build.py`)
puts the kit runtime (`kit/runtime/`, MIT) into the built app, so the app ships with this notice.

Parts of the fetched kit that are **not** MIT:

- `kit/renderd/` (mgu-render) is GPL-3.0-or-later with MIT parts (its own `LICENSE` files). Class C/D
  in `docs/LICENSE_AUDIT.md`: run as a separate program, read for protocol facts only. Not shipped.
- The emulator page's draw engine (`kit/emu/web/gfx/`, built from `kit/renderd/src/gfx.c`) is used
  only as a local development tool by `dev/emu.js`; it is never shipped.
- **Kit fonts (`kit/runtime/fonts/`) ARE shipped** inside the app package (`javascript/kit/fonts/`):
  the `label`, `bold`, `light`, `num` and `gear` atlases name `Ubuntu[wdth,wght].ttf` as their source
  (Ubuntu Font Licence 1.0, full text in `licenses/Ubuntu-UFL-1.0.txt`, which ships with the app); the
  kit runtime draws its credit line with `label`. `cjk` is Noto Sans SC (SIL OFL 1.1,
  `OFL-NotoSansSC.txt`, shipped next to the atlas). CINEDRIVE's own screens use the Inter atlases.

## FFmpeg 5.1.11 (libavformat, libavcodec, libavutil, libswscale, libswresample) — LGPL-2.1-or-later, linked statically into `cinedrive-playerd`

Copyright (c) the FFmpeg developers. Full licence text: `licenses/FFmpeg-LGPL-2.1.txt` (GNU Lesser
General Public License, version 2.1; FFmpeg allows "version 2.1 or later"). Project: https://ffmpeg.org.

The release player `cinedrive-playerd` (in the tool package as `bin/cinedrive-playerd`) contains an
unmodified FFmpeg 5.1.11 subset built **without** `--enable-gpl`, `--enable-version3` or
`--enable-nonfree` (no GPL components, no external codec libraries). Source, build and relinking:

- Source tarball (unmodified, as built): https://ffmpeg.org/releases/ffmpeg-5.1.11.tar.xz, SHA-256
  `e64f1d22416723f672da97db6f962d04e778f1826e46992d7ae10314d09ec999` (pinned in
  `native/player/release/ffmpeg.lock`; detached signature checked against FFmpeg release key
  `FCF986EA15E6E293A5644F10B4322F04D67658D8`). The same tarball is also a release asset
  (`ffmpeg-5.1.11.tar.xz`).
- Configure line (`native/player/release/ffmpeg_configure.sh`, release asset
  `ffmpeg-5.1.11-CONFIGURE_LINE.txt`):
  `--prefix=/opt/ffmpeg --enable-static --disable-shared --enable-pic --disable-everything
  --disable-autodetect --disable-programs --disable-doc --disable-network --disable-debug
  --disable-avdevice --disable-avfilter --disable-postproc --enable-avformat --enable-avcodec
  --enable-avutil --enable-swscale --enable-swresample --enable-demuxer='matroska,mov,mpegts'
  --enable-parser='h264,hevc,aac,ac3,dca,mlp,mpegaudio,opus,vorbis,flac' --enable-decoder='h264,hevc'
  --enable-decoder='ac3,eac3,dca,truehd,mp3float,mp2float,opus,vorbis,flac,aac'
  --enable-decoder='pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_u8,pcm_bluray'
  --enable-encoder=aac --enable-bsf='h264_mp4toannexb,hevc_mp4toannexb,aac_adtstoasc'
  --extra-cflags='-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2'`
- Relinking (LGPL-2.1 section 6): every release publishes `cinedrive-playerd-objects.tar` (our object
  files), `cinedrive-playerd-BUILDINFO.txt` (toolchain, compile and link lines) and
  `cinedrive-playerd-SHA256SUMS` next to the binary. Build FFmpeg from the tarball with the configure
  line, unpack the objects and run the link line from BUILDINFO with your own `libav*.a`
  (docs/PLAYER.md §11). The user may replace FFmpeg this way.
- CINEDRIVE's own player code is MIT and does not copy FFmpeg code; it only calls its public API.
- Since 0.1.6 (ADR-0033) the subset also holds FFmpeg's audio decoders for AC-3, E-AC-3, DTS (core), TrueHD, MP3, MP2,
  Opus, Vorbis, FLAC, AAC and PCM, FFmpeg's native AAC encoder (the only encoder) and libswresample, all
  LGPL-2.1-or-later parts of the same tarball. Not included: libfdk-aac or any other external library, GPL, nonfree or
  version3 parts, network protocols, muxers. Patents: these licences grant no patent rights; the codec patent position
  is recorded in ADR-0033 (owner's decision, not legal advice).

## Intel Media SDK API headers (subset) — MIT, vendored

Copyright (c) 2007-2019 Intel Corporation. Full text: `licenses/Intel-MSDK-MIT.txt`.
`native/player/third_party/mfx/` holds `mfxdefs.h`, `mfxplugin.h`, `mfxstructures.h`, `mfxvideo.h`
verbatim (hashes in its `README.md`), copied from RideTube's (GPL-3.0, not used) `native/ytdec/abi/include/mfx/`
at commit `cad4a9b48996f5770949e2a9d8802cb42cea880a`; only the MIT headers were taken. They are
compiled into `cinedrive-playerd` as declarations. No Intel library is linked or shipped: the unit's
own `libmfxhw64.so`, `libva.so.1` and `libva-drm.so.1` are loaded at run time.

## Inter (rsms/inter) — SIL Open Font License 1.1

Copyright (c) 2016-2020 The Inter Project Authors (https://github.com/rsms/inter). Full text:
`licenses/Inter-OFL.txt` (also `assets/fonts/inter/OFL.txt`).

`assets/fonts/inter/Inter-V.ttf` is the font source; `tools/bake_fonts.js` bakes it into the glyph
atlases the UI draws with (the atlases are derived from the font, the font is not renamed or sold
separately). The OFL applies to the font and to the atlases derived from it. The origin of the
`Inter-V.ttf` file (a pinned upstream release) is not yet verified (TASKS U-5a).

## Not included

- BMW's `oap-sdk` is never included; `dev/oap-sdk-stub/` is our own stub with no BMW code.
- No content, content sources, server addresses, API keys or credentials are included.
