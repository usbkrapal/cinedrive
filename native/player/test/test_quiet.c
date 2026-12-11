/* SPDX-License-Identifier: MIT */
/* The quiet-window search (src/quiet.c) on synthetic energy blocks (no sound files). */
#include "quiet.h"
#include "check.h"

#define N 400

static cd_qblk b[N];

/* n blocks of 20 ms from t0, every one at mean square `level` (100 samples each). */
static int fill(int n, int64_t t0, double level)
{
    int i;
    for (i = 0; i < n; i++) {
        b[i].ms = t0 + i * 20;
        b[i].end_ms = b[i].ms + 20;
        b[i].n = 100;
        b[i].sumsq = level * 100;
    }
    return n;
}

static void set_level(int from, int to, double level)
{
    int i;
    for (i = from; i < to; i++) b[i].sumsq = level * b[i].n;
}

int main(void)
{
    cd_quiet_res r;
    int n;

    /* loud everywhere but 1000..1800 ms (blocks 50..90): the latest window of 600 ms inside the quiet */
    n = fill(200, 0, 0.25);
    set_level(50, 90, 0.0);
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 3000, 600, &r), 0);
    CHECK_EQ_INT(r.found, 1);
    CHECK_EQ_INT(r.start_ms, 1200);
    CHECK(r.level == 0.0);
    CHECK(r.avg > 0.199 && r.avg < 0.201);
    CHECK_EQ_INT(cd_quiet_db(r.level, r.avg), -120);

    /* ties: all equal, the latest window in the range wins */
    n = fill(200, 0, 0.1);
    CHECK_EQ_INT(cd_quiet_find(b, n, 500, 3000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 3000);
    CHECK_EQ_INT(cd_quiet_find(b, n, 500, 9000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 3400);  /* the last one that still fits in the sound */
    CHECK_EQ_INT(cd_quiet_db(r.level, r.avg), 0);

    /* two quiet stretches, the first quieter: the quieter one, even earlier */
    n = fill(200, 0, 0.25);
    set_level(20, 60, 0.001);
    set_level(120, 160, 0.01);
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 4000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 600);
    /* ... unless the range starts after it */
    CHECK_EQ_INT(cd_quiet_find(b, n, 1000, 4000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 2600);
    /* a range end inside a quiet stretch: the window starts at the range end */
    CHECK_EQ_INT(cd_quiet_find(b, n, 1000, 2500, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 2500);
    CHECK_EQ_INT(cd_quiet_db(0.001, 0.25), -24);

    /* the window must fit in the sound: a quiet end of the blocks is not a window of 600 ms */
    n = fill(100, 0, 0.25);
    set_level(80, 100, 0.0);     /* the last 400 ms */
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 5000, 600, &r), 0);
    CHECK(r.start_ms <= 2000 - 600);

    /* a hole in the blocks: no window across it */
    n = fill(100, 0, 0.25);
    {
        int i;
        for (i = 50; i < n; i++) { b[i].ms += 300; b[i].end_ms += 300; }
    }
    set_level(45, 55, 0.0);      /* quiet just around the hole */
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 5000, 600, &r), 0);
    CHECK(r.start_ms + 600 <= 1000 || r.start_ms >= 1300);

    /* within 1 dB of the quietest is a tie: the later one wins; below -100 dB everything is silence */
    n = fill(200, 0, 0.25);
    set_level(20, 60, 0.0009);
    set_level(120, 160, 0.0010);
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 4000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 2600);
    set_level(20, 60, 0.0);
    set_level(120, 160, 1e-11);
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 4000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 2600);
    set_level(20, 60, 0.001);
    set_level(120, 160, 0.0013);   /* 1.1 dB louder: the earlier one */
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 4000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 600);

    /* a block the decoder refused (n = 0) inside the quiet stretch: no window over it */
    n = fill(200, 0, 0.25);
    set_level(50, 90, 0.0);
    b[60].n = 0;
    b[60].sumsq = 0;
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 3000, 600, &r), 0);
    CHECK_EQ_INT(r.start_ms, 1220);

    /* nothing in range, an empty list, a bad window */
    n = fill(100, 0, 0.25);
    CHECK_EQ_INT(cd_quiet_find(b, n, 5000, 6000, 600, &r), -1);
    CHECK_EQ_INT(r.found, 0);
    CHECK_EQ_INT(cd_quiet_find(b, n, 1000, 500, 600, &r), -1);
    CHECK_EQ_INT(cd_quiet_find(b, 0, 0, 1000, 600, &r), -1);
    CHECK(r.avg == 0.0);
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 1000, 0, &r), -1);
    CHECK_EQ_INT(cd_quiet_find(b, n, 0, 1000, 5000, &r), -1);  /* longer than all the sound */

    /* dB: silent reference, silent level, clamps */
    CHECK_EQ_INT(cd_quiet_db(0.0, 0.0), 0);
    CHECK_EQ_INT(cd_quiet_db(1e-30, 1.0), -120);
    CHECK_EQ_INT(cd_quiet_db(1.0, 1e-30), 60);
    CHECK_EQ_INT(cd_quiet_db(0.5, 1.0), -3);
    DONE("quiet");
}
