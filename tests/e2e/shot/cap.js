// SPDX-License-Identifier: MIT
'use strict';
// Page script for the emulator page (dev/emu_patches/video/video_page.js hook): the screen as shown (#cdvideo
// under the WebGL #screen) as a PNG data URL, read inside requestAnimationFrame, retried until the centre
// pixel is not black (the WebGL picture is empty between frames). Used by tests/e2e/shot/shot.sh.
(async () => {
  const V = window.cinedriveVideo;
  if (!V) return 'NOHOOK';
  for (let i = 0; i < 60; i++) {
    await new Promise(r => requestAnimationFrame(r));
    const c = V.composite();
    const p = c.getContext('2d').getImageData(960, 360, 1, 1).data;
    if (p[0] + p[1] + p[2] > 0) return c.toDataURL('image/png');
    await new Promise(r => setTimeout(r, 100));
  }
  return 'EMPTY';
})()
