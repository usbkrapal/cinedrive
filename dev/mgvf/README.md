# dev/mgvf: MGVF tools (development only)

MGVF is the `/dev/shm/mgu-video-<name>` I420 frame file mgu-render reads for op 19
(docs/MGU_COMPATIBILITY.md §4.5). These tools run on a laptop; the player's real writer is C
(`native/playerd`, TASKS.md P-1).

| File | What |
|---|---|
| `mgvf.js` | header parse/validate/encode, name and path rules, `/dev/shm` → host dir mapping, VIDEO/DROP_VIDEO messages, `Writer` (slot/seq order), `readNewest` (renderer-style read) |
| `yuv.js` | BT.601/BT.709, limited/full YCbCr ↔ RGB; `i420ToRgba` (also loaded by the emulator page) |
| `pattern.js` | synthetic test pattern: 75 % bars, castellations, PLUGE row, moving box, frame counter (decimal and as 32 machine-readable bit blocks) |
| `fake_writer.js` | FAKE video source: writes the pattern at N fps |
| `cli.js` | `info`, `dump` (PPM), `counter`, `path` |

```sh
node dev/mgvf/fake_writer.js [--name cinedrive] [--size 1280x720] [--fps 30] [--slots 3] \
     [--matrix bt709|bt601] [--range limited|full] [--frames N]
node dev/mgvf/cli.js info .dev/shm/mgu-video-cinedrive
node dev/mgvf/cli.js dump .dev/shm/mgu-video-cinedrive /tmp/frame.ppm
```

Writer protocol (`mgvf.js` `Writer`; a C writer should do the same): start with seq 0 and
slot = nslot-1; per frame fill slot (slot+1)%nslot, write the slot word, then seq+1. A new size
(`reconfigure`): set the version word to 0 first (readers reject the header and keep their last
frame), resize, write the frame into slot 0, then write the whole new header (version 1, seq+1).

Host directory for `/dev/shm`: `$CINEDRIVE_SHM_DIR`, else `<repo>/.dev/shm` (macOS has no `/dev/shm`).
Tests: `test/emulator/*.test.js` (Node 8 compatible, in `npm test`).
