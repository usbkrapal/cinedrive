<!-- SPDX-License-Identifier: MIT -->
# Image fixtures (FIXTURE, synthetic)

Synthetic pictures for the Core image decoder tests (`packages/images/test`). Nothing here is a
real poster or a picture taken from TMDB or any other service.

- `fixture_small_97x61.jpg`, `fixture_poster_300x450.jpg`: a generated gradient with rings (made by
  a small Node script with `packages/ui/png_codec.js`), converted to baseline JPEG (4:2:0) with
  macOS `sips` (quality 95 and 85) on the developer laptop.
- `fixture_small_97x61.ref.png`: the same JPEG decoded by macOS ImageIO (`sips -s format png`), the
  independent reference our decoder is compared with (PSNR).
- `fixture_prog_*.jpg`, `fixture_small_97x61_prog.jpg` (0.1.6): progressive JPEGs made by
  `make_progressive.sh` with libjpeg-turbo's `cjpeg` / `jpegtran` (3.2.1, macOS) from the synthetic
  picture of `packages/images/test/fixture_picture.js`. `*_base.jpg` / `*_prog.jpg` pairs are lossless
  `jpegtran` conversions of each other (same DCT coefficients): 4:2:0, 4:4:4 with a restart interval
  of 3 blocks, greyscale, and 4:2:2 with the deeper scan script `make_progressive.scans`.
  `fixture_small_97x61_prog.jpg` is the sips picture above made progressive, so the ImageIO reference
  applies to it too. `fixture_prog_poster_500x750.jpg` and `fixture_prog_backdrop_1280x720.jpg`:
  `cjpeg -progressive -quality 85` (libjpeg-turbo's default progressive script, with successive
  approximation), the sizes of a TMDB w500 poster and a w1280 backdrop.
Other test images (grayscale, 4:4:4, restart intervals, PNG colour types, corrupt and hostile files)
are generated inside the tests by `packages/images/test/fake_jpeg_encoder.js` and `png_codec.js`.
