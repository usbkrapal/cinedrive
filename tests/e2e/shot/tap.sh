#!/bin/sh
# SPDX-License-Identifier: MIT
# A touch on the emulator screen at renderer coordinates (1920x720) through agent-browser's mouse (the
# emulator maps mouse to touch). Laptop dev tool.   sh tests/e2e/shot/tap.sh X Y [WAIT_MS]
set -eu
R=$(agent-browser eval "(function(){var r=document.getElementById('screen').getBoundingClientRect();return [r.left,r.top,r.width/1920].join(',')})()" | tr -d '"')
X=$(node -e "const r='$R'.split(',').map(Number);console.log((r[0]+$1*r[2]).toFixed(1))")
Y=$(node -e "const r='$R'.split(',').map(Number);console.log((r[1]+$2*r[2]).toFixed(1))")
agent-browser mouse move "$X" "$Y" >/dev/null
agent-browser mouse down >/dev/null
agent-browser wait 80 >/dev/null
agent-browser mouse up >/dev/null
agent-browser wait "${3:-700}" >/dev/null
