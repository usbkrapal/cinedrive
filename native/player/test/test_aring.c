/* SPDX-License-Identifier: MIT */
/* Unit tests of src/aring.c (docs/PLAYER.md §4.3b): wrap-around, holes, late samples, align, reset and stale
 * generations, the floor, release, and the us <-> sample rounding. */
#include <stdlib.h>
#include <string.h>

#include "aring.h"
#include "check.h"

#define F CD_ARING_FRAMES
#define BLK_US(k) cd_aring_smp_to_us((int64_t)(k) * F)   /* film time of block k when blocks join from 0 */

/* Block k: every sample is k*10 + channel (so a read shows which block a frame came from). */
static void fill(int16_t *b, int k, int frames)
{
    int i;
    for (i = 0; i < frames; i++) { b[2 * i] = (int16_t)(k * 10); b[2 * i + 1] = (int16_t)(k * 10 + 1); }
}

int main(void)
{
    static int16_t b[F * 2], out[F * 8 * 2];
    cd_aring_rd rd;
    cd_aring *r;
    int i, n;

    /* rounding: us <-> 48 kHz samples is exact both ways for every sample number */
    for (i = -5000; i < 200000; i += 7) CHECK_EQ_INT(cd_aring_us_to_smp(cd_aring_smp_to_us(i)), i);
    CHECK_EQ_INT(cd_aring_us_to_smp(21333), 1024);
    CHECK_EQ_INT(cd_aring_us_to_smp(-21333), -1024);
    CHECK_EQ_INT(cd_aring_smp_to_us(48000), 1000000);

    /* 1. capacity 100 ms = 5 blocks (rounded up), put until full, wrap-around after release */
    r = cd_aring_new(100);
    CHECK(r != NULL);
    cd_aring_reset(r, 1, 0);
    for (i = 0; i < 5; i++) { fill(b, i, F); CHECK_EQ_INT(cd_aring_put(r, 1, b, F, BLK_US(i)), 0); }
    fill(b, 5, F);
    CHECK_EQ_INT(cd_aring_put(r, 1, b, F, BLK_US(5)), 1);      /* full */
    CHECK_EQ_INT(cd_aring_full(r), 1);
    CHECK_EQ_INT(cd_aring_wait_space(r, 20), 0);
    CHECK_EQ_INT(cd_aring_ahead_ms(r, 0), 5 * F / 48);
    CHECK_EQ_INT(cd_aring_end_us(r), BLK_US(5));
    cd_aring_release(r, BLK_US(2) + 1000, 0);                 /* blocks 0, 1 ended before: freed */
    CHECK_EQ_INT(cd_aring_blocks(r), 3);
    CHECK_EQ_INT(cd_aring_wait_space(r, 0), 1);
    CHECK_EQ_INT(cd_aring_full(r), 0);
    for (i = 5; i < 7; i++) { fill(b, i, F); CHECK_EQ_INT(cd_aring_put(r, 1, b, F, BLK_US(i)), 0); } /* wrap */
    memset(&rd, 0, sizeof rd);
    n = cd_aring_read(r, out, 4 * F, BLK_US(2) + cd_aring_smp_to_us(100), 20000, &rd);
    CHECK_EQ_INT(n, 4 * F);
    CHECK_EQ_INT(out[0], 20);                                  /* inside block 2 */
    CHECK_EQ_INT(out[2 * (F - 100 - 1)], 20);
    CHECK_EQ_INT(out[2 * (F - 100)], 30);                      /* then block 3 */
    CHECK_EQ_INT(out[2 * (F - 100) + 1], 31);
    CHECK_EQ_INT(out[2 * (3 * F - 100)], 50);                  /* across the wrap: block 5 */
    CHECK_EQ_INT(out[2 * (4 * F - 1)], 60);                    /* block 6 */
    CHECK_EQ_INT(rd.hole + rd.late + rd.shorts, 0);
    /* a dry ring: a short read, the rest silence */
    memset(&rd, 0, sizeof rd);
    n = cd_aring_read(r, out, 2 * F, BLK_US(6), 20000, &rd);
    CHECK_EQ_INT(n, F);
    CHECK_EQ_INT(out[2 * (F - 1)], 60);
    CHECK_EQ_INT(out[2 * F], 0);
    CHECK_EQ_INT(rd.shorts, 1);

    /* 2. a hole of 3 blocks: exactly that much silence, then the next block */
    cd_aring_reset(r, 2, 0);
    fill(b, 1, F); cd_aring_put(r, 2, b, F, BLK_US(0));
    fill(b, 2, F); cd_aring_put(r, 2, b, F, BLK_US(4));
    memset(&rd, 0, sizeof rd);
    n = cd_aring_read(r, out, 5 * F, 0, 20000, &rd);
    CHECK_EQ_INT(n, 5 * F);
    CHECK_EQ_INT(rd.hole, 3 * F);
    CHECK_EQ_INT(out[2 * (F - 1)], 10);
    CHECK_EQ_INT(out[2 * F], 0);
    CHECK_EQ_INT(out[2 * (4 * F - 1)], 0);
    CHECK_EQ_INT(out[2 * 4 * F], 20);

    /* 3. late: blocks that overlap (the second starts 100 frames before the first ends) and a reader that jumps */
    cd_aring_reset(r, 3, 0);
    fill(b, 1, F); cd_aring_put(r, 3, b, F, 0);
    fill(b, 2, F); cd_aring_put(r, 3, b, F, cd_aring_smp_to_us(F - 100));
    fill(b, 3, F); cd_aring_put(r, 3, b, F, cd_aring_smp_to_us(2 * F - 100));
    memset(&rd, 0, sizeof rd);
    n = cd_aring_read(r, out, 2 * F, 0, 20000, &rd);
    CHECK_EQ_INT(n, 2 * F);
    CHECK_EQ_INT(out[2 * (F - 1)], 10);
    CHECK_EQ_INT(out[2 * F], 20);                              /* block 2 from its 100th frame */
    CHECK_EQ_INT(rd.late, 100);
    n = cd_aring_read(r, out, 10, cd_aring_smp_to_us(2 * F + 500), 0, &rd); /* the reader jumped 500 frames */
    CHECK_EQ_INT(rd.late, 600);
    CHECK_EQ_INT(out[0], 30);

    /* 4. align: before / inside / after / empty */
    cd_aring_reset(r, 4, 0);
    CHECK_EQ_INT(cd_aring_align(r, 0, 20000), 2);              /* empty */
    fill(b, 1, F); cd_aring_put(r, 4, b, F, 1000000);
    fill(b, 2, F); cd_aring_put(r, 4, b, F, 1000000 + BLK_US(1));
    CHECK_EQ_INT(cd_aring_align(r, 900000, 20000), 1);         /* 100 ms before the first block */
    CHECK_EQ_INT(cd_aring_align(r, 990000, 20000), 0);         /* within the tolerance */
    CHECK_EQ_INT(cd_aring_align(r, 1030000, 20000), 0);        /* inside */
    CHECK_EQ_INT(cd_aring_align(r, 1000000 + BLK_US(2), 20000), 2); /* at the end */
    /* reading from before the first block: silence first, then the sound at its time */
    n = cd_aring_read(r, out, F, 1000000 - cd_aring_smp_to_us(200), 20000, NULL);
    CHECK_EQ_INT(out[2 * 199], 0);
    CHECK_EQ_INT(out[2 * 200], 10);

    /* 5. reset: another generation is refused, blocks before the floor are dropped */
    cd_aring_reset(r, 5, 2000000);
    fill(b, 1, F);
    CHECK_EQ_INT(cd_aring_put(r, 4, b, F, 3000000), -1);       /* stale generation */
    CHECK_EQ_INT(cd_aring_put(r, 5, b, F, 2000000 - BLK_US(1)), 2); /* ends at the floor */
    CHECK_EQ_INT(cd_aring_put(r, 5, b, F, 2000000 - BLK_US(1) + 1000), 0); /* ends after it: kept */
    CHECK_EQ_INT(cd_aring_blocks(r), 1);

    /* 6. the floor: frees what ends before it, never goes down */
    cd_aring_reset(r, 6, 0);
    for (i = 0; i < 4; i++) { fill(b, i, F); cd_aring_put(r, 6, b, F, BLK_US(i)); }
    cd_aring_set_floor(r, BLK_US(2));
    CHECK_EQ_INT(cd_aring_blocks(r), 2);
    cd_aring_set_floor(r, 0);                                  /* lower: no change */
    fill(b, 9, F);
    CHECK_EQ_INT(cd_aring_put(r, 6, b, F, BLK_US(0)), 2);      /* behind the floor */
    CHECK_EQ_INT(cd_aring_ahead_ms(r, BLK_US(3)), F / 48);

    /* 7. release keeps retain_us behind the heard position */
    cd_aring_release(r, BLK_US(4), cd_aring_smp_to_us(F) + 1000);
    CHECK_EQ_INT(cd_aring_blocks(r), 2);                       /* block 2 ends within the retained stretch */
    cd_aring_release(r, BLK_US(4), cd_aring_smp_to_us(F) - 1000);
    CHECK_EQ_INT(cd_aring_blocks(r), 1);                       /* now it ended before it */
    cd_aring_release(r, BLK_US(4), 0);
    CHECK_EQ_INT(cd_aring_blocks(r), 0);
    CHECK_EQ_INT(cd_aring_end_us(r), INT64_MIN);
    CHECK_EQ_INT(cd_aring_ahead_ms(r, 0), 0);

    /* 8. a short block (the end of the film) and a bad length */
    cd_aring_reset(r, 7, 0);
    fill(b, 1, 100);
    CHECK_EQ_INT(cd_aring_put(r, 7, b, 100, 0), 0);
    CHECK_EQ_INT(cd_aring_put(r, 7, b, 0, 0), 2);
    CHECK_EQ_INT(cd_aring_put(r, 7, b, F + 1, 0), 2);
    CHECK_EQ_INT(cd_aring_read(r, out, 300, 0, 0, NULL), 100);

    /* 9. the default size: 3000 + 300 ms is about 155 blocks, 630 KB */
    cd_aring_free(r);
    r = cd_aring_new(3300);
    cd_aring_reset(r, 1, 0);
    for (n = 0; cd_aring_put(r, 1, b, F, BLK_US(n)) == 0; n++) {}
    CHECK_EQ_INT(n, (3300 * 48 + F - 1) / F);
    cd_aring_free(r);
    DONE("test_aring");
}
