<!-- SPDX-License-Identifier: MIT -->
# Intel Media SDK 1.x API headers (subset), MIT

- Licence: MIT, "Copyright (c) 2007-2019 Intel Corporation" ([LICENSE](LICENSE), kept verbatim).
- Class **A** in [docs/LICENSE_AUDIT.md](../../../../docs/LICENSE_AUDIT.md) §5.1 ("Intel MSDK headers
  (MIT, as found in RideTube `native/ytdec/abi/include/mfx`)").
- Copied **verbatim, unmodified** on 2026-12-06 from RideTube
  (https://github.com/JustAnotherPU/ridetube) commit `cad4a9b48996f5770949e2a9d8802cb42cea880a`,
  path `native/ytdec/abi/include/mfx/`. Only these MIT files were copied; nothing from RideTube's
  GPL-3.0 decoder sources (`decoder_msdk.*`) was read for or copied into CINEDRIVE.
- SHA-256 at copy time:

| File | SHA-256 |
|---|---|
| LICENSE | 625f7b0d334f2ecdfbdcce35f0032e6565af84ee4a079fd8b9b58215972000a6 |
| mfxdefs.h | 065ed4e7db865268af28a79521dd901c307529e2abde33db8dfe42662c5a7a2a |
| mfxplugin.h | c0ef6c03652999cc22b5a0645cb9796c465c3768a53ea2925afc63f5377674c2 |
| mfxstructures.h | 6ee8b2ce9ccd17aacc8f38756e2f88554ed88814fe233b47c12bc89657af96ff |
| mfxvideo.h | ecfadb1a03fa712b7f7db1e3b9f896afc7b52faa3d02e27c399c3247c8950aa9 |

Used by `src/msdk.c` (our own MIT decode loop, ADR-0003). The few declarations the subset lacks
(`MFXVideoDECODE_Query`, `MFXVideoDECODE_Reset`, the HEVC codec id and the HEVC hardware plugin UID)
are written in `src/msdk.c` from Intel's public API values, not copied. No library is linked: the
unit's `libmfxhw64.so`, `libva.so.1` and `libva-drm.so.1` are `dlopen`ed at run time and never
shipped. Upstream to prefer when refreshing: Intel's MediaSDK `api/include` (MIT).
