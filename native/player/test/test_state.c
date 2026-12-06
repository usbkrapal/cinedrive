/* SPDX-License-Identifier: MIT */
/* The transition table, written out independently of src/state.c (same as docs/PLAYER.md).
 * Every (state, event) pair is checked: listed pairs must match, all others must be invalid. */
#include "check.h"
#include "state.h"

static const char *EXPECTED[] = {
    "Idle open Resolving", "Idle stop =",
    "Resolving resolved Connecting", "Resolving fail Error", "Resolving stop Idle", "Resolving play =", "Resolving pause =",
    "Connecting connected Buffering", "Connecting net_lost Reconnecting", "Connecting fail Error", "Connecting stop Idle",
    "Connecting play =", "Connecting pause =",
    "Buffering buffered_ready Ready", "Buffering buffered_play Playing", "Buffering buffered_pause Paused",
    "Buffering play =", "Buffering pause Paused", "Buffering seek Seeking", "Buffering net_lost Reconnecting",
    "Buffering suspend Suspended", "Buffering fail Error", "Buffering stop Idle",
    "Ready play Playing", "Ready pause Paused", "Ready seek Seeking", "Ready suspend Suspended", "Ready fail Error",
    "Ready stop Idle",
    "Playing play =", "Playing pause Paused", "Playing seek Seeking", "Playing underrun Buffering",
    "Playing net_lost Reconnecting", "Playing eos Ended", "Playing suspend Suspended", "Playing fail Error",
    "Playing stop Idle",
    "Paused play Playing", "Paused pause =", "Paused seek Seeking", "Paused suspend Suspended", "Paused fail Error",
    "Paused stop Idle",
    "Seeking seek =", "Seeking seek_done Buffering", "Seeking play =", "Seeking pause =", "Seeking fail Error",
    "Seeking stop Idle",
    "Reconnecting net_back Buffering", "Reconnecting seek Seeking", "Reconnecting play =", "Reconnecting pause =",
    "Reconnecting fail Error", "Reconnecting stop Idle",
    "Ended seek Seeking", "Ended stop Idle",
    "Error stop Idle",
    "Suspended resume Paused", "Suspended suspend =", "Suspended timeout Idle", "Suspended fail Error",
    "Suspended stop Idle",
};

static int find_state(const char *n)
{
    int s;
    for (s = 0; s < CD_ST__COUNT; s++) if (strcmp(cd_state_name((cd_state)s), n) == 0) return s;
    return -100;
}

int main(void)
{
    int s, e;
    size_t k;
    char from[32], ev[32], to[32];
    int matrix[CD_ST__COUNT][CD_EV__COUNT];
    for (s = 0; s < CD_ST__COUNT; s++) for (e = 0; e < CD_EV__COUNT; e++) matrix[s][e] = CD_TR_INVALID;
    for (k = 0; k < sizeof EXPECTED / sizeof EXPECTED[0]; k++) {
        int fs, fe = -1, ts;
        CHECK(sscanf(EXPECTED[k], "%31s %31s %31s", from, ev, to) == 3);
        fs = find_state(from);
        for (e = 0; e < CD_EV__COUNT; e++) if (strcmp(cd_event_name((cd_event)e), ev) == 0) fe = e;
        ts = strcmp(to, "=") == 0 ? CD_TR_STAY : find_state(to);
        CHECK(fs >= 0 && fe >= 0 && ts != -100);
        if (fs >= 0 && fe >= 0) matrix[fs][fe] = ts;
    }
    for (s = 0; s < CD_ST__COUNT; s++)
        for (e = 0; e < CD_EV__COUNT; e++) {
            int got = cd_sm_next((cd_state)s, (cd_event)e);
            if (got != matrix[s][e])
                fprintf(stderr, "  %s --%s--> got %d expected %d\n", cd_state_name((cd_state)s), cd_event_name((cd_event)e), got, matrix[s][e]);
            CHECK_EQ_INT(got, matrix[s][e]);
        }

    /* Properties the design relies on. */
    for (s = 0; s < CD_ST__COUNT; s++) {
        int r = cd_sm_next((cd_state)s, CD_EV_STOP);
        CHECK(r == CD_ST_IDLE || (s == CD_ST_IDLE && r == CD_TR_STAY));              /* stop always works */
        if (s != CD_ST_IDLE && s != CD_ST_ERROR && s != CD_ST_ENDED)
            CHECK_EQ_INT(cd_sm_next((cd_state)s, CD_EV_FAIL), CD_ST_ERROR);          /* errors are terminal */
        for (e = 0; e < CD_EV__COUNT; e++)
            if (s == CD_ST_SUSPENDED) CHECK(cd_sm_next((cd_state)s, (cd_event)e) != CD_ST_PLAYING); /* no auto-resume */
    }
    CHECK_EQ_INT(cd_sm_next(CD_ST_IDLE, CD_EV_PLAY), CD_TR_INVALID);
    CHECK_EQ_INT(cd_sm_next(CD_ST_ENDED, CD_EV_PLAY), CD_TR_INVALID);
    CHECK_EQ_INT(cd_sm_next(CD_ST_ERROR, CD_EV_PLAY), CD_TR_INVALID);
    CHECK_EQ_INT(cd_sm_next(CD_ST_ERROR, CD_EV_SEEK), CD_TR_INVALID);
    CHECK_EQ_INT(cd_sm_next(CD_ST_IDLE, CD_EV_SEEK), CD_TR_INVALID);
    CHECK_EQ_INT(cd_sm_next((cd_state)99, CD_EV_PLAY), CD_TR_INVALID);
    CHECK_EQ_INT(cd_sm_next(CD_ST_IDLE, (cd_event)99), CD_TR_INVALID);
    CHECK_EQ_STR(cd_state_name(CD_ST_RECONNECTING), "Reconnecting");
    CHECK_EQ_STR(cd_state_name((cd_state)42), "?");
    /* every state is reachable from Idle */
    {
        int reach[CD_ST__COUNT] = { 0 }, changed = 1;
        reach[CD_ST_IDLE] = 1;
        while (changed) {
            changed = 0;
            for (s = 0; s < CD_ST__COUNT; s++) if (reach[s])
                for (e = 0; e < CD_EV__COUNT; e++) {
                    int t = cd_sm_next((cd_state)s, (cd_event)e);
                    if (t >= 0 && !reach[t]) { reach[t] = 1; changed = 1; }
                }
        }
        for (s = 0; s < CD_ST__COUNT; s++) CHECK(reach[s]);
    }
    DONE("test_state");
}
