#!/bin/sh
# SPDX-License-Identifier: MIT
# Store post-install check of the cinedrive-d tool (packaged as files/check.sh, component.json
# `check`). Adapted from mgu-lampa check.sh (MIT, ours). Syntax-checks the shipped JS with the
# system Node, loads the SO_PEERCRED addon, checks that the shipped launcher is an executable regular
# file, then waits for the supervisor and Core (services/supervisor/check.js).
# No `cinedrive-launch --check` here: it checks the compiled-in /var/opt/cinedrive-d/current paths,
# and whether mgu-deploy has switched `current` to this version when the hook runs is UNVERIFIED ON
# CAR (MGU_COMPATIBILITY §10.4). The launcher repeats its trust checks at every child start anyway.
set -eu
BASE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
find "$BASE/services" "$BASE/packages" -name '*.js' | while read -r file; do /usr/bin/node --check "$file"; done
/usr/bin/node -e 'const p=require(process.argv[1]+"/services/cinedrive-core/peer_uid.node");if(typeof p.peerUid!=="function")process.exit(1);console.log("peer_uid.node loaded")' "$BASE"
[ -f "$BASE/bin/cinedrive-launch" ] && [ ! -L "$BASE/bin/cinedrive-launch" ] && [ -x "$BASE/bin/cinedrive-launch" ] || { echo "cinedrive-launch missing or not executable" >&2; exit 1; }
/usr/bin/node "$BASE/services/supervisor/check.js"
