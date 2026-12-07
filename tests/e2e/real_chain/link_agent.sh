#!/bin/sh
# SPDX-License-Identifier: MIT
# DESK TEST ONLY (README.md, phase car). Runs in a side container that shares one container's network (and for
# `ts` its processes): runs the small tc / kill scripts car_film.js puts on the shared volume, in order.
#   sh link_agent.sh NAME
D=/run/cd/link; mkdir -p "$D"
# one wire packet per buffer, so that netem's queue limit counts real packets
ip link set dev eth0 gso_max_segs 1 gso_max_size 1514 2>/dev/null || ip link set dev eth0 gso_max_segs 1
echo ready > "$D/$1.ready"
while :; do
    if [ -f "$D/$1.cmd" ]; then
        mv "$D/$1.cmd" "$D/$1.run"
        sh -e "$D/$1.run" > "$D/$1.log" 2>&1; echo $? > "$D/$1.tmp"
        mv "$D/$1.tmp" "$D/$1.done"
    fi
    sleep 0.05
done
