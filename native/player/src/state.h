/* SPDX-License-Identifier: MIT */
/* cinedrive-playerd: explicit session state machine (docs/PLAYER.md "State machine",
 * PLAYER_RESEARCH.md §6). Pure table, no I/O: unit-tested in test/test_state.c. */
#ifndef CD_STATE_H
#define CD_STATE_H

typedef enum {
    CD_ST_IDLE = 0,
    CD_ST_RESOLVING,
    CD_ST_CONNECTING,
    CD_ST_BUFFERING,
    CD_ST_READY,
    CD_ST_PLAYING,
    CD_ST_PAUSED,
    CD_ST_SEEKING,
    CD_ST_RECONNECTING,
    CD_ST_ENDED,
    CD_ST_ERROR,
    CD_ST_SUSPENDED,
    CD_ST__COUNT
} cd_state;

typedef enum {
    CD_EV_OPEN = 0,       /* ctl: open (from Idle; ctl stops a running session first) */
    CD_EV_RESOLVED,       /* demux: source opened, probed, codecs accepted */
    CD_EV_CONNECTED,      /* demux: streaming position set up, decoder ready */
    CD_EV_BUFFERED_READY, /* threshold reached, first time, autoplay:false */
    CD_EV_BUFFERED_PLAY,  /* threshold reached, intent = play */
    CD_EV_BUFFERED_PAUSE, /* threshold reached, intent = pause */
    CD_EV_PLAY,           /* ctl */
    CD_EV_PAUSE,          /* ctl */
    CD_EV_SEEK,           /* ctl */
    CD_EV_SEEK_DONE,      /* vout: target frame shown (or video off) */
    CD_EV_UNDERRUN,       /* vout: queue empty while playing, link fine */
    CD_EV_NET_LOST,       /* vout: queue empty while the source is retrying */
    CD_EV_NET_BACK,       /* source: link back */
    CD_EV_EOS,            /* vout: demux EOF and everything shown */
    CD_EV_FAIL,           /* any: fatal session error (error event carries the code) */
    CD_EV_STOP,           /* ctl */
    CD_EV_SUSPEND,        /* ctl */
    CD_EV_RESUME,         /* ctl: back from Suspended -> Paused (never auto-play) */
    CD_EV_TIMEOUT,        /* ctl timer: Suspended too long -> release everything */
    CD_EV__COUNT
} cd_event;

/* Result of a lookup. */
#define CD_TR_INVALID (-1) /* event not allowed in this state: reply err "bad_state", no change */
#define CD_TR_STAY    (-2) /* accepted, state unchanged (e.g. play while buffering sets intent) */

/* Returns the new state (>= 0), CD_TR_STAY or CD_TR_INVALID. */
int cd_sm_next(cd_state from, cd_event ev);

const char *cd_state_name(cd_state s);
const char *cd_event_name(cd_event e);

#endif
