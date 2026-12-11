/* SPDX-License-Identifier: MIT */
/* The quietest stretch of the film's sound (docs/PLAYER.md §4.3 "Quiet switch"): the half second the car's MediaPlayer
 * is silent while it changes files should fall where the film is quiet. The player decodes the stored AAC packets of
 * a range (player.c) into one energy block per packet; this part only searches them. Pure: no I/O, no allocation. */
#ifndef CD_QUIET_H
#define CD_QUIET_H

#include <stdint.h>

#define CD_QUIET_GAP_MS 50      /* blocks further apart than this: a hole in the sound, no window across it */
#define CD_QUIET_TIE 1.26       /* windows within 1 dB of the quietest count as a tie: the latest wins */
#define CD_QUIET_FLOOR 1e-10    /* ... and so do all below -100 dB full scale (digital silence, codec residue) */

typedef struct {
    int64_t ms, end_ms;         /* film time of the packet */
    double sumsq;               /* sum of the squared samples (all channels, full scale 1.0) */
    double n;                   /* number of samples summed (all channels) */
} cd_qblk;

typedef struct {
    int found;
    int64_t start_ms;           /* start of the quietest window (a block start) */
    double level;               /* its mean square */
    double avg;                 /* mean square over all the blocks given */
} cd_quiet_res;

/* Blocks in film order. Looks at every window that starts at a block start in [lo_ms, hi_ms] and covers win_ms of
 * sound without a hole (CD_QUIET_GAP_MS) and without a block of n = 0 (not decoded); picks the lowest mean square,
 * the latest on a tie (CD_QUIET_TIE, CD_QUIET_FLOOR). Latest: the next file is cut at the ask and ends where it
 * ends whenever the switch comes, so a later switch costs nothing, and a seek or pause before it makes it unneeded
 * (the audio rig's seek/slow-calls case lost 2.5 % of its sound with the earliest). Returns 0 (found)
 * or -1 (no such window; res->avg is still set). */
int cd_quiet_find(const cd_qblk *b, int n, int64_t lo_ms, int64_t hi_ms, int win_ms, cd_quiet_res *res);

/* A mean square relative to another in dB, rounded, clamped to -120..60; 0 when the reference is silent. */
int cd_quiet_db(double level, double ref);

#endif
