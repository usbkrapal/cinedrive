/* SPDX-License-Identifier: MIT */
/* The decoded film sound between the audio thread and the PCM writer (docs/PLAYER.md §4.3b): blocks of up to
 * CD_ARING_FRAMES stereo S16 frames at 48 kHz, each with the film time of its first sample, in time order.
 * Pure (no I/O), its own mutex and condition variable; never takes the player's lock. Times are microseconds of
 * film time; inside, positions are 48 kHz sample numbers (round(us * 48 / 1000)), exact for every block the
 * transcoder makes. */
#ifndef CD_ARING_H
#define CD_ARING_H

#include <stdint.h>

#define CD_ARING_FRAMES 1024
#define CD_ARING_RATE 48000

typedef struct cd_aring cd_aring;

typedef struct {
    int64_t hole;      /* frames of silence put in for a hole between blocks */
    int64_t late;      /* frames skipped: their time had passed (a block that starts before the read position) */
    int64_t shorts;    /* reads that ended early: nothing more in the ring */
} cd_aring_rd;

/* capacity_ms of sound (rounded up to whole blocks). NULL without memory. */
cd_aring *cd_aring_new(int capacity_ms);
void cd_aring_free(cd_aring *r);
/* Empties the ring: blocks of another generation are refused from now on, blocks that end before floor_us are
 * dropped. Wakes a waiting producer. */
void cd_aring_reset(cd_aring *r, unsigned gen, int64_t floor_us);
/* 0 stored, 1 full (nothing stored), -1 stale generation, 2 dropped: it ends before the floor. */
int cd_aring_put(cd_aring *r, unsigned gen, const int16_t *s, int frames, int64_t us);
/* Frees every block that ends before floor_us and raises the floor (never lowers it). */
void cd_aring_set_floor(cd_aring *r, int64_t floor_us);
/* Waits up to ms for room (or a reset). 1 room, 0 timeout. */
int cd_aring_wait_space(cd_aring *r, int ms);
/* Film time after the last block, INT64_MIN when empty. */
int64_t cd_aring_end_us(cd_aring *r);
/* Sound held from pos_us on (ms, >= 0). */
int64_t cd_aring_ahead_ms(cd_aring *r, int64_t pos_us);
/* Where us is: 0 a block holds it (within tol_us of a block start counts), 1 before the first block (the reader
 * puts silence first), 2 after the last block or the ring is empty. */
int cd_aring_align(cd_aring *r, int64_t us, int64_t tol_us);
/* Up to `frames` stereo frames (out: frames * 2 samples) for the film time from want_us on. A hole between blocks
 * larger than tol_us is silence, a block that starts at most tol_us after the position counts as joining, samples
 * whose time has passed are skipped. Returns the frames filled (< frames: the ring ran dry; out is filled with
 * silence up to `frames` in any case). rd: counters added to (may be NULL). */
int cd_aring_read(cd_aring *r, int16_t *out, int frames, int64_t want_us, int64_t tol_us, cd_aring_rd *rd);
/* Frees blocks that ended before heard_us - retain_us. */
void cd_aring_release(cd_aring *r, int64_t heard_us, int64_t retain_us);
/* Blocks and frames held now (status, tests). */
int cd_aring_blocks(cd_aring *r);
/* 1 when no block fits any more (the producer waits for the reader). */
int cd_aring_full(cd_aring *r);
/* 48 kHz sample number of a film time in us, and back (round to nearest; floor division for negatives). */
int64_t cd_aring_us_to_smp(int64_t us);
int64_t cd_aring_smp_to_us(int64_t smp);

#endif
