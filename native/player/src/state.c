/* SPDX-License-Identifier: MIT */
#include "state.h"

#include <stddef.h>

#define S(x) CD_ST_##x
#define E(x) CD_EV_##x
#define STAY CD_TR_STAY

typedef struct { cd_state from; cd_event ev; int to; } cd_tr;

/* The whole transition table. Anything not listed is CD_TR_INVALID.
 * docs/PLAYER.md reproduces this table; test/test_state.c checks it row by row. */
static const cd_tr TABLE[] = {
    { S(IDLE),         E(OPEN),           S(RESOLVING) },
    { S(IDLE),         E(STOP),           STAY },

    { S(RESOLVING),    E(RESOLVED),       S(CONNECTING) },
    { S(RESOLVING),    E(FAIL),           S(ERROR) },
    { S(RESOLVING),    E(STOP),           S(IDLE) },
    { S(RESOLVING),    E(PLAY),           STAY },
    { S(RESOLVING),    E(PAUSE),          STAY },

    { S(CONNECTING),   E(CONNECTED),      S(BUFFERING) },
    { S(CONNECTING),   E(NET_LOST),       S(RECONNECTING) },
    { S(CONNECTING),   E(FAIL),           S(ERROR) },
    { S(CONNECTING),   E(STOP),           S(IDLE) },
    { S(CONNECTING),   E(PLAY),           STAY },
    { S(CONNECTING),   E(PAUSE),          STAY },

    { S(BUFFERING),    E(BUFFERED_READY), S(READY) },
    { S(BUFFERING),    E(BUFFERED_PLAY),  S(PLAYING) },
    { S(BUFFERING),    E(BUFFERED_PAUSE), S(PAUSED) },
    { S(BUFFERING),    E(PLAY),           STAY },
    { S(BUFFERING),    E(PAUSE),          S(PAUSED) },
    { S(BUFFERING),    E(SEEK),           S(SEEKING) },
    { S(BUFFERING),    E(NET_LOST),       S(RECONNECTING) },
    { S(BUFFERING),    E(SUSPEND),        S(SUSPENDED) },
    { S(BUFFERING),    E(FAIL),           S(ERROR) },
    { S(BUFFERING),    E(STOP),           S(IDLE) },

    { S(READY),        E(PLAY),           S(PLAYING) },
    { S(READY),        E(PAUSE),          S(PAUSED) },
    { S(READY),        E(SEEK),           S(SEEKING) },
    { S(READY),        E(SUSPEND),        S(SUSPENDED) },
    { S(READY),        E(FAIL),           S(ERROR) },
    { S(READY),        E(STOP),           S(IDLE) },

    { S(PLAYING),      E(PLAY),           STAY },
    { S(PLAYING),      E(PAUSE),          S(PAUSED) },
    { S(PLAYING),      E(SEEK),           S(SEEKING) },
    { S(PLAYING),      E(UNDERRUN),       S(BUFFERING) },
    { S(PLAYING),      E(NET_LOST),       S(RECONNECTING) },
    { S(PLAYING),      E(EOS),            S(ENDED) },
    { S(PLAYING),      E(SUSPEND),        S(SUSPENDED) },
    { S(PLAYING),      E(FAIL),           S(ERROR) },
    { S(PLAYING),      E(STOP),           S(IDLE) },

    { S(PAUSED),       E(PLAY),           S(PLAYING) },
    { S(PAUSED),       E(PAUSE),          STAY },
    { S(PAUSED),       E(SEEK),           S(SEEKING) },
    { S(PAUSED),       E(SUSPEND),        S(SUSPENDED) },
    { S(PAUSED),       E(FAIL),           S(ERROR) },
    { S(PAUSED),       E(STOP),           S(IDLE) },

    { S(SEEKING),      E(SEEK),           STAY },  /* coalesced: newest target wins */
    { S(SEEKING),      E(SEEK_DONE),      S(BUFFERING) },
    { S(SEEKING),      E(PLAY),           STAY },
    { S(SEEKING),      E(PAUSE),          STAY },
    { S(SEEKING),      E(FAIL),           S(ERROR) },
    { S(SEEKING),      E(STOP),           S(IDLE) },

    { S(RECONNECTING), E(NET_BACK),       S(BUFFERING) },
    { S(RECONNECTING), E(SEEK),           S(SEEKING) },
    { S(RECONNECTING), E(PLAY),           STAY },
    { S(RECONNECTING), E(PAUSE),          STAY },
    { S(RECONNECTING), E(FAIL),           S(ERROR) },
    { S(RECONNECTING), E(STOP),           S(IDLE) },

    { S(ENDED),        E(SEEK),           S(SEEKING) },
    { S(ENDED),        E(STOP),           S(IDLE) },

    { S(ERROR),        E(STOP),           S(IDLE) },

    { S(SUSPENDED),    E(RESUME),         S(PAUSED) },
    { S(SUSPENDED),    E(SUSPEND),        STAY },
    { S(SUSPENDED),    E(TIMEOUT),        S(IDLE) },
    { S(SUSPENDED),    E(FAIL),           S(ERROR) },
    { S(SUSPENDED),    E(STOP),           S(IDLE) },
};

int cd_sm_next(cd_state from, cd_event ev)
{
    size_t i;
    if ((int)from < 0 || from >= CD_ST__COUNT || (int)ev < 0 || ev >= CD_EV__COUNT) return CD_TR_INVALID;
    for (i = 0; i < sizeof TABLE / sizeof TABLE[0]; i++)
        if (TABLE[i].from == from && TABLE[i].ev == ev) return TABLE[i].to;
    return CD_TR_INVALID;
}

static const char *const ST_NAMES[CD_ST__COUNT] = {
    "Idle", "Resolving", "Connecting", "Buffering", "Ready", "Playing", "Paused", "Seeking",
    "Reconnecting", "Ended", "Error", "Suspended"
};
static const char *const EV_NAMES[CD_EV__COUNT] = {
    "open", "resolved", "connected", "buffered_ready", "buffered_play", "buffered_pause", "play",
    "pause", "seek", "seek_done", "underrun", "net_lost", "net_back", "eos", "fail", "stop",
    "suspend", "resume", "timeout"
};

const char *cd_state_name(cd_state s) { return ((int)s >= 0 && s < CD_ST__COUNT) ? ST_NAMES[s] : "?"; }
const char *cd_event_name(cd_event e) { return ((int)e >= 0 && e < CD_EV__COUNT) ? EV_NAMES[e] : "?"; }
