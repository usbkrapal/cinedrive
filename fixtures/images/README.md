<!-- SPDX-License-Identifier: MIT -->
# Image fixtures (FIXTURE, synthetic)

Synthetic pictures for the Core image decoder tests (`packages/images/test`). Nothing here is a
real poster or a picture taken from TMDB or any other service.

- `fixture_small_97x61.jpg`, `fixture_poster_300x450.jpg`: a generated gradient with rings (made by
  a small Node script with `packages/ui/png_codec.js`), converted to baseline JPEG (4:2:0) with
  macOS `sips` (quality 95 and 85) on the developer laptop.
- `fixture_small_97x61.ref.png`: the same JPEG decoded by macOS ImageIO (`sips -s format png`), the
  independent reference our decoder is compared with (PSNR).
Other test images (grayscale, 4:4:4, restart intervals, PNG colour types, corrupt and hostile files)
are generated inside the tests by `packages/images/test/fake_jpeg_encoder.js` and `png_codec.js`.
