/* SPDX-License-Identifier: MIT */
#include "vdec.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "log.h"
#include "msdk.h"

struct cd_vdec {
    cd_dec_kind kind;
    AVCodecContext *av;   /* software */
    cd_msdk *hw;          /* hardware */
    const char *hw_fail;  /* hw_timeout | hw_open | NULL */
};

static int g_hw_timeouts; /* __atomic */
static int g_hw_disabled; /* __atomic: a driver call never returned, software only from then on */

static int hw_disabled(void) { return __atomic_load_n(&g_hw_disabled, __ATOMIC_RELAXED); }

void cd_vdec_hw_disable(void) { __atomic_store_n(&g_hw_disabled, 1, __ATOMIC_RELAXED); }

int cd_vdec_hw_timeouts(void) { return __atomic_load_n(&g_hw_timeouts, __ATOMIC_RELAXED); }

const char *cd_vdec_hw_fail(const cd_vdec *d) { return d ? d->hw_fail : NULL; }

void cd_vdec_cfg_defaults(cd_vdec_cfg *c)
{
    memset(c, 0, sizeof *c);
    c->hw_mode = 1;
    c->threads = 2;
    c->mfx_lib = "libmfxhw64.so";
    c->va_lib = "libva.so.1";
    c->va_drm_lib = "libva-drm.so.1";
    c->dri_node = "/dev/dri/renderD128";
    c->plugins_cfg = "/etc/mediasdk/plugins.cfg";
    c->hw_open_timeout_ms = 10000;
}

const char *cd_dec_kind_name(cd_dec_kind k)
{
    return k == CD_DEC_HW ? "hw" : k == CD_DEC_SW ? "sw" : "none";
}

static AVCodecContext *sw_open(const cd_vdec_cfg *cfg, const AVCodecParameters *par, AVRational tb, const char **why)
{
    const AVCodec *codec = avcodec_find_decoder(par->codec_id);
    AVCodecContext *c;
    if (!codec || !(c = avcodec_alloc_context3(codec))) { *why = "sw_alloc"; return NULL; }
    if (avcodec_parameters_to_context(c, par) < 0) { avcodec_free_context(&c); *why = "sw_alloc"; return NULL; }
    c->thread_count = cfg->threads;
    c->thread_type = FF_THREAD_FRAME;
    c->pkt_timebase = tb;
    if (avcodec_open2(c, codec, NULL) < 0) { avcodec_free_context(&c); *why = "sw_open"; return NULL; }
    return c;
}

/* --- watchdog around the hardware probe and open --------------------------------------------
 * cd_msdk_probe / cd_msdk_open (dlopen'ed libva + MSDK init) have no timeout of their own and a wedged
 * driver can block them for ever. They run in a detached helper thread with its own copies of the
 * inputs; the caller waits at most hw_open_timeout_ms and then walks away (software decode). The job is
 * reference-counted: whichever side finishes last frees it, and a session that arrives late is closed.
 * At most one helper exists: the next open waits for an abandoned one (a session stopped while opening),
 * but never past hw_open_timeout_ms after that helper started. */

typedef struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int refs, done;
    cd_vdec_cfg cfg;
    AVCodecParameters *par; /* NULL: start-up probe into caps */
    AVRational tb;
    cd_caps caps;
    cd_msdk *m;
    const char *why;
} hw_job;

static pthread_mutex_t g_hw_mu = PTHREAD_MUTEX_INITIALIZER;
static int64_t g_hw_since; /* g_hw_mu: CLOCK_MONOTONIC ms the running helper started, 0 none */

static int64_t mono_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void hw_slot_free(void)
{
    pthread_mutex_lock(&g_hw_mu);
    g_hw_since = 0;
    pthread_mutex_unlock(&g_hw_mu);
}

int cd_vdec_hw_busy(void)
{
    int busy;
    pthread_mutex_lock(&g_hw_mu);
    busy = g_hw_since != 0;
    pthread_mutex_unlock(&g_hw_mu);
    return busy;
}

/* Takes the one helper slot. NULL, or why not ("aborted", "hw_timeout"). */
static const char *hw_slot_take(const cd_vdec_cfg *cfg)
{
    struct timespec nap = { 0, 20 * 1000000L };
    for (;;) {
        int64_t now = mono_ms(), since;
        if (cfg->abort && *cfg->abort) return "aborted";
        pthread_mutex_lock(&g_hw_mu);
        since = g_hw_since;
        if (!since) g_hw_since = now;
        pthread_mutex_unlock(&g_hw_mu);
        if (!since) return NULL;
        if (now - since >= cfg->hw_open_timeout_ms) return "hw_timeout";
        nanosleep(&nap, NULL);
    }
}

static void hw_job_unref(hw_job *j)
{
    int last;
    pthread_mutex_lock(&j->mu);
    last = --j->refs == 0;
    pthread_mutex_unlock(&j->mu);
    if (!last) return;
    if (j->m) cd_msdk_free(j->m); /* abandoned: the session arrived after the caller left (helper thread only) */
    avcodec_parameters_free(&j->par);
    pthread_mutex_destroy(&j->mu);
    pthread_cond_destroy(&j->cv);
    free(j);
}

static void *hw_job_main(void *arg)
{
    hw_job *j = arg;
    const char *why = "hw_open";
    cd_msdk *m = NULL;
    int late;
    if (j->par) m = cd_msdk_open(&j->cfg, j->par, j->tb, &why);
    else { cd_msdk_probe(&j->cfg, &j->caps); why = "probe"; }
    pthread_mutex_lock(&j->mu);
    j->m = m;
    j->why = why;
    j->done = 1;
    late = j->refs == 1;
    pthread_cond_broadcast(&j->cv);
    pthread_mutex_unlock(&j->mu);
    hw_job_unref(j);
    if (late) cd_log("vdec: an abandoned hardware open returned after the watchdog (%s); closed", m ? "ok" : why);
    hw_slot_free(); /* only now: closing a late session can block as well */
    return NULL;
}

/* Probe (par NULL, result in *caps) or open. Opens return the session or NULL with *why; the probe
 * returns NULL and *why is NULL on success. */
static cd_msdk *hw_watched(const cd_vdec_cfg *cfg, const AVCodecParameters *par, AVRational tb, cd_caps *caps, const char **why)
{
    hw_job *j;
    pthread_t th;
    pthread_attr_t at;
    pthread_condattr_t ca;
    cd_msdk *m = NULL;
    const char *res = hw_slot_take(cfg);
    int started;
    if (!res) {
        int64_t end = mono_ms() + cfg->hw_open_timeout_ms;
        j = calloc(1, sizeof *j);
        if (!j) { hw_slot_free(); *why = "oom"; return NULL; }
        j->cfg = *cfg;
        j->cfg.abort = NULL; /* belongs to the session, which may be gone before the helper */
        j->tb = tb;
        if (caps) j->caps = *caps;
        if (par) {
            j->par = avcodec_parameters_alloc();
            if (!j->par || avcodec_parameters_copy(j->par, par) < 0) {
                avcodec_parameters_free(&j->par);
                free(j);
                hw_slot_free();
                *why = "oom";
                return NULL;
            }
        }
        j->refs = 2;
        pthread_mutex_init(&j->mu, NULL);
        pthread_condattr_init(&ca);
        pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
        pthread_cond_init(&j->cv, &ca);
        pthread_condattr_destroy(&ca);
        pthread_attr_init(&at);
        pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
        started = pthread_create(&th, &at, hw_job_main, j) == 0;
        pthread_attr_destroy(&at);
        if (!started) { j->refs = 1; hw_job_unref(j); hw_slot_free(); *why = "thread"; return NULL; }
        pthread_mutex_lock(&j->mu);
        /* 100 ms slices: the session's abort (stop) ends the wait early */
        while (!j->done && !res) {
            int64_t left = end - mono_ms();
            struct timespec ts;
            if (cfg->abort && *cfg->abort) { res = "aborted"; break; }
            if (left <= 0) { res = "hw_timeout"; break; }
            if (left > 100) left = 100;
            clock_gettime(CLOCK_MONOTONIC, &ts);
            ts.tv_nsec += (long)left * 1000000L;
            ts.tv_sec += ts.tv_nsec / 1000000000L;
            ts.tv_nsec %= 1000000000L;
            pthread_cond_timedwait(&j->cv, &j->mu, &ts);
        }
        if (!res) {
            m = j->m;
            j->m = NULL;
            if (caps) *caps = j->caps;
            *why = par ? j->why : NULL;
        }
        pthread_mutex_unlock(&j->mu);
        hw_job_unref(j);
        if (!res) return m;
    }
    *why = res;
    if (strcmp(res, "hw_timeout") == 0) {
        __atomic_add_fetch(&g_hw_timeouts, 1, __ATOMIC_RELAXED);
        cd_vdec_hw_disable();
        cd_log("vdec: hardware %s did not return within %d ms: abandoned, software decode from now on",
               par ? "open" : "probe", cfg->hw_open_timeout_ms);
    }
    return NULL;
}

void cd_vdec_probe(const cd_vdec_cfg *cfg, cd_caps *caps)
{
    const char *why = NULL;
    AVRational tb = { 1, 1000 };
    memset(caps, 0, sizeof *caps);
    caps->h264 = caps->sw_h264 = avcodec_find_decoder(AV_CODEC_ID_H264) ? CD_DEC_SW : CD_DEC_NONE;
    caps->hevc = caps->sw_hevc = (cfg->sw_hevc && avcodec_find_decoder(AV_CODEC_ID_HEVC)) ? CD_DEC_SW : CD_DEC_NONE;
    if (!cfg->hw_mode) { snprintf(caps->hw_reason, sizeof caps->hw_reason, "off"); return; }
    hw_watched(cfg, NULL, tb, caps, &why);
    if (why) snprintf(caps->hw_reason, sizeof caps->hw_reason, "%s", strcmp(why, "hw_timeout") == 0 ? "probe_timeout" : why);
}

void cd_vdec_caps_now(const cd_caps *probed, cd_caps *now)
{
    *now = *probed;
    if (!hw_disabled()) return;
    now->h264 = probed->sw_h264;
    now->hevc = probed->sw_hevc;
    if (probed->hw_ok) snprintf(now->hw_reason, sizeof now->hw_reason, "hw_timeout");
    now->hw_ok = 0;
}

cd_vdec *cd_vdec_open(const cd_vdec_cfg *cfg, const cd_caps *caps, const AVCodecParameters *par,
                      AVRational tb, int allow_hw, const char **why)
{
    cd_dec_kind k = par->codec_id == AV_CODEC_ID_H264 ? caps->h264 : par->codec_id == AV_CODEC_ID_HEVC ? caps->hevc : CD_DEC_NONE;
    int sw_ok = par->codec_id == AV_CODEC_ID_H264 || (par->codec_id == AV_CODEC_ID_HEVC && cfg->sw_hevc);
    cd_vdec *d;
    *why = "unsupported";
    if (k == CD_DEC_NONE) return NULL;
    if (!(d = calloc(1, sizeof *d))) { *why = "oom"; return NULL; }
    if (k == CD_DEC_HW && allow_hw) {
        if (hw_disabled()) {
            *why = "hw_timeout"; /* an earlier driver call never returned: do not queue behind it */
        } else {
            d->hw = hw_watched(cfg, par, tb, NULL, why);
            if (d->hw) { d->kind = CD_DEC_HW; return d; }
            if (strcmp(*why, "aborted") == 0) { free(d); return NULL; } /* stopping: no software open either */
        }
        d->hw_fail = strcmp(*why, "hw_timeout") == 0 ? "hw_timeout" : "hw_open";
        cd_log("vdec: hardware open failed (%s), software fallback", *why);
    }
    if (!sw_ok) { free(d); return NULL; }
    d->av = sw_open(cfg, par, tb, why);
    if (!d->av) { free(d); return NULL; }
    d->kind = CD_DEC_SW;
    return d;
}

cd_dec_kind cd_vdec_kind(const cd_vdec *d) { return d ? d->kind : CD_DEC_NONE; }

int cd_vdec_send(cd_vdec *d, const AVPacket *pkt)
{
    return d->hw ? cd_msdk_send(d->hw, pkt) : avcodec_send_packet(d->av, pkt);
}

int cd_vdec_receive(cd_vdec *d, AVFrame *fr)
{
    return d->hw ? cd_msdk_receive(d->hw, fr) : avcodec_receive_frame(d->av, fr);
}

void cd_vdec_flush(cd_vdec *d)
{
    if (d->hw) cd_msdk_flush(d->hw);
    else avcodec_flush_buffers(d->av);
}

void cd_vdec_free(cd_vdec **pd)
{
    cd_vdec *d = *pd;
    if (!d) return;
    if (d->hw) cd_msdk_free(d->hw);
    if (d->av) avcodec_free_context(&d->av);
    free(d);
    *pd = NULL;
}
