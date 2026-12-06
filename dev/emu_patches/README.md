# dev/emu_patches: development-only kit emulator patches

`dev/emu.js` copies the pinned kit (`.kit/kit`) to `.dev/kit`, applies its two built-in patches
(touch claim before the HMI back column, long press), and then loads every `*.js` file in this
folder in file-name order. Files starting with `_` or `.` are ignored.

Each module exports:

```js
// SPDX-License-Identifier: MIT
'use strict';
const { applyPatch } = require('../lib/kit_patch');

module.exports = {
    /**
     * @param {string} stagedKitDir  absolute path of .dev/kit (a fresh copy of .kit/kit)
     * @param {{root: string, devDir: string, app: string}} info
     */
    apply(stagedKitDir, info) {
        applyPatch(stagedKitDir, {
            file: 'tools/emu.js',
            what: 'short description',
            original: 'exact text that occurs once',
            patched: 'replacement text'
        });
        // or copy extra files into stagedKitDir (for example kit/emu/web additions)
    }
};
```

Rules:

- The kit copy is rebuilt whenever the kit commit, the built-in patches or any file here changes
  (stamp in `.dev/KIT_STAMP`), so `apply` always starts from a clean kit. It does not need to be
  idempotent, but `applyPatch` is, and it refuses a file that matches neither form.
- These patches are development tools only. They never ship in the app or in a release.
- Do not patch or copy GPL-3.0 code (`kit/renderd`, its docs, `kit/emu/web/gfx` sources) into MIT
  files; a patch to GPL emulator code stays GPL and lives in its own clearly marked file
  (LICENSE_AUDIT class C, ARCHITECTURE §10.2).
- Node 8 syntax (the CI syntax gate scans `dev/`). SPDX header in every file.

## Modules here

| Module | What |
|---|---|
| `20_video.js` | VIDEO (13), DROP_VIDEO (14) and op 19: the newest MGVF frame drawn at the op 19 rect under the app's WebGL canvas. Logic in `video/` (see `video/README.md`); demo: `node dev/emu_video_demo/run.js` |

Support files in subfolders (like `video/`) are not hashed into `.dev/KIT_STAMP`. `20_video.js`
therefore only patches hooks into the kit and loads `video/*.js` from the repo at run time (restart
the emulator / reload the page after editing them; no re-staging needed).
