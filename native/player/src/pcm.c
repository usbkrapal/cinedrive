/* SPDX-License-Identifier: MIT */
/* PCM output into SmartX (pcm.h). The lock rule cd_pcm_lock_check() is derived from mgu-lampa
 * native/audio_bridge.c check_lock() (MIT; its SPDX and Copyright lines are kept at the lock rule below;
 * THIRD_PARTY_NOTICES.md), modified: the STRICT / ADOPT rules; the device name rule cd_pcm_device_name_ok() follows its device_name(). */
#include "pcm.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* alsa-lib ABI values (public API, stable since 1.0): SND_PCM_STREAM_PLAYBACK, SND_PCM_NONBLOCK,
 * SND_PCM_FORMAT_S16_LE, SND_PCM_ACCESS_RW_INTERLEAVED. */
#define A_PLAYBACK 0
#define A_NONBLOCK 1
#define A_S16_LE 2
#define A_RW_INTERLEAVED 3
#define WRITE_MAX 4096           /* frames per write (the expansion buffer) */

typedef struct snd_pcm snd_pcm_t;

static const cd_pcm_route_t ROUTES[] = {
    /* MC's device fact (REPORTED, docs/MGU_COMPATIBILITY.md §8); the lock name is INFERRED from the CarLife one */
    { "media_sink", "smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL", 8, 0,
      "smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock", CD_LOCK_ADOPT },
    /* ML's device and lock (mgu-lampa native/audio_bridge.c) */
    { "carlife", "plug:smartx:CarLifeMedia_CF_48_STEREO", 2, 1, "smartx_CarLifeMedia_CF_48_STEREO_p.lock", CD_LOCK_STRICT },
};

static struct {
    pthread_mutex_t mu;
    int tried, ok;
    const char *why;            /* load failure, or why it was switched off */
    int disabled;
    void *lib;
    int (*open)(snd_pcm_t **, const char *, int, int);
    int (*set_params)(snd_pcm_t *, int, int, unsigned, unsigned, int, unsigned);
    long (*writei)(snd_pcm_t *, const void *, unsigned long);
    int (*delay)(snd_pcm_t *, long *);
    long (*avail_update)(snd_pcm_t *);
    int (*recover)(snd_pcm_t *, int, int);
    int (*drop)(snd_pcm_t *);
    int (*prepare)(snd_pcm_t *);
    int (*close)(snd_pcm_t *);
    int (*get_params)(snd_pcm_t *, unsigned long *, unsigned long *);   /* optional */
    const char *(*strerror)(int);                                     /* optional */
} A = { .mu = PTHREAD_MUTEX_INITIALIZER };

static int g_busy;                       /* __atomic: ALSA calls in progress */
static const char *g_test_device;        /* --pcm-test-device */
static const char *g_lock_root = CD_PCM_LOCK_ROOT;

struct cd_pcm {
    snd_pcm_t *h;
    int ch;
    int16_t *x;                          /* expansion buffer, WRITE_MAX * ch */
};

#define BUSY_IN() __atomic_add_fetch(&g_busy, 1, __ATOMIC_SEQ_CST)
#define BUSY_OUT() __atomic_sub_fetch(&g_busy, 1, __ATOMIC_SEQ_CST)

const cd_pcm_route_t *cd_pcm_route(const char *name)
{
    size_t i;
    if (!name) return NULL;
    for (i = 0; i < sizeof ROUTES / sizeof ROUTES[0]; i++)
        if (strcmp(name, ROUTES[i].name) == 0) return &ROUTES[i];
    return NULL;
}

int cd_pcm_load(const char *lib, const char **why)
{
    int r;
    pthread_mutex_lock(&A.mu);
    if (!A.tried) {
        A.tried = 1;
        if (A.disabled) {
            /* switched off before the load (env): keep that reason */
        } else if (!(A.lib = dlopen(lib ? lib : "libasound.so.2", RTLD_NOW | RTLD_LOCAL))) {
            A.why = "alsa_load";
        } else {
            int bad = 0;
#define SYM(field, name) do { *(void **)(&A.field) = dlsym(A.lib, name); if (!A.field) bad = 1; } while (0)
            SYM(open, "snd_pcm_open");
            SYM(set_params, "snd_pcm_set_params");
            SYM(writei, "snd_pcm_writei");
            SYM(delay, "snd_pcm_delay");
            SYM(avail_update, "snd_pcm_avail_update");
            SYM(recover, "snd_pcm_recover");
            SYM(drop, "snd_pcm_drop");
            SYM(prepare, "snd_pcm_prepare");
            SYM(close, "snd_pcm_close");
#undef SYM
            *(void **)(&A.get_params) = dlsym(A.lib, "snd_pcm_get_params");
            *(void **)(&A.strerror) = dlsym(A.lib, "snd_strerror");
            if (bad) {
                A.why = "alsa_symbols";
                /* not dlclose'd: a library that ran its constructors may not like being unloaded */
            } else {
                A.ok = 1;
            }
        }
    }
    r = A.ok ? 0 : -1;
    if (why) *why = A.ok ? NULL : A.why;
    pthread_mutex_unlock(&A.mu);
    return r;
}

void cd_pcm_disable(const char *why)
{
    pthread_mutex_lock(&A.mu);
    if (!A.disabled) {
        A.disabled = 1;
        if (A.ok || !A.why) A.why = why;
    }
    pthread_mutex_unlock(&A.mu);
}

int cd_pcm_usable(const char **why)
{
    int ok;
    pthread_mutex_lock(&A.mu);
    ok = A.ok && !A.disabled;
    if (why) *why = ok ? NULL : (A.why ? A.why : "alsa_load");
    pthread_mutex_unlock(&A.mu);
    return ok;
}

int cd_pcm_loaded(void)
{
    int ok;
    pthread_mutex_lock(&A.mu);
    ok = A.ok;
    pthread_mutex_unlock(&A.mu);
    return ok;
}

int cd_pcm_busy(void) { return __atomic_load_n(&g_busy, __ATOMIC_SEQ_CST) > 0; }

void cd_pcm_set_test(const char *device, const char *lock_root)
{
    if (device) g_test_device = device;
    if (lock_root) g_lock_root = lock_root;
}

int cd_pcm_device_name_ok(const char *s)
{
    size_t len = s ? strlen(s) : 0, i;
    if (!len || len > 127) return 0;
    for (i = 0; i < len; i++) {
        char c = s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strchr("_:,.=+-", c)))
            return 0;
    }
    return 1;
}

const char *cd_pcm_device(const cd_pcm_route_t *r) { return g_test_device ? g_test_device : r->device; }

void cd_pcm_lock_path(const cd_pcm_route_t *r, char *buf, size_t cap)
{
    snprintf(buf, cap, "%s/%s", g_lock_root, r->lock_file);
}

/* ---------------------------------------------------------------------------------------------------------
 * The lock rule. Derived from check_lock() of mgu-lampa native/audio_bridge.c:
 *   SPDX-License-Identifier: MIT
 *   Copyright (c) 2026 Leon Pllana
 * (THIRD_PARTY_NOTICES.md). Existing locks belong to the shared audio infrastructure: never repair, replace,
 * unlink or take ownership of one. Only our newly created own lock can receive group-write permission after the
 * stock plugin created it. Changed here: the two rules (STRICT as ML, ADOPT for the MediaSink device), plain libc
 * calls, and the result recorded for the report. */
int cd_pcm_lock_check(const char *path, long smartx_gid, cd_lock_rule rule, int after, int was_missing, cd_pcm_lock *li)
{
    struct stat st;
    int fd, gid_ok = smartx_gid >= 0 && (gid_t)smartx_gid == getegid();
    li->state = "missing";
    li->uid = li->gid = -1;
    li->mode = 0;
    li->detail = NULL;
    if (rule == CD_LOCK_STRICT && !gid_ok) { li->detail = "gid"; return -1; }
    fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) {
        if (errno == ELOOP) { li->detail = "symlink"; return -1; }
        if (errno != ENOENT) { li->detail = "foreign"; return -1; }
        if (!after) {
            if (rule == CD_LOCK_ADOPT && !gid_ok) { li->detail = "missing_gid"; return -1; }
            return 1;
        }
        if (rule == CD_LOCK_ADOPT) return 0;   /* still none: nothing of anybody's to protect */
        li->detail = "foreign";                /* STRICT: the plugin always makes one */
        return -1;
    }
    if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode) || st.st_nlink != 1) {
        close(fd);
        li->detail = "foreign";
        return -1;
    }
    li->uid = (long)st.st_uid;
    li->gid = (long)st.st_gid;
    li->mode = (unsigned)(st.st_mode & 07777);
    if (after && was_missing && st.st_uid == geteuid() && gid_ok && (gid_t)smartx_gid == st.st_gid) {
        /* ours, made by this open */
        if (li->mode == 0640 && fchmod(fd, 0660) == 0 && fstat(fd, &st) == 0) li->mode = (unsigned)(st.st_mode & 07777);
        li->state = "made";
    } else if (st.st_uid != geteuid()) {
        li->state = "foreign";
    } else {
        li->state = "ok";
    }
    close(fd);
    if (rule == CD_LOCK_ADOPT && !(after && was_missing)) return 0; /* an existing lock: used as it is */
    if ((gid_t)st.st_gid != (gid_t)smartx_gid) { li->detail = "gid"; return -1; }
    if (li->mode != 0660) { li->detail = "foreign"; return -1; }
    return 0;
}

/* --------------------------------------------------------------------------------------------------------- */

void cd_pcm_expand(const int16_t *in, int16_t *out, long frames, int ch, int fill_all)
{
    long i;
    int c;
    for (i = 0; i < frames; i++) {
        int16_t l = in[2 * i], r = in[2 * i + 1];
        for (c = 0; c < ch; c += 2) {
            int on = fill_all || c == 0;
            out[i * ch + c] = on ? l : 0;
            if (c + 1 < ch) out[i * ch + c + 1] = on ? r : 0;
        }
    }
}

int cd_pcm_open(cd_pcm **out, const cd_pcm_route_t *r, int latency_us, cd_pcm_info *info, const char **reason)
{
    cd_pcm *p;
    snd_pcm_t *h = NULL;
    int e;
    *out = NULL;
    *reason = "alsa_load";
    if (!cd_pcm_usable(NULL)) return -ENOSYS;
    *reason = "device_open";
    if (!(p = calloc(1, sizeof *p))) return -ENOMEM;
    p->ch = r->channels;
    if (p->ch != 2 && !(p->x = malloc((size_t)WRITE_MAX * (size_t)p->ch * sizeof *p->x))) { free(p); return -ENOMEM; }
    BUSY_IN();
    e = A.open(&h, cd_pcm_device(r), A_PLAYBACK, A_NONBLOCK);
    BUSY_OUT();
    if (e < 0 || !h) {
        free(p->x);
        free(p);
        return e < 0 ? e : -ENODEV;
    }
    *reason = "params";
    BUSY_IN();
    e = A.set_params(h, A_S16_LE, A_RW_INTERLEAVED, (unsigned)r->channels, CD_PCM_RATE, r->soft_resample, (unsigned)latency_us);
    BUSY_OUT();
    if (e < 0) {
        BUSY_IN();
        A.close(h);
        BUSY_OUT();
        free(p->x);
        free(p);
        return e;
    }
    info->channels = r->channels;
    info->buffer_frames = (int)((int64_t)latency_us * CD_PCM_RATE / 1000000);
    info->period_frames = info->buffer_frames / 4;
    if (A.get_params) {
        unsigned long b = 0, pe = 0;
        BUSY_IN();
        e = A.get_params(h, &b, &pe);
        BUSY_OUT();
        if (e >= 0 && b > 0 && pe > 0 && b < 10 * CD_PCM_RATE && pe <= b) {
            info->buffer_frames = (int)b;
            info->period_frames = (int)pe;
        }
    }
    if (info->period_frames < 1) info->period_frames = 1;
    p->h = h;
    *reason = NULL;
    *out = p;
    return 0;
}

long cd_pcm_write(cd_pcm *p, const int16_t *stereo, long frames)
{
    long r;
    if (frames <= 0) return 0;
    if (frames > WRITE_MAX) frames = WRITE_MAX;
    if (p->ch != 2) cd_pcm_expand(stereo, p->x, frames, p->ch, PCM_SINK_FILL_ALL);
    BUSY_IN();
    r = A.writei(p->h, p->ch != 2 ? (const void *)p->x : (const void *)stereo, (unsigned long)frames);
    BUSY_OUT();
    return r;
}

int cd_pcm_delay(cd_pcm *p, long *frames)
{
    int r;
    long d = 0;
    BUSY_IN();
    r = A.delay(p->h, &d);
    BUSY_OUT();
    *frames = r < 0 ? 0 : d;
    return r < 0 ? r : 0;
}

long cd_pcm_avail(cd_pcm *p)
{
    long r;
    BUSY_IN();
    r = A.avail_update(p->h);
    BUSY_OUT();
    return r;
}

int cd_pcm_recover(cd_pcm *p, int err)
{
    int r;
    BUSY_IN();
    r = A.recover(p->h, err, 1);
    BUSY_OUT();
    return r < 0 ? r : 0;
}

int cd_pcm_flush(cd_pcm *p)
{
    int r;
    BUSY_IN();
    A.drop(p->h);
    r = A.prepare(p->h);
    BUSY_OUT();
    return r < 0 ? r : 0;
}

void cd_pcm_close(cd_pcm *p)
{
    if (!p) return;
    BUSY_IN();
    A.drop(p->h);
    A.close(p->h);
    BUSY_OUT();
    free(p->x);
    free(p);
}

const char *cd_pcm_strerror(int err)
{
    const char *s = NULL;
    if (A.strerror) s = A.strerror(err);
    return s ? s : strerror(err < 0 ? -err : err);
}
