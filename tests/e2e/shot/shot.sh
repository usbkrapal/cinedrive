#!/bin/sh
# SPDX-License-Identifier: MIT
# Saves the emulator screen (1920x720, video + app) as a PNG through agent-browser (an existing session on the
# emulator page, e.g. `agent-browser open http://localhost:8092/?panel=bottom`). Laptop dev tool.
#   sh tests/e2e/shot/shot.sh OUT.png
set -eu
D=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp)
trap 'rm -f "$T"' EXIT
agent-browser eval "$(cat "$D/cap.js")" > "$T" 2>&1
node -e '
const fs = require("fs"); const t = fs.readFileSync(process.argv[1], "utf8");
const m = /data:image\/png;base64,([A-Za-z0-9+\/=]+)/.exec(t);
if (!m) { console.error("no image: " + t.slice(0, 200)); process.exit(1); }
fs.writeFileSync(process.argv[2], Buffer.from(m[1], "base64")); console.log("saved " + process.argv[2]);
' "$T" "$1"
