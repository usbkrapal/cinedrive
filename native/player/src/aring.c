/* SPDX-License-Identifier: MIT */
#include "aring.h"

#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct {
    int64_t smp;                        /* 48 kHz sample number of the first frame */
    int frames;
    int16_t s[CD_ARING_FRAMES * 2];
} slot;

struct cd_aring {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    slot *slots;
    int cap, head, n;
    unsigned gen;
    int64_t floor;                      /* sample number: blocks that end at or before it are not kept */
    int64_t rd_end;                     /* where the last read ended, INT64_MIN none */
};

/* floor(a / b) for b > 0 */
static int64_t fdiv(int64_t a, int64_t b) { return a >= 0 ? a / b : -((-a + b - 1) / b); }

int64_t cd_aring_us_to_smp(int64_t us) { return fdiv(us * 48 + 500, 1000); }
int64_t cd_aring_smp_to_us(int64_t smp) { return fdiv(smp * 1000 + 24, 48); }

static slot *at(cd_aring *r, int i) { return &r->slots[(r->head + i) % r->cap]; }
static int64_t end_of(const slot *s) { return s->smp + s->frames; }

cd_aring *cd_aring_new(int capacity_ms)
{
    cd_aring *r = calloc(1, sizeof *r);
    pthread_condattr_t ca;
    if (!r) return NULL;
    r->cap = (int)(((int64_t)capacity_ms * 48 + CD_ARING_FRAMES - 1) / CD_ARING_FRAMES);
    if (r->cap < 2) r->cap = 2;
    r->slots = malloc((size_t)r->cap * sizeof *r->slots);
    if (!r->slots) { free(r); return NULL; }
    pthread_mutex_init(&r->mu, NULL);
    pthread_condattr_init(&ca);
    pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
    pthread_cond_init(&r->cv, &ca);
    pthread_condattr_destroy(&ca);
    r->floor = INT64_MIN;
    r->rd_end = INT64_MIN;
    return r;
}

void cd_aring_free(cd_aring *r)
{
    if (!r) return;
    pthread_mutex_destroy(&r->mu);
    pthread_cond_destroy(&r->cv);
    free(r->slots);
    free(r);
}

void cd_aring_reset(cd_aring *r, unsigned gen, int64_t floor_us)
{
    pthread_mutex_lock(&r->mu);
    r->n = 0;
    r->head = 0;
    r->gen = gen;
    r->floor = cd_aring_us_to_smp(floor_us);
    r->rd_end = INT64_MIN;
    pthread_cond_broadcast(&r->cv);
    pthread_mutex_unlock(&r->mu);
}

int cd_aring_put(cd_aring *r, unsigned gen, const int16_t *s, int frames, int64_t us)
{
    int64_t smp = cd_aring_us_to_smp(us);
    slot *d;
    pthread_mutex_lock(&r->mu);
    if (gen != r->gen) { pthread_mutex_unlock(&r->mu); return -1; }
    if (frames <= 0 || frames > CD_ARING_FRAMES || smp + frames <= r->floor) { pthread_mutex_unlock(&r->mu); return 2; }
    if (r->n == r->cap) { pthread_mutex_unlock(&r->mu); return 1; }
    d = at(r, r->n);
    d->smp = smp;
    d->frames = frames;
    memcpy(d->s, s, (size_t)frames * 2 * sizeof *s);
    r->n++;
    pthread_mutex_unlock(&r->mu);
    return 0;
}

/* mu held: frees head blocks that end at or before limit. */
static void free_before(cd_aring *r, int64_t limit)
{
    int freed = 0;
    while (r->n && end_of(at(r, 0)) <= limit) {
        r->head = (r->head + 1) % r->cap;
        r->n--;
        freed = 1;
    }
    if (!r->n) r->head = 0;
    if (freed) pthread_cond_broadcast(&r->cv);
}

void cd_aring_set_floor(cd_aring *r, int64_t floor_us)
{
    int64_t f = cd_aring_us_to_smp(floor_us);
    pthread_mutex_lock(&r->mu);
    if (f > r->floor) r->floor = f;
    free_before(r, r->floor);
    pthread_mutex_unlock(&r->mu);
}

int cd_aring_wait_space(cd_aring *r, int ms)
{
    struct timespec ts;
    int room;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    ts.tv_nsec += (long)ms * 1000000L;
    ts.tv_sec += ts.tv_nsec / 1000000000L;
    ts.tv_nsec %= 1000000000L;
    pthread_mutex_lock(&r->mu);
    if (r->n == r->cap) pthread_cond_timedwait(&r->cv, &r->mu, &ts);
    room = r->n < r->cap;
    pthread_mutex_unlock(&r->mu);
    return room;
}

int64_t cd_aring_end_us(cd_aring *r)
{
    int64_t e;
    pthread_mutex_lock(&r->mu);
    e = r->n ? cd_aring_smp_to_us(end_of(at(r, r->n - 1))) : INT64_MIN;
    pthread_mutex_unlock(&r->mu);
    return e;
}

int64_t cd_aring_ahead_ms(cd_aring *r, int64_t pos_us)
{
    int64_t e = 0;
    pthread_mutex_lock(&r->mu);
    if (r->n) e = end_of(at(r, r->n - 1)) - cd_aring_us_to_smp(pos_us);
    pthread_mutex_unlock(&r->mu);
    return e > 0 ? e / 48 : 0;
}

int cd_aring_align(cd_aring *r, int64_t us, int64_t tol_us)
{
    int64_t p = cd_aring_us_to_smp(us), tol = cd_aring_us_to_smp(tol_us);
    int res;
    pthread_mutex_lock(&r->mu);
    if (!r->n || p >= end_of(at(r, r->n - 1))) res = 2;
    else if (p + tol < at(r, 0)->smp) res = 1;
    else res = 0;
    pthread_mutex_unlock(&r->mu);
    return res;
}

int cd_aring_read(cd_aring *r, int16_t *out, int frames, int64_t want_us, int64_t tol_us, cd_aring_rd *rd)
{
    int64_t pos = cd_aring_us_to_smp(want_us), tol = cd_aring_us_to_smp(tol_us);
    int filled = 0, i = 0, first = 1;
    int64_t hole = 0, late = 0;
    pthread_mutex_lock(&r->mu);
    if (r->rd_end != INT64_MIN && pos > r->rd_end + tol) late += pos - r->rd_end; /* the reader jumped over sound */
    while (filled < frames) {
        const slot *sl;
        int64_t off;
        int cnt;
        while (i < r->n && end_of(at(r, i)) <= pos) i++;
        if (i == r->n) break;
        sl = at(r, i);
        if (sl->smp > pos) {
            /* a hole (or the rounding of a block's time): silence, exactly as long, so the timeline holds */
            int64_t gap = sl->smp - pos;
            int k = gap > frames - filled ? frames - filled : (int)gap;
            memset(out + (size_t)filled * 2, 0, (size_t)k * 2 * sizeof *out);
            filled += k;
            pos += k;
            hole += k;
            continue;
        }
        off = pos - sl->smp;
        if (!first && off > 0) late += off; /* overlapping blocks: their start was played already */
        cnt = sl->frames - (int)off;
        if (cnt > frames - filled) cnt = frames - filled;
        memcpy(out + (size_t)filled * 2, sl->s + off * 2, (size_t)cnt * 2 * sizeof *out);
        filled += cnt;
        pos += cnt;
        first = 0;
        i++;
    }
    if (filled > 0) r->rd_end = pos;
    pthread_mutex_unlock(&r->mu);
    if (filled < frames) memset(out + (size_t)filled * 2, 0, (size_t)(frames - filled) * 2 * sizeof *out);
    if (rd) {
        rd->hole += hole;
        rd->late += late;
        if (filled < frames) rd->shorts++;
    }
    return filled;
}

void cd_aring_release(cd_aring *r, int64_t heard_us, int64_t retain_us)
{
    pthread_mutex_lock(&r->mu);
    free_before(r, cd_aring_us_to_smp(heard_us - retain_us));
    pthread_mutex_unlock(&r->mu);
}

int cd_aring_blocks(cd_aring *r)
{
    int n;
    pthread_mutex_lock(&r->mu);
    n = r->n;
    pthread_mutex_unlock(&r->mu);
    return n;
}

int cd_aring_full(cd_aring *r)
{
    int f;
    pthread_mutex_lock(&r->mu);
    f = r->n == r->cap;
    pthread_mutex_unlock(&r->mu);
    return f;
}
