#!/bin/sh
# SPDX-License-Identifier: MIT
# Root-in-a-container case 7 of the one group rule (plan 0.1.7 §4.1, fixes review R3.3): the exact
# argv the launcher builds starts the REAL release player, which must accept it (exit 2 = an option
# it does not know, e.g. --smartx-gid) and come up (player.sock appears, the process stays alive).
# Run by native/launcher/test/run_docker.sh inside ubuntu:18.04 (glibc 2.27, the unit's glibc) with
# /work/cinedrive-launch (static) and /work/cinedrive-playerd (the release player). NEVER run on a
# host: it writes /var/opt, /run, /dev/shm and /etc/group of the container it runs in.
# Only the launcher side is tested here: argv and that the player starts; what the player does with
# --smartx-gid is the player's own test (native/player/test).
set -u
if [ ! -f /.dockerenv ] || [ "$(id -u)" != 0 ]; then echo "real_player_test.sh runs only as root inside its Docker container" >&2; exit 2; fi
PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }

APP=12345 CORE=3941 PLAYER=3942 ALSA=2023 ENT=2024
R=/var/opt/cinedrive-d
SOCK=/run/cinedrive/player/player.sock
# The unit's loader path (MGU_COMPATIBILITY §1); Ubuntu keeps the loader under /lib64.
[ -e /lib/ld-linux-x86-64.so.2 ] || ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2

mkdir -p "$R/versions/1.0.0/bin"
cp /work/cinedrive-launch /work/cinedrive-playerd "$R/versions/1.0.0/bin/"
ln -sfn versions/1.0.0 "$R/current"
chown -R 0:0 "$R"
chmod 0755 /var /var/opt "$R" "$R/versions" "$R/versions/1.0.0" "$R/versions/1.0.0/bin" "$R/versions/1.0.0/bin/cinedrive-launch" "$R/versions/1.0.0/bin/cinedrive-playerd"
cp /etc/group /tmp/group.base
echo "player: $("$R/current/bin/cinedrive-playerd" --version 2>&1 | head -1)"

# What the supervisor prepares before each player start (setup.js): run dirs, media dir, MGVF A:P 0660.
prepare() {
    rm -rf /run/cinedrive /run/cinedrive-media /dev/shm/mgu-video-cinedrive
    mkdir -p /run/cinedrive/player /run/cinedrive/player-ctl /run/cinedrive-media
    chown 0:0 /run/cinedrive && chmod 0755 /run/cinedrive
    chown "$PLAYER:$APP" /run/cinedrive/player && chmod 2750 /run/cinedrive/player
    chown "$PLAYER:$CORE" /run/cinedrive/player-ctl && chmod 2750 /run/cinedrive/player-ctl
    chown "$PLAYER:$PLAYER" /run/cinedrive-media && chmod 0711 /run/cinedrive-media
    : > /dev/shm/mgu-video-cinedrive
    chown "$APP:$PLAYER" /dev/shm/mgu-video-cinedrive && chmod 0660 /dev/shm/mgu-video-cinedrive
}

# run_case NAME GROUP_LINES WANT_SMARTX ("" = no --smartx-gid expected)
run_case() {
    name=$1 want=$3
    cp /tmp/group.base /etc/group
    printf '%b' "$2" >> /etc/group
    prepare
    "$R/current/bin/cinedrive-launch" player --app-uid "$APP" > /tmp/player.log 2>&1 &
    pid=$!
    i=0
    while [ $i -lt 50 ]; do
        [ -S "$SOCK" ] && break
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
        i=$((i + 1))
    done
    sleep 1
    if kill -0 "$pid" 2>/dev/null && [ -S "$SOCK" ]; then
        args=$(tr '\000' ' ' < "/proc/$pid/cmdline")
        gid=$(awk '/^Gid:/ { print $2 }' "/proc/$pid/status")
        case "$args" in
            *--smartx-gid*) got=$(echo "$args" | sed -n 's/.*--smartx-gid \([0-9]*\).*/\1/p') ;;
            *) got="" ;;
        esac
        if [ "$got" = "$want" ]; then
            ok "$name: the real player runs with the launcher's argv (gid $gid, --smartx-gid ${got:-absent}), player.sock is up"
        else
            bad "$name: --smartx-gid '${got}' != '${want}' -- $args"
        fi
        kill "$pid" 2>/dev/null
        wait "$pid" 2>/dev/null
    else
        wait "$pid" 2>/dev/null
        rc=$?
        bad "$name: the real player did not come up (exit $rc$( [ "$rc" = 2 ] && echo ': an option it does not accept')) -- $(tail -5 /tmp/player.log | tr '\n' ' ')"
    fi
}

run_case "no audio group" "" ""
run_case "mgu_alsa $ALSA + ent_alsa $ENT" "mgu_alsa:x:$ALSA:\nent_alsa:x:$ENT:\n" "$ALSA"

echo "real player test: pass $PASS, fail $FAIL"
[ "$FAIL" -eq 0 ]
