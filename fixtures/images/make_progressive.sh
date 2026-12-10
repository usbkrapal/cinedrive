#!/bin/sh
# SPDX-License-Identifier: MIT
# Makes the progressive JPEG FIXTUREs in this folder (synthetic pictures only, nothing downloaded).
# Needs libjpeg-turbo's cjpeg and jpegtran (made with 3.2.1 on macOS). Run from the repository root:
#   sh fixtures/images/make_progressive.sh
# fixture_prog_*_base.jpg / *_prog.jpg pairs: jpegtran converts losslessly, so both carry the same DCT
# coefficients and must decode to the same pixels. No temporary files: the picture is piped to cjpeg.
set -eu
out=fixtures/images
pic() { node packages/images/test/fixture_picture.js "$1" "$2"; }

pic 161 121 | cjpeg -quality 90 -optimize > $out/fixture_prog_420_base.jpg
jpegtran -progressive $out/fixture_prog_420_base.jpg > $out/fixture_prog_420_prog.jpg
pic 161 121 | cjpeg -quality 95 -sample 1x1 -optimize > $out/fixture_prog_444r_base.jpg
jpegtran -progressive -restart 3B $out/fixture_prog_444r_base.jpg > $out/fixture_prog_444r_prog.jpg
pic 161 121 | cjpeg -quality 90 -grayscale -optimize > $out/fixture_prog_gray_base.jpg
jpegtran -progressive $out/fixture_prog_gray_base.jpg > $out/fixture_prog_gray_prog.jpg
pic 161 121 | cjpeg -quality 92 -sample 2x1 -optimize > $out/fixture_prog_422s_base.jpg
# deeper successive approximation than the default script (make_progressive.scans)
jpegtran -scans $out/make_progressive.scans $out/fixture_prog_422s_base.jpg > $out/fixture_prog_422s_prog.jpg
jpegtran -progressive $out/fixture_small_97x61.jpg > $out/fixture_small_97x61_prog.jpg

pic 500 750 | cjpeg -quality 85 -progressive > $out/fixture_prog_poster_500x750.jpg
pic 1280 720 | cjpeg -quality 85 -progressive > $out/fixture_prog_backdrop_1280x720.jpg
