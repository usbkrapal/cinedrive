/* SPDX-License-Identifier: MIT */
#include "player.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/imgutils.h>
#include <libavutil/pixdesc.h>
#include <libswscale/swscale.h>

#include "adts.h"
#include "aring.h"
#include "card.h"
#include "id3tag.h"
#include "atrans.h"
#include "json.h"
#include "log.h"
#include "mgvf.h"
#include "pcm.h"
#include "quiet.h"
#include "source.h"

#define AVIO_BUF 65536
#define MAX_AFILES 2            /* cut files on disk: the one MediaPlayer plays and the next one */
#define CUT_HOLE_MS 200         /* a cut ends where the packet times leave the sound by more than this */
#define CUT_LATE_MS 500         /* no sound this close after the asked position: nothing to cut now */
#define QUIET_MARGIN_MS 100     /* quiet switch (docs/PLAYER.md §4.3): the window is the switch time plus this, the
                                   switch begins at its first half (so a switch time off by up to half of it still
                                   falls in the window) */
#define QUIET_LEAD_MS 400       /* the switch not sooner than this after the ask (the reply and the UI's timer) */
#define QUIET_DECODE_MS 20000   /* at most this much sound decoded per ask */
#define QUIET_PREROLL_MS 100    /* decoded before the range too: the first AAC frame of a decoder is half missing */
#define MEM_HYST_MB 100         /* a larger queue cap only this far above its MemAvailable threshold */
#define EV_BUF 16384
#define RAWQ_MAX_BYTES (8 * 1024 * 1024) /* compressed non-AAC audio waiting for the transcoder: */
#define RAWQ_MAX_MS 20000                 /*   a burst buffer only, the transcoder is far faster than the film */
#define ATR_START_MS 5000                 /* transcoded track: finished AAC ahead before the queued compressed sound
                                             counts toward the start threshold (the UI's first cut takes >= 3 s
                                             from up to 2 s ahead, packages/platform/media_audio_bridge.js) */
#define ATR_FAIL_MAX 8                    /* a track that never gave AAC in this session: chain errors in a row, */
#define ATR_QUIET_MS 8000                 /*   or this much of its film time sent with at least half of it refused
                                             by the decoder: the track cannot play (unsupported_audio_codec) */
/* 0.1.7 PCM output (docs/PLAYER.md §4.3b) */
#define PCM_RETAIN_MS 300                 /* decoded sound kept behind the clock / the heard position */
#define PCM_TOL_US 20000                  /* a position this close to a block counts as in it (align) */
#define PCM_SLEW_DIV 8                    /* the clock moves 1/8 of a small difference per reading */
#define PCM_STATS_LOG_MS 10000            /* `pcm: stats` log line */
#define PCM_WRITE_MAX 4096                /* frames per write */

int64_t cd_now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

void cd_config_defaults(cd_config *c)
{
    memset(c, 0, sizeof *c);
    c->mgvf_path = "/dev/shm/mgu-video-cinedrive";
    c->mgvf_create = 1;
    c->mgvf_owner = -1;
    c->media_dir = "/run/cinedrive-media";
    c->max_w = 1280;
    c->max_h = 720;
    c->vq_max_ms = 300000;
    c->vq_max_bytes = 192 * 1024 * 1024;
    c->vq_max_pkts = 24000;
    c->start_ms = 10000;
    c->start_soft_wait_ms = 8000;
    c->start_soft_ms = 5000;
    c->mid_mem_mb = 1500;
    c->mid_mem_bytes = 64 * 1024 * 1024;
    c->low_mem_mb = 600;
    c->low_mem_bytes = 16 * 1024 * 1024;
    c->meminfo_path = "/proc/meminfo";
    c->audio_max_bytes = 32 * 1024 * 1024;
    c->cut_max_bytes = 24 * 1024 * 1024;
    c->audio_keep_behind_ms = 5000;
    c->net_retry_ms = 120000;
    c->probe_bytes = 5 * 1024 * 1024;
    c->probe_ms = 3000;
    c->dec_threads = 2;
    cd_vdec_cfg_defaults(&c->vdec);
    c->caps = NULL;
    c->idle_close_ms = 60000;
    c->open_timeout_ms = 120000;
    c->http_connect_ms = 0;
    c->http_header_ms = 0;
    c->http_idle_ms = 0;
    c->stop_timeout_ms = 3000;
    c->progress_ms = 500;
    c->pcm_ring_ms = 3000;
    c->pcm_latency_us = 160000;
    c->pcm_start_ms = 300;
    c->pcm_start_hold_ms = 1500;
    c->pcm_open_timeout_ms = 5000;
    c->pcm_call_timeout_ms = 2000;
    c->pcm_stall_ms = 2000;
    c->pcm_retry_ms = 5000;
    c->pcm_rawq_max_bytes = 32 * 1024 * 1024;
    c->smartx_gid = -1;
}

typedef struct qpkt {
    AVPacket *pkt;
    int64_t pts_ms, end_ms;
    unsigned gen;
    struct qpkt *next;
} qpkt;

/* One AAC packet with its ADTS header, kept in RAM until it is 5 s behind the position. */
typedef struct apkt {
    struct apkt *next;
    int64_t ms, end_ms;
    size_t len;
    uint8_t data[];
} apkt;

/* One compressed packet of a track that is turned into AAC (docs/PLAYER.md §4.3a), waiting for the audio thread. */
typedef struct rpkt {
    struct rpkt *next;
    AVPacket *pkt;
    unsigned agen;                  /* audio_gen when it was read */
    int64_t ms, end_ms;
} rpkt;

/* What the clock rules remember per audio file (and once for ticks without a fileId). */
typedef struct {
    int64_t last_elapsed;           /* last accepted reading, -1 none */
    int64_t back_ms, fwd_ms;        /* sums of the backward / forward corrections applied */
} clkrec;

/* A finished file made by cd_player_audio_cut. It never changes. */
typedef struct {
    int id;
    int stale;                      /* made before the last seek: its ticks are ignored */
    int64_t start_ms, until_ms;
    size_t bytes;
    clkrec clk;
    char path[CD_CUT_PATH];
} afile;

enum { CK_ROUTE, CK_STATE, CK_TIME, CK_FILE, CK_REPEAT, CK_FAR, CK_BUDGET, CK__COUNT };
static const char *const CK_NAMES[CK__COUNT] = { "route", "state", "time", "file", "repeat", "far", "budget" };

/* audioOut states (PLAYER_CLIENT.md §2.0) */
enum { PS_OFF, PS_OPENING, PS_READY, PS_PLAYING, PS_PAUSED, PS_FAILED, PS_LOST, PS_ENDED, PS_NONE };
static const char *const PS_NAMES[] = { "off", "opening", "ready", "playing", "paused", "failed", "lost", "ended", "none" };

typedef struct {
    uint64_t opens, written, silence, late, xruns, recover_fails, starves, stalls, snaps;
    int64_t starve_ms, delay_ms, drift_ms;
} pcm_stats;

struct cd_player {
    cd_config cfg;
    cd_emit_fn emit;
    void *ud;
    pthread_mutex_t mu;
    pthread_cond_t cv;

    /* --- guarded by mu --- */
    cd_state state;
    int intent_play, autoplay, first_buffered;
    int video_on;
    unsigned video_epoch;
    int reconnecting;
    volatile int abort;
    char url[2049];
    char user[129], pass[257];
    int has_auth;
    int64_t start_ms;
    int audio_track_req;
    int nlangs;               /* cd_open_args */
    cd_lang langs[CD_LANGS_MAX];
    unsigned seek_gen;
    int64_t seek_target;
    int seek_resync;                /* this seek_gen is a video resync (video on mid-session), not a user seek */
    int vconsumed;                  /* packets of the current seek_gen left the queue (shown, decoded or dropped) */
    qpkt *qh, *qt;
    int qn;
    size_t qbytes;
    int64_t q_last_end;
    int eof;
    int clk_run;
    int64_t clk_media, clk_mono;
    int offset_ms;
    int64_t duration_ms, last_shown_ms, frame_dur_ms;
    uint64_t decoded, shown, dropped, dec_errors;
    uint32_t mgvf_seq;
    size_t vq_cap;                  /* byte cap in use: vq_max_bytes, or low_mem_bytes when memory is short */
    apkt *ah, *at;                  /* AAC store, in stream order */
    int an;
    size_t abytes;
    int64_t a_until;                /* end of the last audio packet taken since the last seek (stored, or queued for
                                       the transcoder), INT64_MIN none */
    rpkt *rh, *rt;                  /* transcode: compressed packets for the audio thread */
    int rn;
    size_t rbytes;
    int a_done;                     /* transcode: the audio thread has turned everything up to the input's end into AAC */
    uint64_t a_dropped;             /* transcode: packets dropped because the audio thread was too far behind */
    uint64_t a_failures;            /* transcode: errors of the decoder/encoder chain (each resets it) */
    cd_at_stats atst;               /* copied by the audio thread */
    unsigned audio_gen;             /* counts user seeks (not video resyncs) */
    afile afiles[MAX_AFILES];       /* oldest first */
    int nafiles, afile_id;
    clkrec clk_nofile;
    uint64_t clock_why[CK__COUNT];
    int64_t clock_back_ms;
    int64_t last_time_emit, suspended_at;
    char sdir[512];
    uint8_t atag[CD_ID3_MAX];       /* the session's ID3 tag for the car's media display (open), atag_len 0 none */
    size_t atag_len;
    cd_dec_kind dec_kind;           /* decoder in use */
    int degraded;                   /* flags.degraded: hardware expected for this codec, software in use */
    char audio_player[16];          /* last MediaPlayer state reported by the UI */
    uint64_t clock_ticks, clock_ignored;
    const char *degraded_reason;    /* hw_timeout | hw_open | hw_failed while degraded */
    int64_t opened_at, buffering_since, last_progress;
    int muted;                      /* wedged: no more events from this player */
    int wedged, released, reap_done;
    cd_net_stats net;               /* __atomic: written by demux (source), read by tick */

    /* --- thread-owned --- */
    pthread_t demux_th, vout_th, audio_th;
    int demux_started, vout_started, audio_started;
    cd_source src;
    AVIOContext *avio;
    AVFormatContext *fmt;
    int vidx, aidx;
    int64_t base_ms;
    AVRational vtb, atb;
    cd_vdec *dec;                   /* opened by demux before vout starts, then vout-owned */
    struct SwsContext *sws;         /* vout */
    uint8_t *conv[4];
    int conv_ls[4], conv_w, conv_h;
    int out_w, out_h, out_matrix, out_range, mgvf_ready;
    cd_mgvf mgvf;                   /* vout (opened by demux) */
    cd_aac_cfg aac;                 /* demux */
    int aac_framed, aac_need_check;
    cd_atrans *atr;                 /* non-NULL: the track is turned into AAC by the audio thread (set in resolve) */
    const char *atr_codec;          /* its codec's name (static string), the detail if it cannot play */
    int64_t a_next_us;              /* film time after the last AAC packet read, INT64_MIN unknown */
    int64_t audio_skip_until;       /* after a seek or video resync: packets up to here are in the store */
    int64_t mem_checked;            /* control thread */

    /* --- 0.1.7 PCM output (docs/PLAYER.md §4.3b); guarded by mu unless noted --- */
    int pcm_mode;                   /* open audioRoute "pcm" */
    int pcm_track;                  /* -1 not known yet, 0 the film has no sound, 1 it has */
    cd_aring *ring;                 /* decoded sound (own lock); made at open, freed at teardown */
    int pcm_on;                     /* the UI's gate (audioOut) */
    const cd_pcm_route_t *pcm_route;     /* the route asked for */
    const cd_pcm_route_t *pcm_dev_route; /* the route of the open device */
    unsigned pcm_epoch;             /* seeks, gate and route changes: the writer drops and starts again */
    int pcm_st;                     /* PS_*: the last audioOut event */
    const char *pcm_reason;
    int pcm_err;
    cd_pcm_lock pcm_lock;
    int pcm_lock_valid;
    int pcm_dev_open;
    int pcm_buffer_ms, pcm_period_ms;
    int64_t pcm_hold_since;         /* start hold: the buffered condition first met while the open runs */
    int64_t pcm_call_since;         /* __atomic: CLOCK_MONOTONIC ms an ALSA call began, 0 none */
    int pcm_call_open;              /* __atomic: that call is the open */
    int pcm_stuck;                  /* the watchdog fired: this session's writer never touches the device again */
    int64_t pcm_fail_at;            /* the last failed open or write (retry after pcm_retry_ms) */
    int aclk_valid;                 /* the clock follows the heard position */
    int snap_pending;               /* one reading beyond the snap limit was seen */
    int64_t pcm_ring_ms_now;        /* status: decoded sound ahead of the heard position */
    pcm_stats pst;
    int card_id;
    char card_path[CD_CUT_PATH];    /* the current car card, "" none */
    pthread_t pcm_th;               /* started by demux; read after its join */
    int pcm_started;
};

/* ------------------------------------------------------------------------------------------ */
/* events                                                                                       */

/* mu held (every caller). */
static void emit_jw(cd_player *p, cd_jw *w, int coalescable)
{
    if (p->muted) return; /* abandoned after a stuck stop: a fresh player talks to the UI now */
    if (cd_jw_end(w) < 0) { cd_log("event too large, dropped"); return; }
    p->emit(p->ud, w->buf, coalescable);
}

static void flags_json(cd_player *p, cd_jw *w)
{
    char buf[160];
    snprintf(buf, sizeof buf, "{\"videoGated\":%s,\"reconnecting\":%s,\"degraded\":%s}",
             p->video_on ? "false" : "true", p->reconnecting ? "true" : "false",
             p->degraded ? "true" : "false");
    cd_jw_raw(w, "flags", buf);
}

static int64_t clock_pos(cd_player *p)
{
    return p->clk_run ? p->clk_media + (cd_now_ms() - p->clk_mono) : p->clk_media;
}

static void clock_set(cd_player *p, int64_t ms)
{
    p->clk_media = ms;
    p->clk_mono = cd_now_ms();
}

static void set_state(cd_player *p, cd_state to, const char *reason)
{
    char buf[512];
    cd_jw w;
    cd_state from = p->state;
    if (from == CD_ST_PLAYING && to != CD_ST_PLAYING) { p->clk_media = clock_pos(p); p->clk_run = 0; }
    if (to == CD_ST_PLAYING && from != CD_ST_PLAYING) { p->clk_mono = cd_now_ms(); p->clk_run = 1; }
    if (to == CD_ST_SUSPENDED) p->suspended_at = cd_now_ms();
    if (to == CD_ST_BUFFERING && from != CD_ST_BUFFERING) p->buffering_since = cd_now_ms();
    p->state = to;
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "state");
    cd_jw_str(&w, "state", cd_state_name(to));
    cd_jw_str(&w, "from", cd_state_name(from));
    if (reason) cd_jw_str(&w, "reason", reason);
    flags_json(p, &w);
    emit_jw(p, &w, 0);
    pthread_cond_broadcast(&p->cv);
}

/* mu held. Returns new state, CD_TR_STAY or CD_TR_INVALID. */
static int sess_event(cd_player *p, cd_event ev, const char *reason)
{
    int to = cd_sm_next(p->state, ev);
    if (to >= 0) set_state(p, (cd_state)to, reason ? reason : cd_event_name(ev));
    return to;
}

static void emit_flags_locked(cd_player *p)
{
    char buf[256];
    cd_jw w;
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "flags");
    flags_json(p, &w);
    emit_jw(p, &w, 0);
}

/* mu held. Fatal for the session: error event, then state Error. */
static void fail_locked(cd_player *p, const char *code, const char *detail, int retriable)
{
    char buf[512];
    cd_jw w;
    if (p->state == CD_ST_ERROR || p->state == CD_ST_IDLE) return;
    cd_log("session error: %s (%s)", code, detail ? detail : "-");
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "error");
    cd_jw_str(&w, "code", code);
    cd_jw_bool(&w, "retriable", retriable);
    if (detail) cd_jw_str(&w, "detail", detail);
    emit_jw(p, &w, 0);
    sess_event(p, CD_EV_FAIL, code);
}

static void fail(cd_player *p, const char *code, const char *detail, int retriable)
{
    pthread_mutex_lock(&p->mu);
    fail_locked(p, code, detail, retriable);
    pthread_mutex_unlock(&p->mu);
}

static void timedwait_ms(cd_player *p, int ms)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    ts.tv_nsec += (long)ms * 1000000L;
    ts.tv_sec += ts.tv_nsec / 1000000000L;
    ts.tv_nsec %= 1000000000L;
    pthread_cond_timedwait(&p->cv, &p->mu, &ts);
}

/* ------------------------------------------------------------------------------------------ */
/* packet queue (mu held)                                                                       */

static void q_free(qpkt *q)
{
    av_packet_free(&q->pkt);
    free(q);
}

static qpkt *q_pop(cd_player *p)
{
    qpkt *q = p->qh;
    if (!q) return NULL;
    p->qh = q->next;
    if (!p->qh) p->qt = NULL;
    p->qn--;
    p->qbytes -= (size_t)q->pkt->size;
    if (q->gen == p->seek_gen) p->vconsumed = 1;
    return q;
}

static void q_flush(cd_player *p)
{
    qpkt *q;
    while ((q = q_pop(p))) q_free(q);
    p->q_last_end = -1;
}

static int q_full(cd_player *p)
{
    if (p->qn >= p->cfg.vq_max_pkts || p->qbytes >= p->vq_cap) return 1;
    return p->qh && p->q_last_end - p->qh->pts_ms >= p->cfg.vq_max_ms;
}

/* Where playback goes on: while Seeking the clock still shows the old place. */
static int64_t play_pos(cd_player *p)
{
    return p->state == CD_ST_SEEKING ? p->seek_target : clock_pos(p);
}

static int64_t buffered_ms(cd_player *p)
{
    int64_t ahead;
    if (!p->qh) return 0;
    ahead = p->q_last_end - play_pos(p);
    return ahead > 0 ? ahead : 0;
}

/* End of the stored sound minus the position. */
static int64_t audio_lead_ms(cd_player *p)
{
    int64_t ahead = p->at ? p->at->end_ms - play_pos(p) : 0;
    return ahead > 0 ? ahead : 0;
}

/* What can be played with picture and sound from here. A transcoded track: once ATR_START_MS of made AAC
 * is ahead, the compressed sound queued for the audio thread counts too (it turns into AAC far faster than
 * the film plays), so a start, seek or track switch does not wait for 10 s of encoding. */
static int64_t lead_ms(cd_player *p)
{
    int64_t v = buffered_ms(p), a;
    if (p->aidx < 0) return v;
    if (p->pcm_mode) {
        /* pcm: the compressed sound read so far (it turns into PCM far faster than the film plays); the ring is
         * checked on its own, and only while a device takes from it (check_buffered) */
        a = p->a_until != INT64_MIN ? p->a_until - play_pos(p) : 0;
        if (a < 0) a = 0;
        return a < v ? a : v;
    }
    a = audio_lead_ms(p);
    if (p->atr && a >= ATR_START_MS && p->rh && p->a_until != INT64_MIN && p->a_until - play_pos(p) > a)
        a = p->a_until - play_pos(p);
    return a < v ? a : v;
}

static int start_need_ms(cd_player *p)
{
    int cap = p->cfg.vq_max_ms * 3 / 4;
    return p->cfg.start_ms < cap ? p->cfg.start_ms : cap;
}

static int astore_full(cd_player *p)
{
    return p->abytes + (size_t)p->an * sizeof(apkt) >= (size_t)p->cfg.audio_max_bytes;
}

static int rawq_full(cd_player *p)
{
    /* pcm: the compressed queue is the read-ahead (the ring holds only seconds): its own byte cap, the video
     * queue's time cap */
    if (p->pcm_mode)
        return p->rbytes >= (size_t)p->cfg.pcm_rawq_max_bytes || (p->rh && p->rt->end_ms - p->rh->ms >= p->cfg.vq_max_ms);
    return p->rbytes >= RAWQ_MAX_BYTES || (p->rh && p->rt->end_ms - p->rh->ms >= RAWQ_MAX_MS);
}

/* All the sound up to the input's end is in the store (a transcoded track: also through the audio thread). */
static int audio_eof(cd_player *p)
{
    return p->eof && (!p->atr || (p->a_done && !p->rh));
}

/* The demuxer waits. A full audio store alone counts only with enough picture queued: a file with its
 * sound far ahead of the picture must not stop the picture (audio_packet drops sound then). */
static int demux_full(cd_player *p)
{
    return q_full(p) || ((astore_full(p) || rawq_full(p)) && buffered_ms(p) >= start_need_ms(p));
}

/* pcm: the ring holds all it can, so the audio thread waits for the writer; with the file read to its end
 * (near the end of a film), nothing more can come before Playing: that counts as the sound's end here. */
static int pcm_ring_full(cd_player *p)
{
    return p->pcm_mode && p->ring && cd_aring_full(p->ring);
}

static void check_buffered(cd_player *p)
{
    int need, soft;
    if (p->state != CD_ST_BUFFERING || p->abort || (!p->qh && !p->eof)) return;
    need = start_need_ms(p);
    soft = p->cfg.start_soft_ms < need ? p->cfg.start_soft_ms : need;
    /* Soft rule: a slow link, or a sound track with a hole or an early end, must not hold the film. */
    /* (not demux_full: a full transcoder queue says nothing about the sound that is ready) */
    if (!((p->eof && (audio_eof(p) || pcm_ring_full(p))) || q_full(p) || (astore_full(p) && buffered_ms(p) >= need) || lead_ms(p) >= need
          || (cd_now_ms() - p->buffering_since >= p->cfg.start_soft_wait_ms && buffered_ms(p) >= soft))) {
        p->pcm_hold_since = 0;
        return;
    }
    if (p->pcm_mode && p->pcm_track > 0 && p->intent_play && (p->first_buffered || p->autoplay)) {
        /* pcm (docs/PLAYER.md §4.3b): the ring counts only while a device takes from it, so nothing that does
         * not play holds the film; an open in progress holds the start for up to pcm_start_hold_ms, so the first
         * frame and the first sample start together. After the soft wait nothing of this holds. */
        int64_t now = cd_now_ms();
        int over = now - p->buffering_since >= p->cfg.start_soft_wait_ms;
        if (!over && p->pcm_dev_open && !p->pcm_stuck && !audio_eof(p)
            && cd_aring_ahead_ms(p->ring, play_pos(p) * 1000) < p->cfg.pcm_start_ms) return;
        if (!over && p->pcm_on && p->pcm_st == PS_OPENING && !p->pcm_stuck) {
            if (!p->pcm_hold_since) p->pcm_hold_since = now;
            if (now - p->pcm_hold_since < p->cfg.pcm_start_hold_ms) return;
        }
    }
    p->pcm_hold_since = 0;
    if (!p->first_buffered && !p->autoplay) sess_event(p, CD_EV_BUFFERED_READY, "buffered");
    else sess_event(p, p->intent_play ? CD_EV_BUFFERED_PLAY : CD_EV_BUFFERED_PAUSE, "buffered");
    p->first_buffered = 1;
}

/* A new read position (user seek or video resync): nothing queued or "at the end" counts any more. */
static void bump_gen_locked(cd_player *p)
{
    p->seek_gen++;
    q_flush(p);
    p->eof = 0;
    pthread_cond_broadcast(&p->cv);
}

/* ------------------------------------------------------------------------------------------ */
/* audio: AAC packets in RAM, finished ADTS files on request (ADR-0004, docs/PLAYER.md §4.3)     */

/* mu held. Frees packets that ended before `before`. */
static void astore_trim(cd_player *p, int64_t before)
{
    apkt *n;
    while ((n = p->ah) && n->end_ms < before) {
        p->ah = n->next;
        if (!p->ah) p->at = NULL;
        p->an--;
        p->abytes -= n->len;
        free(n);
    }
}

static void rawq_clear(cd_player *p)
{
    rpkt *r;
    while ((r = p->rh)) {
        p->rh = r->next;
        av_packet_free(&r->pkt);
        free(r);
    }
    p->rt = NULL;
    p->rn = 0;
    p->rbytes = 0;
}

static void astore_clear(cd_player *p) { astore_trim(p, INT64_MAX); rawq_clear(p); p->a_until = INT64_MIN; p->a_done = 0; }

/* mu held. Deletes the oldest files until `keep` are left. */
static void afiles_prune(cd_player *p, int keep)
{
    while (p->nafiles > keep) {
        unlink(p->afiles[0].path);
        p->nafiles--;
        memmove(&p->afiles[0], &p->afiles[1], (size_t)p->nafiles * sizeof p->afiles[0]);
    }
}

/* mu held. The session's own directory; tried again at a cut if it could not be made at open. */
static int make_sdir(cd_player *p)
{
    /* process-wide counter: an abandoned player's session dir may still exist (stop_ev) */
    static int session_counter;
    if (p->sdir[0]) return 0;
    if (p->wedged || p->abort) return -1;
    snprintf(p->sdir, sizeof p->sdir, "%s/s%d-%d", p->cfg.media_dir, (int)getpid(),
             __atomic_add_fetch(&session_counter, 1, __ATOMIC_RELAXED));
    if (mkdir(p->sdir, 0711) == 0) {
        if (chmod(p->sdir, 0711) == 0) return 0;
        rmdir(p->sdir);
    }
    cd_log("audio: cannot create session dir (%s)", strerror(errno));
    p->sdir[0] = '\0';
    return -1;
}

static int write_all(int fd, const uint8_t *b, size_t n)
{
    while (n) {
        ssize_t k = write(fd, b, n);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return -1;
        b += k;
        n -= (size_t)k;
    }
    return 0;
}

/* Floor of a / 1000 (times before the film's start are negative: the encoder's priming). */
static int64_t us_to_ms(int64_t us) { return us >= 0 ? us / 1000 : -((-us + 999) / 1000); }

/* demux: one packet of a transcoded track (docs/PLAYER.md §4.3a) goes to the audio thread. Its times only
 * decide what a video resync skips; the AAC packets get theirs from the decoded sound. */
static void raw_packet(cd_player *p, AVPacket *pkt, unsigned gen)
{
    const AVCodecParameters *ap = p->fmt->streams[p->aidx]->codecpar;
    int64_t ts = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts, us;
    rpkt *r;
    if (pkt->duration > 0) us = av_rescale_q(pkt->duration, p->atb, (AVRational){ 1, 1000000 });
    else us = 0;
    if (us <= 0 || us > 10000000) { /* none, or garbage (an overflowing rescale) */
        if (ap->frame_size > 0 && ap->sample_rate > 0) us = (int64_t)ap->frame_size * 1000000 / ap->sample_rate;
        else us = 32000;
    }
    ts = cd_at_film_us(ts, p->atb, p->base_ms * 1000); /* INT64_MIN: no time, or a garbage one */
    if (ts != INT64_MIN) p->a_next_us = ts;
    else if (p->a_next_us == INT64_MIN) return;
    if (p->audio_skip_until != INT64_MIN) {
        /* a video resync re-reads from an earlier keyframe: these went to the audio thread already */
        if (us_to_ms(p->a_next_us + us / 2) < p->audio_skip_until) { p->a_next_us += us; return; }
        p->audio_skip_until = INT64_MIN;
    }
    r = calloc(1, sizeof *r);
    if (!r || !(r->pkt = av_packet_alloc())) { free(r); fail(p, "out_of_memory", "audio", 0); return; }
    av_packet_move_ref(r->pkt, pkt);
    r->ms = us_to_ms(p->a_next_us);
    r->end_ms = us_to_ms(p->a_next_us + us);
    p->a_next_us += us;
    pthread_mutex_lock(&p->mu);
    if (gen != p->seek_gen || p->abort || rawq_full(p)) {
        if (gen == p->seek_gen && !p->abort) p->a_dropped++; /* the picture is short and the audio thread far behind */
        pthread_mutex_unlock(&p->mu);
        av_packet_free(&r->pkt);
        free(r);
        return;
    }
    r->agen = p->audio_gen;
    if (p->rt) p->rt->next = r; else p->rh = r;
    p->rt = r;
    p->rn++;
    p->rbytes += (size_t)r->pkt->size;
    p->a_until = r->end_ms;
    pthread_cond_broadcast(&p->cv);
    pthread_mutex_unlock(&p->mu);
}

/* mu held: AAC packets made by the audio thread go into the store (in order, after what is there). */
static void astore_add_locked(cd_player *p, apkt *list)
{
    apkt *n;
    for (; list; list = n) {
        n = list->next;
        list->next = NULL;
        if (p->at) p->at->next = list; else p->ah = list;
        p->at = list;
        p->an++;
        p->abytes += list->len;
    }
}

/* mu held: the decoded sound behind the clock is dropped (play_pos: the seek target while Seeking, so the
 * keyframe-to-target pre-roll never fills the ring), also while no device takes from it. */
static void pcm_trim_locked(cd_player *p)
{
    if (p->ring) cd_aring_set_floor(p->ring, play_pos(p) * 1000 - PCM_RETAIN_MS * 1000LL);
}

/* audio thread, mu not held: the transcoder's PCM blocks into the ring (waits for room). 1 when any came out. */
static int pcm_put_blocks(cd_player *p, unsigned agen, int16_t *blk)
{
    int n, any = 0;
    int64_t us;
    while ((n = cd_at_receive_pcm(p->atr, blk, CD_AT_FRAME, &us)) > 0) {
        any = 1;
        for (;;) {
            int r;
            pthread_mutex_lock(&p->mu);
            if (p->abort || agen != p->audio_gen) { pthread_mutex_unlock(&p->mu); return any; } /* cd_at_reset drops the rest */
            pcm_trim_locked(p);
            pthread_mutex_unlock(&p->mu);
            r = cd_aring_put(p->ring, agen, blk, n, us);
            if (r != 1) break; /* stored, stale, or behind the clock */
            cd_aring_wait_space(p->ring, 50);
        }
    }
    return any;
}

/* The audio thread of a transcoded track: compressed packets -> cd_atrans -> AAC packets into the store.
 * Nothing waits for it but the start of the film (lead_ms counts the stored sound); the demuxer waits on
 * its queue only with enough picture queued (demux_full), so the picture never waits for the sound. */
static void *audio_main(void *arg)
{
    cd_player *p = arg;
    uint8_t *ob = malloc(CD_AT_PKT_MAX);
    int16_t *pblk = malloc(CD_AT_FRAME * 2 * sizeof(int16_t));
    unsigned my_agen;
    int64_t base_us;
    int fail_run = 0;               /* chain errors in a row */
    int ever_out = 0;               /* AAC came out in this session: damage later never ends the film */
    int quiet_pkts = 0;             /* packets sent ... */
    int64_t quiet_ms = INT64_MIN;   /* ... from this film time on ... */
    uint64_t quiet_err0 = 0;        /* ... and the decoder's error count then */
    int64_t r_ms = 0, r_end = 0;
    if (!ob || !pblk) { free(ob); free(pblk); fail(p, "out_of_memory", "audio", 0); return NULL; }
    pthread_setname_np(pthread_self(), "cd-audio"); /* its CPU is measured on its own (integration.py) */
    pthread_mutex_lock(&p->mu);
    my_agen = p->audio_gen;
    base_us = p->base_ms * 1000;
    while (!p->abort) {
        rpkt *r;
        apkt *head = NULL, *tail = NULL;
        int64_t us, dur;
        int n, err, end, sent, pcm_any;
        if (p->state == CD_ST_ERROR) { timedwait_ms(p, 100); continue; }
        if (my_agen != p->audio_gen) {
            my_agen = p->audio_gen;
            pthread_mutex_unlock(&p->mu);
            cd_at_reset(p->atr);
            pthread_mutex_lock(&p->mu);
            if (p->ring && my_agen == p->audio_gen) cd_aring_reset(p->ring, my_agen, play_pos(p) * 1000 - PCM_RETAIN_MS * 1000LL);
            fail_run = quiet_pkts = 0;
            quiet_ms = INT64_MIN;
            quiet_err0 = p->atst.errors;
            continue;
        }
        r = p->rh;
        end = !r && p->eof && !p->a_done;
        if (!r && !end) { timedwait_ms(p, 50); continue; }
        if (r && !p->pcm_mode && astore_full(p)) { timedwait_ms(p, 50); continue; } /* trimmed as the film goes on */
        if (r) {
            p->rh = r->next;
            if (!p->rh) p->rt = NULL;
            p->rn--;
            p->rbytes -= (size_t)r->pkt->size;
            if (r->agen != my_agen) {
                av_packet_free(&r->pkt);
                free(r);
                continue;
            }
            p->a_done = 0;
        }
        pthread_mutex_unlock(&p->mu);
        sent = r != NULL;
        if (r) { r_ms = r->ms; r_end = r->end_ms; }
        err = cd_at_send(p->atr, r ? r->pkt : NULL, base_us);
        if (r) { av_packet_free(&r->pkt); free(r); }
        pcm_any = p->pcm_mode && err >= 0 ? pcm_put_blocks(p, my_agen, pblk) : 0;
        while (!p->pcm_mode && (n = cd_at_receive(p->atr, ob, CD_AT_PKT_MAX, &us, &dur)) > 0) {
            apkt *a = malloc(sizeof *a + (size_t)n);
            if (!a) { err = AVERROR(ENOMEM); break; }
            memcpy(a->data, ob, (size_t)n);
            a->next = NULL;
            a->len = (size_t)n;
            a->ms = us_to_ms(us);
            a->end_ms = us_to_ms(us + dur);
            if (tail) tail->next = a; else head = a;
            tail = a;
        }
        pthread_mutex_lock(&p->mu);
        cd_at_stats_get(p->atr, &p->atst);
        if (head || pcm_any) {
            ever_out = 1;
            fail_run = 0;
        } else if (sent) {
            if (quiet_ms == INT64_MIN) { quiet_ms = r_ms; quiet_pkts = 0; quiet_err0 = p->atst.errors; }
            quiet_pkts++;
        }
        if (err < 0) {
            char e[64];
            av_strerror(err, e, sizeof e);
            p->a_failures++;
            fail_run++;
            if (fail_run <= 3 || p->a_failures % 100 == 0) /* not one line per packet */
                cd_log("audio: transcoder error (%s), its chain starts again (%llu so far)", e, (unsigned long long)p->a_failures);
            if (err == AVERROR(ENOMEM)) fail_locked(p, "out_of_memory", "audio", 0);
            else if (!ever_out && fail_run >= ATR_FAIL_MAX) fail_locked(p, "unsupported_audio_codec", p->atr_codec, 0);
            pthread_mutex_unlock(&p->mu);
            cd_at_reset(p->atr);
            pthread_mutex_lock(&p->mu);
        } else if (!ever_out && sent && quiet_ms != INT64_MIN && r_end - quiet_ms >= ATR_QUIET_MS
                   && (p->atst.errors - quiet_err0) * 2 >= (uint64_t)quiet_pkts) {
            /* the decoder refuses this track (opening it again after errors in a row did not help) */
            fail_locked(p, "unsupported_audio_codec", p->atr_codec, 0);
        }
        if (my_agen == p->audio_gen && !p->abort) {
            astore_add_locked(p, head);
            head = NULL;
            if (end && !p->rh && p->eof) p->a_done = 1;
            check_buffered(p);
            pthread_cond_broadcast(&p->cv);
        }
        while (head) { apkt *x = head->next; free(head); head = x; }
    }
    pthread_mutex_unlock(&p->mu);
    free(ob);
    free(pblk);
    return NULL;
}

/* ------------------------------------------------------------------------------------------ */
/* 0.1.7 PCM output: the "cd-pcm" writer thread and the audio-master clock (docs/PLAYER.md §4.3b, §5)       */

static const cd_pcm_route_t *pcm_ev_route(cd_player *p) { return p->pcm_dev_route ? p->pcm_dev_route : p->pcm_route; }

/* mu held: one audioOut event naming route r (NULL: none); records the state for status. dev: with
 * bufferMs/periodMs. */
static void pcm_emit_r_locked(cd_player *p, const cd_pcm_route_t *r, int st, const char *reason, int err, int dev)
{
    char buf[1024], tmp[256];
    cd_jw w;
    p->pcm_st = st;
    p->pcm_reason = reason;
    p->pcm_err = err;
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "audioOut");
    cd_jw_str(&w, "state", PS_NAMES[st]);
    if (r) {
        cd_jw_str(&w, "route", r->name);
        cd_jw_str(&w, "device", cd_pcm_device(r));
    } else {
        cd_jw_null(&w, "route");
        cd_jw_null(&w, "device");
    }
    if (reason) cd_jw_str(&w, "reason", reason);
    if (err) cd_jw_int(&w, "err", err);
    if (dev) {
        cd_jw_int(&w, "bufferMs", p->pcm_buffer_ms);
        cd_jw_int(&w, "periodMs", p->pcm_period_ms);
    }
    if (p->pcm_lock_valid && (st == PS_READY || (st == PS_FAILED && reason && strcmp(reason, "smartx_lock") == 0))) {
        const cd_pcm_lock *l = &p->pcm_lock;
        int n = snprintf(tmp, sizeof tmp, "{\"state\":\"%s\",\"uid\":", l->state);
        n += l->uid >= 0 ? snprintf(tmp + n, sizeof tmp - (size_t)n, "%ld", l->uid) : snprintf(tmp + n, sizeof tmp - (size_t)n, "null");
        n += snprintf(tmp + n, sizeof tmp - (size_t)n, ",\"gid\":");
        n += l->gid >= 0 ? snprintf(tmp + n, sizeof tmp - (size_t)n, "%ld", l->gid) : snprintf(tmp + n, sizeof tmp - (size_t)n, "null");
        n += l->uid >= 0 ? snprintf(tmp + n, sizeof tmp - (size_t)n, ",\"mode\":\"%04o\"", l->mode)
                         : snprintf(tmp + n, sizeof tmp - (size_t)n, ",\"mode\":null");
        if (l->detail) snprintf(tmp + n, sizeof tmp - (size_t)n, ",\"detail\":\"%s\"}", l->detail);
        else snprintf(tmp + n, sizeof tmp - (size_t)n, "}");
        cd_jw_raw(&w, "lock", tmp);
    }
    emit_jw(p, &w, 0);
}

/* mu held: as pcm_emit_r_locked for the open device's route, else the gate's route. */
static void pcm_emit_locked(cd_player *p, int st, const char *reason, int err, int dev)
{
    pcm_emit_r_locked(p, pcm_ev_route(p), st, reason, err, dev);
}

static void call_begin(cd_player *p, int open)
{
    __atomic_store_n(&p->pcm_call_open, open, __ATOMIC_SEQ_CST);
    __atomic_store_n(&p->pcm_call_since, cd_now_ms(), __ATOMIC_SEQ_CST);
}

static void call_end(cd_player *p) { __atomic_store_n(&p->pcm_call_since, 0, __ATOMIC_SEQ_CST); }

/* mu held: the clock follows the heard film position (heard_ms, true at CLOCK_MONOTONIC mono_ms). A difference
 * beyond max(80, 2 periods) on two readings in a row moves the clock there at once (a snap), a smaller one 1/8 per
 * reading; re-anchored at mono_ms. */
static void clock_from_audio_locked(cd_player *p, int64_t heard_ms, int64_t mono_ms)
{
    int64_t cur, d, snap, step;
    if (p->state != CD_ST_PLAYING || !p->clk_run || !p->aclk_valid) return;
    cur = p->clk_media + (mono_ms - p->clk_mono);
    d = heard_ms - cur;
    snap = 2 * (int64_t)p->pcm_period_ms > 80 ? 2 * (int64_t)p->pcm_period_ms : 80;
    p->pst.drift_ms = d;
    if (d > snap || d < -snap) {
        if (p->snap_pending) {
            p->clk_media = heard_ms;
            p->clk_mono = mono_ms;
            p->snap_pending = 0;
            p->pst.snaps++;
            if (p->pst.snaps <= 5 || p->pst.snaps % 100 == 0) cd_log("pcm: clock snapped by %lld ms", (long long)d);
            pthread_cond_broadcast(&p->cv);
        } else {
            p->snap_pending = 1;
        }
        return;
    }
    p->snap_pending = 0;
    step = d / PCM_SLEW_DIV;
    if (!step && d) step = d > 0 ? 1 : -1;
    p->clk_media = cur + step;
    p->clk_mono = mono_ms;
}

static void pcm_log_stats(cd_player *p)
{
    cd_log("pcm: stats written=%llu silence=%llu late=%llu xruns=%llu starves=%llu stalls=%llu snaps=%llu delay_ms=%lld drift_ms=%lld",
           (unsigned long long)p->pst.written, (unsigned long long)p->pst.silence, (unsigned long long)p->pst.late,
           (unsigned long long)p->pst.xruns, (unsigned long long)p->pst.starves, (unsigned long long)p->pst.stalls,
           (unsigned long long)p->pst.snaps, (long long)p->pst.delay_ms, (long long)p->pst.drift_ms);
}

/* mu held: closes the device (unlocked around the call); the clock runs free from here. */
static void pcm_close_locked(cd_player *p, cd_pcm **dev)
{
    cd_pcm *d = *dev;
    *dev = NULL;
    p->pcm_dev_open = 0;
    p->aclk_valid = 0;
    p->snap_pending = 0;
    p->pcm_ring_ms_now = 0;
    if (d) {
        pthread_mutex_unlock(&p->mu);
        call_begin(p, 0);
        cd_pcm_close(d);
        call_end(p);
        pthread_mutex_lock(&p->mu);
    }
    pthread_cond_broadcast(&p->cv);
}

/* mu held, after an unlocked open of route r: 1 when the gate no longer wants r (off, another route) or the film
 * left the states a device may be open in. Gate off: event off for r (the state recorded for status leaves
 * opening); another route: nothing, that route's open reports for itself. */
static int pcm_gate_moved_locked(cd_player *p, const cd_pcm_route_t *r)
{
    cd_state st = p->state;
    int closing = st == CD_ST_SUSPENDED || st == CD_ST_ERROR || st == CD_ST_IDLE || st == CD_ST_ENDED;
    if (p->pcm_on && p->pcm_route == r && !closing) return 0;
    if (!p->pcm_on || closing) pcm_emit_r_locked(p, r, PS_OFF, NULL, 0, 0);
    return 1;
}

/* The writer: the ring -> libasound, one device at a time; under mu, released around every ALSA call and every
 * ring copy. After every re-lock: abort, a stuck call (the watchdog fired) or a new epoch first. */
static void *pcm_main(void *arg)
{
    cd_player *p = arg;
    cd_pcm *dev = NULL;
    cd_pcm_info info;
    int16_t *buf = malloc(PCM_WRITE_MAX * 2 * sizeof(int16_t));
    unsigned my_epoch;
    int64_t w_end = 0;              /* 48 kHz film sample number after the last frame written */
    int64_t last_heard = 0, moved_at = 0, stats_at;
    int writing = 0;                /* the device holds sound of this run */
    int reprefill = 0;              /* after an xrun: fill again from w_end (the clock follows) */
    int moved = 0;                  /* the heard position moved in this run */
    int at_end = 0;
    int64_t hd_smp = 0, hd_mono = 0;  /* the last heard reading (film sample) and its CLOCK_MONOTONIC ms */
    int64_t run_s0 = 0, run_t0 = 0; /* where and when this run's first write began (the pacing guard) */
    int unpaced = 0;                /* this run's device took data faster than real time: the clock runs free */
    memset(&info, 0, sizeof info);
    if (!buf) { fail(p, "out_of_memory", "pcm", 0); return NULL; }
    pthread_setname_np(pthread_self(), "cd-pcm");
    pthread_mutex_lock(&p->mu);
    my_epoch = p->pcm_epoch;
    stats_at = cd_now_ms();
    while (!p->abort) {
        cd_state st = p->state;
        int64_t now = cd_now_ms();
        int closing = st == CD_ST_SUSPENDED || st == CD_ST_ERROR || st == CD_ST_IDLE || st == CD_ST_ENDED;
        long av, k;
        int n, got, err = 0, aeof;
        cd_aring_rd rd;
        if (p->pcm_stuck) {
            /* a call came back after the watchdog: close, never touch the clock (aclk_valid stays 0) */
            if (dev) {
                cd_pcm *d = dev;
                dev = NULL;
                pthread_mutex_unlock(&p->mu);
                call_begin(p, 0);
                cd_pcm_close(d);
                call_end(p);
                pthread_mutex_lock(&p->mu);
            }
            p->pcm_dev_open = 0;
            p->aclk_valid = 0;
            timedwait_ms(p, 200);
            continue;
        }
        if (dev && (!p->pcm_on || p->pcm_route != p->pcm_dev_route || closing)) {
            pcm_close_locked(p, &dev);
            if (p->abort || p->pcm_stuck) continue;
            writing = 0;
            cd_log("pcm: closed (%s)", !p->pcm_on ? "off" : closing ? cd_state_name(st) : "route");
            pcm_log_stats(p);
            pcm_emit_locked(p, PS_OFF, NULL, 0, 0);
            p->pcm_dev_route = NULL;
            continue;
        }
        if (!dev) {
            const char *why = NULL, *reason = NULL;
            const cd_pcm_route_t *r = p->pcm_route;
            long gid = p->cfg.smartx_gid;
            char lpath[512];
            cd_pcm_lock lb, la;
            cd_pcm *d = NULL;
            int missing, e, lr;
            if (!p->pcm_on || !r || closing) {
                /* the gate went on just before the film ended or failed: nothing will be opened, say so */
                if (p->pcm_on && r && p->pcm_st == PS_OPENING) pcm_emit_r_locked(p, r, PS_OFF, NULL, 0, 0);
                timedwait_ms(p, 100);
                continue;
            }
            if (!cd_pcm_usable(&why)) {
                if (p->pcm_st != PS_FAILED || p->pcm_reason != why) pcm_emit_locked(p, PS_FAILED, why, 0, 0);
                timedwait_ms(p, 500);
                continue;
            }
            if (p->pcm_fail_at && now < p->pcm_fail_at + p->cfg.pcm_retry_ms) {
                int64_t left = p->pcm_fail_at + p->cfg.pcm_retry_ms - now;
                timedwait_ms(p, left > 100 ? 100 : (int)left);
                continue;
            }
            p->pcm_lock_valid = 0;
            pcm_emit_r_locked(p, r, PS_OPENING, NULL, 0, 0);
            pthread_mutex_unlock(&p->mu);
            cd_pcm_lock_path(r, lpath, sizeof lpath);
            missing = cd_pcm_lock_check(lpath, gid, r->rule, 0, 0, &lb);
            if (missing < 0) {
                pthread_mutex_lock(&p->mu);
                if (p->abort || p->pcm_stuck) continue;
                if (pcm_gate_moved_locked(p, r)) continue;
                p->pcm_lock = lb;
                p->pcm_lock_valid = 1;
                p->pcm_fail_at = cd_now_ms();
                cd_log("pcm: lock refused route=%s (%s)", r->name, lb.detail ? lb.detail : "-");
                pcm_emit_r_locked(p, r, PS_FAILED, "smartx_lock", 0, 0);
                continue;
            }
            call_begin(p, 1);
            e = cd_pcm_open(&d, r, p->cfg.pcm_latency_us, &info, &reason);
            call_end(p);
            /* even a failed open may have made the plugin's lock: only our own new one is given 0660 */
            lr = cd_pcm_lock_check(lpath, gid, r->rule, 1, missing == 1, &la);
            pthread_mutex_lock(&p->mu);
            p->pst.opens++;
            if (p->abort || p->pcm_stuck || (e == 0 && pcm_gate_moved_locked(p, r))) {
                /* stopping, stuck, or the gate went off / to another route during the open: this outcome is
                 * nobody's answer any more (the next open, if any, reports its own) */
                if (d) {
                    pthread_mutex_unlock(&p->mu);
                    call_begin(p, 0);
                    cd_pcm_close(d);
                    call_end(p);
                    pthread_mutex_lock(&p->mu);
                }
                continue;
            }
            if (e < 0 && pcm_gate_moved_locked(p, r)) continue;
            p->pcm_lock = la;
            p->pcm_lock_valid = 1;
            if (e < 0) {
                p->pcm_fail_at = cd_now_ms();
                cd_log("pcm: open failed route=%s (%s %d: %s)", r->name, reason ? reason : "?", e, cd_pcm_strerror(e));
                pcm_emit_r_locked(p, r, PS_FAILED, reason ? reason : "device_open", e, 0);
                continue;
            }
            if (lr < 0) {
                pthread_mutex_unlock(&p->mu);
                call_begin(p, 0);
                cd_pcm_close(d);
                call_end(p);
                pthread_mutex_lock(&p->mu);
                if (p->abort || p->pcm_stuck || pcm_gate_moved_locked(p, r)) continue;
                p->pcm_fail_at = cd_now_ms();
                cd_log("pcm: lock refused after the open route=%s (%s)", r->name, la.detail ? la.detail : "-");
                pcm_emit_r_locked(p, r, PS_FAILED, "smartx_lock", 0, 0);
                continue;
            }
            dev = d;
            p->pcm_dev_route = r;
            p->pcm_dev_open = 1;
            p->pcm_buffer_ms = (int)((int64_t)info.buffer_frames * 1000 / CD_PCM_RATE);
            p->pcm_period_ms = (int)((int64_t)info.period_frames * 1000 / CD_PCM_RATE);
            cd_log("pcm: open route=%s device=%s ch=%d buffer_ms=%d period_ms=%d lock=%s gid=%ld", r->name, cd_pcm_device(r),
                   info.channels, p->pcm_buffer_ms, p->pcm_period_ms, la.state, gid);
            pcm_emit_locked(p, PS_READY, NULL, 0, 1);
            writing = reprefill = at_end = 0;
            my_epoch = p->pcm_epoch;
            check_buffered(p); /* the start hold may end now */
            pthread_cond_broadcast(&p->cv);
            continue;
        }
        if (my_epoch != p->pcm_epoch) {
            /* a seek, or the gate went off and on: drop, start again at the clock */
            my_epoch = p->pcm_epoch;
            if (writing) {
                pthread_mutex_unlock(&p->mu);
                call_begin(p, 0);
                cd_pcm_flush(dev);
                call_end(p);
                pthread_mutex_lock(&p->mu);
            }
            writing = reprefill = at_end = 0;
            p->aclk_valid = 0;
            continue;
        }
        if (st != CD_ST_PLAYING) {
            /* Paused, Buffering, Seeking, Ready, Reconnecting: dropped and prepared, the device stays open */
            if (writing) {
                long d = 0;
                pthread_mutex_unlock(&p->mu);
                call_begin(p, 0);
                cd_pcm_delay(dev, &d);
                cd_pcm_flush(dev);
                call_end(p);
                pthread_mutex_lock(&p->mu);
                writing = reprefill = 0;
                if (p->abort || p->pcm_stuck) continue;
                cd_log("pcm: drop (%s), %ld frames queued", cd_state_name(p->state), d);
            }
            p->aclk_valid = 0;
            at_end = 0;
            if (p->pcm_st == PS_PLAYING || p->pcm_st == PS_ENDED) pcm_emit_locked(p, PS_PAUSED, NULL, 0, 0);
            if (p->state != CD_ST_PLAYING && my_epoch == p->pcm_epoch && !p->abort) timedwait_ms(p, 50);
            continue;
        }
        if (at_end) { timedwait_ms(p, 50); continue; }
        if (now - stats_at >= PCM_STATS_LOG_MS) { stats_at = now; pcm_log_stats(p); }
        aeof = audio_eof(p);
        memset(&rd, 0, sizeof rd);
        if (!writing) {
            /* start (or again after an xrun): fill the whole buffer from the clock (from w_end after an xrun); the
             * device starts when it is full, so the first sample is heard now */
            int64_t start = reprefill ? w_end : cd_aring_us_to_smp(clock_pos(p) * 1000);
            uint64_t sil = 0, wr = 0;
            pthread_mutex_unlock(&p->mu);
            w_end = start;
            call_begin(p, 0);
            for (;;) {
                /* at most one buffer: a device that never fills (alsa's null slave) cannot keep the writer here */
                if ((long)wr >= info.buffer_frames) break;
                av = cd_pcm_avail(dev);
                if (av < 0) { err = (int)av; break; }
                if (av == 0) break;
                if (av > info.buffer_frames - (long)wr) av = info.buffer_frames - (long)wr;
                n = av > PCM_WRITE_MAX ? PCM_WRITE_MAX : (int)av;
                got = cd_aring_read(p->ring, buf, n, cd_aring_smp_to_us(w_end), PCM_TOL_US, &rd);
                k = cd_pcm_write(dev, buf, n);
                if (k == -EAGAIN) break;
                if (k < 0) { err = (int)k; break; }
                if (got < k) sil += (uint64_t)(k - got);
                w_end += k;
                wr += (uint64_t)k;
                call_begin(p, 0); /* each call is timed on its own */
            }
            call_end(p);
            pthread_mutex_lock(&p->mu);
            if (p->abort || p->pcm_stuck) continue;
            if (my_epoch != p->pcm_epoch) {
                /* a seek or a gate change during the prefill: what it wrote must be dropped too (the epoch branch
                 * flushes only a device that holds sound) */
                if (wr > 0 || err) writing = 1;
                continue;
            }
            p->pst.written += wr;
            p->pst.silence += sil + (uint64_t)rd.hole;
            p->pst.late += (uint64_t)rd.late;
            if (!err) {
                writing = 1;
                moved = 0;
                last_heard = start;
                moved_at = cd_now_ms();
                hd_smp = start;
                hd_mono = moved_at;
                run_s0 = start;
                run_t0 = moved_at;
                unpaced = 0;
                p->aclk_valid = 1;
                if (!reprefill) p->snap_pending = 0;
                reprefill = 0;
                continue;
            }
        } else {
            pthread_mutex_unlock(&p->mu);
            call_begin(p, 0);
            av = cd_pcm_avail(dev);
            call_end(p);
            if (av >= 0 && av < info.period_frames) {
                /* nothing to do yet: sleep up to min(10 ms, half a period), waking on a state change */
                int sl = p->pcm_period_ms / 2 < 10 ? p->pcm_period_ms / 2 : 10;
                pthread_mutex_lock(&p->mu);
                if (p->abort || p->pcm_stuck || my_epoch != p->pcm_epoch || p->state != CD_ST_PLAYING) continue;
                if (cd_now_ms() - moved_at >= p->cfg.pcm_stall_ms) goto stalled;
                timedwait_ms(p, sl < 1 ? 1 : sl);
                continue;
            }
            if (av >= 0) {
                long d = 0;
                int64_t mono = 0, heard;
                /* Pacing guard: a real device takes about 48000 frames/s. One that wants more than 5 % above real
                 * time plus a buffer since this run began (alsa's null slave: always room, delay 0) does not keep
                 * time: it is fed at that limit and the clock runs free for the rest of the run. */
                int64_t allow = run_s0 + (cd_now_ms() - run_t0) * (CD_PCM_RATE / 1000) * 105 / 100 + info.buffer_frames - w_end;
                n = av > PCM_WRITE_MAX ? PCM_WRITE_MAX : (int)av;
                if (n > allow) {
                    n = allow > 0 ? (int)allow : 0;
                    pthread_mutex_lock(&p->mu);
                    if (!unpaced) {
                        unpaced = 1;
                        p->aclk_valid = 0;
                        cd_log("pcm: the device takes sound faster than real time: the clock runs free");
                    }
                    if (n < info.period_frames) {
                        if (p->abort || p->pcm_stuck || my_epoch != p->pcm_epoch || p->state != CD_ST_PLAYING) continue;
                        timedwait_ms(p, 10);
                        continue;
                    }
                    pthread_mutex_unlock(&p->mu);
                }
                got = cd_aring_read(p->ring, buf, n, cd_aring_smp_to_us(w_end), PCM_TOL_US, &rd);
                if (got == 0 && aeof) {
                    pthread_mutex_lock(&p->mu);
                    if (p->abort || p->pcm_stuck || my_epoch != p->pcm_epoch) continue;
                    at_end = 1;
                    p->aclk_valid = 0; /* the device plays out what it has; the picture goes on on the free clock */
                    cd_log("pcm: end of the sound");
                    pcm_emit_locked(p, PS_ENDED, NULL, 0, 0);
                    continue;
                }
                if (got < n && aeof) n = got; /* the last block */
                call_begin(p, 0);
                k = cd_pcm_write(dev, buf, n);
                call_end(p);
                if (k == -EAGAIN) k = 0;
                if (k < 0) err = (int)k;
                if (!err) {
                    w_end += k;
                    call_begin(p, 0);
                    err = cd_pcm_delay(dev, &d);
                    mono = cd_now_ms(); /* read right after the delay call, before the lock */
                    call_end(p);
                }
                pthread_mutex_lock(&p->mu);
                if (p->abort || p->pcm_stuck || my_epoch != p->pcm_epoch) continue;
                if (!err) {
                    p->pst.written += (uint64_t)k;
                    p->pst.silence += (uint64_t)rd.hole;
                    p->pst.late += (uint64_t)rd.late;
                    if (got < k) {
                        /* the ring ran dry before the sound's end: silence keeps the device and the clock going */
                        p->pst.starves++;
                        p->pst.silence += (uint64_t)(k - got);
                        p->pst.starve_ms += (k - got) * 1000 / CD_PCM_RATE;
                    }
                    p->pst.delay_ms = d * 1000 / CD_PCM_RATE;
                    heard = w_end - d;
                    hd_smp = heard;
                    hd_mono = mono;
                    if (heard != last_heard) {
                        last_heard = heard;
                        moved_at = cd_now_ms();
                        if (!moved) {
                            moved = 1;
                            if (p->pcm_st != PS_PLAYING) {
                                cd_log("pcm: playing route=%s", p->pcm_dev_route ? p->pcm_dev_route->name : "-");
                                pcm_emit_locked(p, PS_PLAYING, NULL, 0, 0);
                            }
                        }
                        if (p->state == CD_ST_PLAYING && !unpaced) clock_from_audio_locked(p, cd_aring_smp_to_us(heard) / 1000, mono);
                    } else if (cd_now_ms() - moved_at >= p->cfg.pcm_stall_ms && p->state == CD_ST_PLAYING) {
                        goto stalled;
                    }
                    cd_aring_release(p->ring, cd_aring_smp_to_us(heard), PCM_RETAIN_MS * 1000LL);
                    p->pcm_ring_ms_now = cd_aring_ahead_ms(p->ring, cd_aring_smp_to_us(heard));
                    continue;
                }
            } else {
                err = (int)av;
                pthread_mutex_lock(&p->mu);
                if (p->abort || p->pcm_stuck || my_epoch != p->pcm_epoch) continue;
            }
        }
        /* mu held, err < 0: an xrun is recovered and filled again from w_end (the clock follows: the picture
         * holds briefly, the sound does not skip); anything else, or a failed recover: failed alsa_write, closed,
         * opened again after pcm_retry_ms */
        {
            int rr;
            if (err == -EPIPE || err == -ESTRPIPE) p->pst.xruns++;
            pthread_mutex_unlock(&p->mu);
            call_begin(p, 0);
            rr = cd_pcm_recover(dev, err);
            call_end(p);
            pthread_mutex_lock(&p->mu);
            if (p->abort || p->pcm_stuck) continue;
            if (rr == 0 && (err == -EPIPE || err == -ESTRPIPE)) {
                if (p->pst.xruns <= 5 || p->pst.xruns % 100 == 0) cd_log("pcm: xrun recovered (%llu so far)", (unsigned long long)p->pst.xruns);
                if (writing) {
                    /* what was queued but not heard is gone with the xrun (an underrun leaves nothing queued): fill
                     * again from where the sound was heard last, moved on by the time since, so it never skips */
                    int64_t est = hd_smp + (cd_now_ms() - hd_mono) * (CD_PCM_RATE / 1000);
                    if (est < w_end) w_end = est > hd_smp ? est : hd_smp;
                }
                writing = 0;
                reprefill = my_epoch == p->pcm_epoch;
                continue;
            }
            p->pst.recover_fails++;
            cd_log("pcm: write failed (%d: %s), device closed", err, cd_pcm_strerror(err));
            pcm_close_locked(p, &dev);
            if (p->abort || p->pcm_stuck) continue;
            writing = 0;
            p->pcm_fail_at = cd_now_ms();
            pcm_emit_locked(p, PS_FAILED, "alsa_write", err, 0);
            p->pcm_dev_route = NULL;
            continue;
        }
    stalled:
        /* mu held: the device takes nothing any more */
        p->pst.stalls++;
        cd_log("pcm: lost: the heard position did not move for %d ms", p->cfg.pcm_stall_ms);
        pcm_close_locked(p, &dev);
        if (p->abort || p->pcm_stuck) continue;
        writing = 0;
        p->pcm_on = 0; /* armed again by audioOut on */
        pcm_emit_locked(p, PS_LOST, "stalled", 0, 0);
        p->pcm_dev_route = NULL;
    }
    if (dev) {
        cd_pcm *d = dev;
        p->pcm_dev_open = 0;
        p->aclk_valid = 0;
        pthread_mutex_unlock(&p->mu);
        call_begin(p, 0);
        cd_pcm_close(d);
        call_end(p);
        pthread_mutex_lock(&p->mu);
        pcm_log_stats(p);
        pcm_emit_locked(p, PS_OFF, NULL, 0, 0);
        p->pcm_dev_route = NULL;
    }
    pthread_mutex_unlock(&p->mu);
    free(buf);
    return NULL;
}

/* demux: one AAC packet read under seek generation `gen` goes into the store. */
static void audio_packet(cd_player *p, AVPacket *pkt, unsigned gen)
{
    int64_t ts = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
    int64_t ms, dur, us;
    size_t n;
    apkt *a;
    if (pkt->size <= 0) return;
    if (p->atr) { raw_packet(p, pkt, gen); return; }
    if (p->aac_need_check) {
        p->aac_need_check = 0;
        p->aac_framed = cd_adts_is_framed(pkt->data, (size_t)pkt->size);
        if (!p->aac_framed) { fail(p, "unsupported_audio_codec", "aac_config_missing", 0); return; }
    }
    /* Not pkt->duration or codecpar->frame_size: the release FFmpeg has no AAC decoder and leaves them
     * empty, and then every packet of a 24 or 32 kHz track looked like a hole. */
    us = cd_aac_packet_us(&p->aac, p->aac_framed, pkt->data, (size_t)pkt->size);
    if (us <= 0) us = 21333;
    dur = (us + 500) / 1000;
    /* For the same reason only the first AAC frame of an MPEG-TS packet (or MKV lace) has a time: the
     * others follow it. Nothing to go by right after a seek: dropped. */
    if (ts != AV_NOPTS_VALUE) {
        int64_t m = av_rescale_q(ts, p->atb, (AVRational){ 1, 1000 }); /* INT64_MIN when it overflows */
        if (m == INT64_MIN || m > CD_AT_SANE_US / 1000 || m < -CD_AT_SANE_US / 1000) ts = AV_NOPTS_VALUE; /* garbage: none */
        else p->a_next_us = (m - p->base_ms) * 1000;
    }
    if (ts == AV_NOPTS_VALUE && p->a_next_us == INT64_MIN) return;
    ms = p->a_next_us / 1000;
    p->a_next_us += us;
    if (p->audio_skip_until != INT64_MIN) {
        /* A video resync re-reads from an earlier keyframe: these packets are in the store already. */
        if (ms + dur / 2 < p->audio_skip_until) return;
        p->audio_skip_until = INT64_MIN;
    }
    n = p->aac_framed ? 0 : CD_ADTS_HDR;
    a = malloc(sizeof *a + n + (size_t)pkt->size);
    if (!a) { fail(p, "out_of_memory", "audio", 0); return; }
    if (n && cd_adts_header(a->data, &p->aac, (size_t)pkt->size) < 0) { free(a); return; } /* oversized frame: skipped */
    memcpy(a->data + n, pkt->data, (size_t)pkt->size);
    a->next = NULL;
    a->ms = ms;
    a->end_ms = ms + dur;
    a->len = n + (size_t)pkt->size;
    pthread_mutex_lock(&p->mu);
    if (gen != p->seek_gen || p->abort || astore_full(p)) {
        pthread_mutex_unlock(&p->mu);
        free(a);
        return;
    }
    if (p->at) p->at->next = a; else p->ah = a;
    p->at = a;
    p->an++;
    p->abytes += a->len;
    p->a_until = a->end_ms;
    pthread_mutex_unlock(&p->mu);
}

/* ------------------------------------------------------------------------------------------ */
/* quiet switch: where the car's switch time is not heard (docs/PLAYER.md §4.3)                 */

int cd_player_quiet_ok(void) { return avcodec_find_decoder(AV_CODEC_ID_AAC) != NULL; }

/* Adds the squared samples of a decoded frame (any of FFmpeg's sample formats, all channels) to b. */
static void frame_energy(const AVFrame *f, cd_qblk *b)
{
    int ch = f->ch_layout.nb_channels, planar = av_sample_fmt_is_planar((enum AVSampleFormat)f->format);
    int planes = planar ? ch : 1, per = planar ? f->nb_samples : f->nb_samples * ch, c, i;
    enum AVSampleFormat fmt = av_get_packed_sample_fmt((enum AVSampleFormat)f->format);
    double s = 0;
    if (ch < 1 || f->nb_samples <= 0) return;
    for (c = 0; c < planes; c++) {
        const uint8_t *d = f->extended_data[c];
        for (i = 0; i < per; i++) {
            double v;
            switch (fmt) {
            case AV_SAMPLE_FMT_FLT: v = ((const float *)d)[i]; break;
            case AV_SAMPLE_FMT_DBL: v = ((const double *)d)[i]; break;
            case AV_SAMPLE_FMT_S16: v = ((const int16_t *)d)[i] / 32768.0; break;
            case AV_SAMPLE_FMT_S32: v = ((const int32_t *)d)[i] / 2147483648.0; break;
            case AV_SAMPLE_FMT_U8: v = (((const uint8_t *)d)[i] - 128) / 128.0; break;
            default: return; /* not a format an AAC decoder gives */
            }
            s += v * v;
        }
    }
    b->sumsq += s;
    b->n += (double)f->nb_samples * ch;
}

/* Decodes n stored ADTS packets (data at off[i], len[i]) into one energy block each. Packets the decoder refuses
 * keep n = 0 (no window crosses them). -1: no decoder, or more than a quarter of the packets refused. */
static int quiet_decode(const uint8_t *data, const size_t *off, const size_t *len, cd_qblk *blk, int n)
{
    const AVCodec *dc = avcodec_find_decoder(AV_CODEC_ID_AAC);
    AVCodecContext *d = dc ? avcodec_alloc_context3(dc) : NULL;
    AVPacket *pkt = av_packet_alloc();
    AVFrame *fr = av_frame_alloc();
    int i, bad = 0, r = -1;
    if (!d || !pkt || !fr) goto out;
    d->thread_count = 1;
    if (avcodec_open2(d, dc, NULL) < 0) goto out;
    for (i = 0; i < n; i++) {
        av_packet_unref(pkt);
        if (av_new_packet(pkt, (int)len[i]) < 0) goto out;
        memcpy(pkt->data, data + off[i], len[i]);
        if (avcodec_send_packet(d, pkt) < 0) { bad++; continue; }
        while (avcodec_receive_frame(d, fr) == 0) {
            frame_energy(fr, &blk[i]);
            av_frame_unref(fr);
        }
        if (blk[i].n <= 0) bad++;
    }
    r = bad * 4 > n ? -1 : 0;
out:
    av_frame_free(&fr);
    av_packet_free(&pkt);
    avcodec_free_context(&d);
    return r;
}

/* Control thread, mu not held. The film time at which the car should switch files so that its switch time
 * (q->hole_ms) falls in the quietest stretch of the stored sound, or INT64_MIN with *why. The packets are copied
 * under the lock and decoded without it (at most QUIET_DECODE_MS of sound). */
static int64_t quiet_switch(cd_player *p, const cd_quiet_args *q, int min_ms, int *db, const char **why)
{
    int win = q->hole_ms + QUIET_MARGIN_MS, n = 0, i;
    int64_t pos, lo, hi, t0;
    unsigned gen;
    size_t total = 0, *off = NULL, *len = NULL;
    uint8_t *data = NULL;
    cd_qblk *blk = NULL;
    cd_quiet_res res;
    apkt *a;
    int64_t out = INT64_MIN;
    *why = "range";
    pthread_mutex_lock(&p->mu);
    if (p->state != CD_ST_PLAYING || p->abort || p->wedged || p->aidx < 0 || !p->at) { pthread_mutex_unlock(&p->mu); return INT64_MIN; }
    pos = clock_pos(p);
    lo = q->from_ms > pos + QUIET_LEAD_MS ? q->from_ms : pos + QUIET_LEAD_MS;
    if (p->at->end_ms - lo - win < min_ms && !audio_eof(p)) {
        /* even the earliest switch leaves less than minMs: short_audio, the UI rotates later with a longer file */
        *why = "short";
        pthread_mutex_unlock(&p->mu);
        return INT64_MIN;
    }
    hi = q->to_ms;
    if (hi > p->at->end_ms - min_ms - win) hi = p->at->end_ms - min_ms - win; /* the new file keeps min_ms */
    if (hi > lo + QUIET_DECODE_MS - win) hi = lo + QUIET_DECODE_MS - win;
    t0 = lo - QUIET_PREROLL_MS;
    for (a = p->ah; hi >= lo && a && a->ms < hi + win; a = a->next)
        if (a->end_ms > t0) { n++; total += a->len; }
    if (n > 0) {
        blk = calloc((size_t)n, sizeof *blk);
        off = malloc((size_t)n * sizeof *off);
        len = malloc((size_t)n * sizeof *len);
        data = malloc(total);
        if (blk && off && len && data) {
            size_t o = 0;
            i = 0;
            for (a = p->ah; a && i < n && a->ms < hi + win; a = a->next) {
                if (a->end_ms <= t0) continue;
                blk[i].ms = a->ms;
                blk[i].end_ms = a->end_ms;
                off[i] = o;
                len[i] = a->len;
                memcpy(data + o, a->data, a->len);
                o += a->len;
                i++;
            }
            n = i;
        } else {
            n = 0;
            *why = "decode";
        }
    }
    gen = p->audio_gen;
    pthread_mutex_unlock(&p->mu);
    if (n > 0 && quiet_decode(data, off, len, blk, n) < 0) { *why = "decode"; n = 0; }
    if (n > 0 && cd_quiet_find(blk, n, lo, hi, win, &res) == 0) {
        pthread_mutex_lock(&p->mu);
        if (gen != p->audio_gen) *why = "stale";
        else if (res.start_ms + QUIET_MARGIN_MS / 2 < clock_pos(p) + QUIET_LEAD_MS / 2) *why = "late"; /* the decode took too long */
        else { *why = NULL; *db = cd_quiet_db(res.level, res.avg); out = res.start_ms + QUIET_MARGIN_MS / 2; }
        pthread_mutex_unlock(&p->mu);
    }
    free(blk);
    free(off);
    free(len);
    free(data);
    return out;
}

const char *cd_player_audio_cut(cd_player *p, int ahead_ms, int min_ms, const cd_quiet_args *q, cd_cut *out,
                                const char **detail)
{
    apkt *a, *first, *last;
    uint8_t *buf, *w;
    unsigned gen;
    size_t tag;
    int64_t now, from, off = 0, sw = INT64_MIN;
    const char *err = NULL;
    afile *f;
    int fd, bad, hole = 0, db = 0;
    memset(out, 0, sizeof *out);
    *detail = NULL;
    pthread_mutex_lock(&p->mu);
    fd = p->pcm_mode;
    pthread_mutex_unlock(&p->mu);
    if (fd) { *detail = "route"; return "bad_state"; } /* 0.1.7 pcm session: no audio files */
    if (q) {
        hole = q->hole_ms < 50 ? 50 : q->hole_ms > 3000 ? 3000 : q->hole_ms;
        {
            cd_quiet_args qa = *q;
            qa.hole_ms = hole;
            sw = quiet_switch(p, &qa, min_ms, &db, &out->quiet_why);
        }
    }
    pthread_mutex_lock(&p->mu);
    if (p->state != CD_ST_PLAYING || p->abort || p->wedged) { err = "bad_state"; goto unlock; }
    if (p->aidx < 0) { err = "no_audio"; *detail = "none"; goto unlock; }
    if (q && out->quiet_why && strcmp(out->quiet_why, "short") == 0) { out->quiet_why = NULL; err = "short_audio"; goto unlock; }
    now = cd_now_ms();
    out->pos_ms = p->clk_media + (now - p->clk_mono);
    from = sw != INT64_MIN ? sw + hole : out->pos_ms + ahead_ms;
    for (first = p->ah; first && first->ms < from - 10; first = first->next) {}
    if (!first || first->ms > from + CUT_LATE_MS) {
        err = "no_audio";
        *detail = !first && audio_eof(p) ? "end" : "ahead";
        goto unlock;
    }
    /* Up to the newest packet, or to a hole in the sound: MediaPlayer would play on right across a
     * hole, and everything after it would be heard too early. Differences of a few ms are rounding. */
    out->bytes = first->len;
    for (last = first; (a = last->next); last = a) {
        int64_t d = a->ms - last->end_ms;
        if (d > 5 || d < -5) off += d;
        if (off > CUT_HOLE_MS || off < -CUT_HOLE_MS) break;
        /* the media tmpfs holds two files (afiles_prune) and their tags: the cut ends early, the next one goes on */
        if (out->bytes + a->len > (size_t)p->cfg.cut_max_bytes) { out->capped = 1; break; }
        out->bytes += a->len;
    }
    out->start_ms = first->ms;
    out->until_ms = last->end_ms;
    out->due_mono_ms = now + (first->ms - out->pos_ms);
    if (sw != INT64_MIN) {
        out->quiet = 1;
        out->quiet_db = db;
        out->switch_ms = first->ms - hole;
        out->switch_due_mono_ms = out->due_mono_ms - hole;
    }
    out->final = audio_eof(p) && !last->next;
    if (!out->final && out->until_ms - out->start_ms < min_ms) { err = "short_audio"; goto unlock; }
    if (make_sdir(p) < 0) { err = "internal"; *detail = "audio_file"; goto unlock; }
    tag = p->atag_len ? p->atag_len + CD_ID3_TIME_MAX : 0;
    buf = malloc(tag + out->bytes);
    if (!buf) { err = "internal"; *detail = "audio_file"; goto unlock; }
    /* the car's media display: title, poster, "start / length" (docs/PLAYER.md §4.3), off without audioTag */
    out->tag_bytes = tag = tag ? cd_id3_for_cut(p->atag, p->atag_len, first->ms, p->duration_ms, buf, tag) : 0;
    for (a = first, w = buf + tag;; a = a->next) {
        memcpy(w, a->data, a->len);
        w += a->len;
        if (a == last) break;
    }
    gen = p->audio_gen;
    out->id = ++p->afile_id;
    snprintf(out->path, sizeof out->path, "%s/a-%d.aac", p->sdir, out->id);
    afiles_prune(p, MAX_AFILES - 1); /* before the write: gives its space back */
    pthread_mutex_unlock(&p->mu);

    fd = open(out->path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0644);
    if (fd < 0) {
        cd_log("audio: cannot create file (%s)", strerror(errno));
        free(buf);
        *detail = "audio_file";
        return "internal";
    }
    bad = fchmod(fd, 0644) < 0 /* readable by the car's MediaPlayer (PLAYER_RESEARCH §5.5) */
        || write_all(fd, buf, tag + out->bytes) < 0;
    if (bad) cd_log("audio: write failed (%s)", strerror(errno));
    if (close(fd) < 0) bad = 1;
    free(buf);
    if (bad) {
        unlink(out->path);
        *detail = "audio_write";
        return "internal";
    }

    pthread_mutex_lock(&p->mu);
    if (gen != p->audio_gen || p->state != CD_ST_PLAYING || p->abort) {
        unlink(out->path);
        err = "bad_state";
        *detail = "stale";
        goto unlock;
    }
    f = &p->afiles[p->nafiles++];
    memset(f, 0, sizeof *f);
    f->id = out->id;
    f->start_ms = out->start_ms;
    f->until_ms = out->until_ms;
    f->bytes = out->bytes;
    f->clk.last_elapsed = -1;
    memcpy(f->path, out->path, sizeof f->path);
unlock:
    pthread_mutex_unlock(&p->mu);
    return err;
}

const char *cd_player_rebuffer(cd_player *p, int *applied, const char **detail)
{
    const char *err = NULL;
    *applied = 0;
    *detail = NULL;
    pthread_mutex_lock(&p->mu);
    if (p->pcm_mode) { err = "bad_state"; *detail = "route"; }
    else if (p->state != CD_ST_PLAYING || p->abort) err = "bad_state";
    else if (!p->eof && !q_full(p) && buffered_ms(p) < start_need_ms(p)) /* a full queue would end Buffering at once */
        *applied = sess_event(p, CD_EV_UNDERRUN, "audio_low") >= 0;
    pthread_mutex_unlock(&p->mu);
    return err;
}

/* ------------------------------------------------------------------------------------------ */
/* video output (vout thread, no lock)                                                          */

static void frame_colour(const AVFrame *fr, int *matrix, int *range)
{
    switch (fr->colorspace) {
    case AVCOL_SPC_BT709: *matrix = 1; break;
    case AVCOL_SPC_BT470BG: case AVCOL_SPC_SMPTE170M: case AVCOL_SPC_FCC: *matrix = 0; break;
    default: *matrix = fr->height >= 720 ? 1 : 0; /* unspecified: HD -> BT.709, SD -> BT.601 */
    }
    *range = (fr->color_range == AVCOL_RANGE_JPEG || fr->format == AV_PIX_FMT_YUVJ420P) ? 1 : 0;
}

static int write_frame(cd_player *p, AVFrame *fr)
{
    int ow = fr->width, oh = fr->height, matrix, range, r;
    int direct;
    if (ow > p->cfg.max_w || oh > p->cfg.max_h) {
        double sx = (double)p->cfg.max_w / ow, sy = (double)p->cfg.max_h / oh, s = sx < sy ? sx : sy;
        ow = (int)(ow * s);
        oh = (int)(oh * s);
    }
    ow &= ~1;
    oh &= ~1;
    if (ow < 16 || oh < 16) return -EINVAL;
    frame_colour(fr, &matrix, &range);
    if (!p->mgvf_ready || ow != p->out_w || oh != p->out_h || matrix != p->out_matrix || range != p->out_range) {
        char buf[1024];
        cd_jw w;
        if ((r = cd_mgvf_configure(&p->mgvf, (uint32_t)ow, (uint32_t)oh, (uint32_t)matrix, (uint32_t)range)) < 0) return r;
        p->mgvf_ready = 1;
        p->out_w = ow; p->out_h = oh; p->out_matrix = matrix; p->out_range = range;
        cd_jw_begin(&w, buf, sizeof buf);
        cd_jw_str(&w, "ev", "video");
        cd_jw_int(&w, "w", ow);
        cd_jw_int(&w, "h", oh);
        cd_jw_str(&w, "path", p->cfg.mgvf_path);
        cd_jw_str(&w, "matrix", matrix ? "bt709" : "bt601");
        cd_jw_str(&w, "range", range ? "full" : "limited");
        cd_jw_bool(&w, "fill", 0);
        pthread_mutex_lock(&p->mu);
        emit_jw(p, &w, 0);
        pthread_mutex_unlock(&p->mu);
    }
    direct = (fr->format == AV_PIX_FMT_YUV420P || fr->format == AV_PIX_FMT_YUVJ420P)
             && ow == fr->width && oh == fr->height;
    if (direct)
        return cd_mgvf_write(&p->mgvf, fr->data[0], fr->linesize[0], fr->data[1], fr->linesize[1], fr->data[2], fr->linesize[2]);
    {
        /* Keep the stream's range. yuvj420p is the same layout as yuv420p; handing it to swscale as
         * yuvj would squeeze full range into 16..235 while the header and the video event say
         * "full". As yuv420p -> yuv420p (equal ranges) swscale only scales, values untouched. */
        enum AVPixelFormat sf = fr->format == AV_PIX_FMT_YUVJ420P ? AV_PIX_FMT_YUV420P : (enum AVPixelFormat)fr->format;
        p->sws = sws_getCachedContext(p->sws, fr->width, fr->height, sf, ow, oh,
                                      AV_PIX_FMT_YUV420P, SWS_BILINEAR, NULL, NULL, NULL);
    }
    if (!p->sws) return -EINVAL;
    if (!p->conv[0] || p->conv_w != ow || p->conv_h != oh) {
        av_freep(&p->conv[0]);
        if (av_image_alloc(p->conv, p->conv_ls, ow, oh, AV_PIX_FMT_YUV420P, 32) < 0) return -ENOMEM;
        p->conv_w = ow;
        p->conv_h = oh;
    }
    sws_scale(p->sws, (const uint8_t *const *)fr->data, fr->linesize, 0, fr->height, p->conv, p->conv_ls);
    return cd_mgvf_write(&p->mgvf, p->conv[0], p->conv_ls[0], p->conv[1], p->conv_ls[1], p->conv[2], p->conv_ls[2]);
}

/* vout: unlocks around the write. */
static void show(cd_player *p, AVFrame *fr, int64_t f_ms)
{
    int r;
    pthread_mutex_unlock(&p->mu);
    r = write_frame(p, fr);
    pthread_mutex_lock(&p->mu);
    if (r < 0) { fail_locked(p, "internal", "mgvf_write", 0); return; }
    p->shown++;
    p->mgvf_seq = p->mgvf.seq;
    p->last_shown_ms = f_ms;
}

/* mu held: records the decoder now in use; flags.degraded = the probe found a hardware path for
 * this codec but software is decoding (hardware open failed, or a mid-stream fallback). Emits flags
 * when anything changed. */
static void set_decoder_locked(cd_player *p, cd_dec_kind kind, const char *reason)
{
    enum AVCodecID id = p->fmt->streams[p->vidx]->codecpar->codec_id;
    cd_dec_kind want = id == AV_CODEC_ID_H264 ? p->cfg.caps->h264 : id == AV_CODEC_ID_HEVC ? p->cfg.caps->hevc : CD_DEC_NONE;
    int degraded = want == CD_DEC_HW && kind != CD_DEC_HW;
    if (degraded) {
        if (reason) p->degraded_reason = reason;
        else if (!p->degraded_reason) p->degraded_reason = "hw_open";
    } else {
        p->degraded_reason = NULL;
    }
    if (p->dec_kind == kind && p->degraded == degraded) return;
    p->dec_kind = kind;
    p->degraded = degraded;
    if (degraded) cd_log("vdec: degraded (%s): software decode", p->degraded_reason);
    emit_flags_locked(p);
}

/* vout, mu held: the hardware decoder failed mid-stream. Reopen in software and re-read video from
 * the keyframe before the position (same path as a video resync). -1 if no software path. */
static int hw_fallback_locked(cd_player *p)
{
    const char *why = NULL;
    cd_vdec *d = p->dec;
    p->dec = NULL; /* detached under the lock: status reads p->dec */
    pthread_mutex_unlock(&p->mu);
    cd_vdec_free(&d);
    d = cd_vdec_open(&p->cfg.vdec, p->cfg.caps, p->fmt->streams[p->vidx]->codecpar, p->vtb, 0, &why);
    pthread_mutex_lock(&p->mu);
    cd_log("vdec: hardware decoder failed, %s", d ? "software fallback" : "no software path");
    if (!d) { fail_locked(p, "decoder_init", "hw_failed", 0); return -1; }
    p->dec = d;
    set_decoder_locked(p, cd_vdec_kind(d), "hw_failed");
    if (p->state != CD_ST_SEEKING) {
        p->seek_target = clock_pos(p);
        p->seek_resync = 1;
    }
    bump_gen_locked(p);
    return 0;
}

/* vout, mu held: (re)opens the decoder after an idle close. -1 = session failed. */
static int ensure_decoder_locked(cd_player *p)
{
    const char *why = NULL;
    cd_vdec *d;
    if (p->dec) return 0;
    pthread_mutex_unlock(&p->mu);
    d = cd_vdec_open(&p->cfg.vdec, p->cfg.caps, p->fmt->streams[p->vidx]->codecpar, p->vtb, 1, &why);
    pthread_mutex_lock(&p->mu);
    if (!d) { if (!p->abort) fail_locked(p, "decoder_init", why, 0); return -1; }
    p->dec = d;
    set_decoder_locked(p, cd_vdec_kind(d), cd_vdec_hw_fail(d));
    return 0;
}

static void *vout_main(void *arg)
{
    cd_player *p = arg;
    AVFrame *fr = av_frame_alloc();
    unsigned my_gen, my_epoch;
    int have = 0, need_key = 1, show_now = 1, sent_eof = 0, drained = 0, resyncing = 0;
    int64_t target, f_ms = 0, gated_since = 0;
    if (!fr) { fail(p, "out_of_memory", "frame", 0); return NULL; }
    pthread_mutex_lock(&p->mu);
    my_gen = p->seek_gen;
    my_epoch = p->video_epoch;
    target = p->start_ms > 0 ? p->start_ms : -1;
    while (!p->abort) {
        cd_state st = p->state;
        if (st == CD_ST_ERROR) { timedwait_ms(p, 100); continue; }
        if (my_gen != p->seek_gen || my_epoch != p->video_epoch) {
            int seeking = my_gen != p->seek_gen;
            resyncing = seeking && p->seek_resync;
            my_gen = p->seek_gen;
            my_epoch = p->video_epoch;
            if (have) av_frame_unref(fr);
            have = 0; need_key = 1; sent_eof = 0; drained = 0; show_now = 1;
            target = seeking ? p->seek_target : clock_pos(p);
            if (p->dec) {
                pthread_mutex_unlock(&p->mu);
                cd_vdec_flush(p->dec);
                pthread_mutex_lock(&p->mu);
                if (my_gen != p->seek_gen) continue; /* a newer seek came meanwhile: this one is void */
            }
            if (!p->video_on) {
                show_now = 0;
                resyncing = 0;
                if (seeking && p->state == CD_ST_SEEKING) { clock_set(p, target); sess_event(p, CD_EV_SEEK_DONE, "seek"); }
                target = -1;
            }
            continue;
        }
        if (!p->video_on) {
            /* Video gated: no decoding; drop packets that are due so the queue follows the clock.
             * After --idle-close-ms the decoder (and an MSDK session, ~4 % of a core idle per
             * RideTube) is closed; video on reopens it and resyncs from a keyframe. */
            if (!gated_since) gated_since = cd_now_ms();
            if (p->dec && cd_now_ms() - gated_since >= p->cfg.idle_close_ms) {
                cd_vdec *d = p->dec;
                p->dec = NULL;
                pthread_mutex_unlock(&p->mu);
                cd_vdec_free(&d);
                pthread_mutex_lock(&p->mu);
                cd_log("vdec: closed after %d ms with video off", p->cfg.idle_close_ms);
            }
            if (st == CD_ST_PLAYING) {
                int64_t pos = clock_pos(p);
                qpkt *q;
                while (p->qh && (p->qh->gen != my_gen || p->qh->pts_ms <= pos)) { q = q_pop(p); q_free(q); }
                if (!p->qh) {
                    if (p->eof) { if (pos >= p->q_last_end) sess_event(p, CD_EV_EOS, "eos"); }
                    else sess_event(p, p->reconnecting ? CD_EV_NET_LOST : CD_EV_UNDERRUN, NULL);
                }
                pthread_cond_broadcast(&p->cv);
            }
            timedwait_ms(p, 20);
            continue;
        }
        gated_since = 0;
        if (ensure_decoder_locked(p) < 0) continue;
        if (!have) {
            int r;
            qpkt *q;
            pthread_mutex_unlock(&p->mu);
            r = cd_vdec_receive(p->dec, fr);
            pthread_mutex_lock(&p->mu);
            if (r == AVERROR_EXTERNAL) { hw_fallback_locked(p); continue; }
            if (my_gen != p->seek_gen || my_epoch != p->video_epoch) { if (r == 0) av_frame_unref(fr); continue; }
            if (r == 0) {
                int64_t ts = fr->best_effort_timestamp != AV_NOPTS_VALUE ? fr->best_effort_timestamp : fr->pts;
                have = 1;
                p->decoded++;
                f_ms = ts == AV_NOPTS_VALUE ? p->last_shown_ms + p->frame_dur_ms
                                            : av_rescale_q(ts, p->vtb, (AVRational){ 1, 1000 }) - p->base_ms;
                continue;
            }
            if (r == AVERROR_EOF) drained = 1;
            if (drained) {
                if (st == CD_ST_PLAYING) sess_event(p, CD_EV_EOS, "eos");
                else if (st == CD_ST_SEEKING) {
                    clock_set(p, target >= 0 ? target : clock_pos(p));
                    sess_event(p, CD_EV_SEEK_DONE, "seek_past_end");
                    show_now = 0;
                    target = -1;
                }
                timedwait_ms(p, 100);
                continue;
            }
            /* Decode at most one frame ahead unless a frame must be shown now. */
            while ((q = p->qh) && (q->gen != my_gen || (need_key && !(q->pkt->flags & AV_PKT_FLAG_KEY)))) {
                q_pop(p);
                q_free(q);
            }
            q = q_pop(p);
            if (!q) {
                if (p->eof && !sent_eof) {
                    int er;
                    sent_eof = 1;
                    pthread_mutex_unlock(&p->mu);
                    er = cd_vdec_send(p->dec, NULL);
                    pthread_mutex_lock(&p->mu);
                    if (er == AVERROR_EXTERNAL) hw_fallback_locked(p);
                    continue;
                }
                /* During a video resync the queue was flushed on purpose and audio keeps playing from
                 * its files: that is not an underrun (only a lost link is). */
                if (st == CD_ST_PLAYING && !p->eof && (p->reconnecting || !resyncing))
                    sess_event(p, p->reconnecting ? CD_EV_NET_LOST : CD_EV_UNDERRUN, NULL);
                timedwait_ms(p, 50);
                continue;
            }
            need_key = 0;
            pthread_cond_broadcast(&p->cv); /* room in the queue for demux */
            pthread_mutex_unlock(&p->mu);
            r = cd_vdec_send(p->dec, q->pkt);
            q_free(q);
            pthread_mutex_lock(&p->mu);
            if (r == AVERROR_EXTERNAL) { hw_fallback_locked(p); continue; }
            if (r < 0 && r != AVERROR(EAGAIN)) p->dec_errors++; /* corrupt data: keep going */
            continue;
        }
        /* have a frame at f_ms */
        if (resyncing && target >= 0 && p->state == CD_ST_PLAYING) {
            /* Resync while playing: the target moves with the clock (decode from the keyframe
             * up to "now", show nothing on the way). */
            int64_t now = clock_pos(p) - p->offset_ms;
            if (now > target) target = now;
        }
        if (target >= 0 && f_ms + p->frame_dur_ms / 2 < target) { av_frame_unref(fr); have = 0; continue; }
        if (show_now && st == CD_ST_PLAYING && f_ms > clock_pos(p) - p->offset_ms + p->frame_dur_ms) {
            /* Never flash a frame from the future while playing: pace it like any other frame. */
            show_now = 0;
            resyncing = 0;
            target = -1;
            continue;
        }
        if (show_now) {
            show(p, fr, f_ms);
            av_frame_unref(fr);
            have = 0;
            if (my_gen != p->seek_gen) continue; /* a newer seek came while the frame was written: not done yet */
            show_now = 0;
            resyncing = 0;
            if (p->state == CD_ST_SEEKING) { clock_set(p, target >= 0 ? target : f_ms); sess_event(p, CD_EV_SEEK_DONE, "seek"); }
            target = -1;
            continue;
        }
        target = -1;
        resyncing = 0;
        if (st != CD_ST_PLAYING) { timedwait_ms(p, 50); continue; }
        {
            int64_t pos = clock_pos(p) - p->offset_ms;
            if (f_ms > pos + 8) {
                int64_t d = f_ms - pos - 8;
                timedwait_ms(p, d > 50 ? 50 : (int)(d < 1 ? 1 : d));
                continue;
            }
            if (f_ms < pos - 2 * p->frame_dur_ms) { p->dropped++; av_frame_unref(fr); have = 0; continue; }
        }
        show(p, fr, f_ms);
        av_frame_unref(fr);
        have = 0;
    }
    pthread_mutex_unlock(&p->mu);
    av_frame_free(&fr);
    return NULL;
}

/* ------------------------------------------------------------------------------------------ */
/* demux thread                                                                                 */

static int avio_read_cb(void *opaque, uint8_t *buf, int n)
{
    cd_player *p = opaque;
    int r = cd_source_read(&p->src, buf, n);
    if (r > 0) return r;
    if (r == 0) return AVERROR_EOF;
    return p->abort ? AVERROR_EXIT : AVERROR(EIO);
}

static int64_t avio_seek_cb(void *opaque, int64_t off, int whence)
{
    cd_player *p = opaque;
    int64_t r;
    whence &= ~AVSEEK_FORCE;
    if (whence == AVSEEK_SIZE) return p->src.size >= 0 ? p->src.size : AVERROR(ENOSYS);
    r = cd_source_seek(&p->src, off, whence);
    return r < 0 ? AVERROR(EINVAL) : r;
}

static int interrupt_cb(void *opaque)
{
    return ((cd_player *)opaque)->abort;
}

static void on_net(void *ud, int lost)
{
    cd_player *p = ud;
    pthread_mutex_lock(&p->mu);
    if (p->reconnecting != lost) {
        p->reconnecting = lost;
        emit_flags_locked(p);
        if (!lost && p->state == CD_ST_RECONNECTING) sess_event(p, CD_EV_NET_BACK, "net_back");
    }
    pthread_mutex_unlock(&p->mu);
}

static const char *codec_name(enum AVCodecID id)
{
    const char *n = avcodec_get_name(id);
    return n ? n : "unknown";
}

/* The track's name from the container, cleaned: MKV / MP4 title, else an MP4 handler name that says something. */
static size_t track_title(const AVStream *s, char *buf, size_t cap)
{
    const AVDictionaryEntry *e = av_dict_get(s->metadata, "title", NULL, 0);
    size_t n = cd_title_clean(buf, cap, e ? e->value : NULL);
    if (n) return n;
    e = av_dict_get(s->metadata, "handler_name", NULL, 0);
    n = cd_title_clean(buf, cap, e ? e->value : NULL);
    if (n && cd_handler_is_title(buf)) return n;
    buf[0] = '\0';
    return 0;
}

/* How a stream can sound (cd_track.playable): 3 AAC copied as it is, 2 turned into AAC (§4.3a), 1 AAC
 * with a configuration ADTS cannot carry and no AAC decoder in the build, 0 no. */
static int track_level(const AVStream *s)
{
    const AVCodecParameters *a = s->codecpar;
    if (a->codec_id == AV_CODEC_ID_AAC) {
        cd_aac_cfg aac;
        const char *why;
        if (cd_aac_parse_asc(a->extradata, (size_t)a->extradata_size, &aac, &why) == 0 || strcmp(why, "aac_config_missing") == 0)
            return 3;
        return cd_at_codec_ok(AV_CODEC_ID_AAC) ? 2 : 1;
    }
    return cd_at_codec_ok(a->codec_id) ? 2 : 0;
}

/* open {audioLangs}: the stream to play, or -1 */
static int pick_audio(cd_player *p)
{
    cd_track t[CD_TRACKS_MAX];
    int at[CD_TRACKS_MAX], n = 0, k;
    unsigned i;
    for (i = 0; i < p->fmt->nb_streams && n < CD_TRACKS_MAX; i++) {
        const AVStream *s = p->fmt->streams[i];
        const AVDictionaryEntry *lang;
        char title[512];
        if (s->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) continue;
        lang = av_dict_get(s->metadata, "language", NULL, 0);
        track_title(s, title, sizeof title);
        t[n].lang = cd_lang_code(lang ? lang->value : NULL);
        t[n].kind = s->disposition & (AV_DISPOSITION_COMMENT | AV_DISPOSITION_VISUAL_IMPAIRED) ? CD_TK_EXTRA : cd_title_kind(title);
        t[n].playable = track_level(s);
        at[n++] = (int)i;
    }
    k = cd_track_pick(t, n, p->langs, p->nlangs);
    return k < 0 ? -1 : at[k];
}

/* title_max: longest track title in bytes, 0 none. Returns 0 when the event does not fit into buf. */
static int build_info(cd_player *p, cd_jw *w, char *buf, size_t cap, size_t title_max)
{
    char tmp[512], title[CD_TITLE_MAX + 1];
    cd_caps caps;
    unsigned i;
    const AVCodecParameters *vp = p->fmt->streams[p->vidx]->codecpar;
    AVRational fr = p->fmt->streams[p->vidx]->avg_frame_rate;
    const char *prof = avcodec_profile_name(vp->codec_id, vp->profile);
    int first = 1, lvl;
    cd_vdec_caps_now(p->cfg.caps, &caps);
    cd_jw_begin(w, buf, cap);
    cd_jw_str(w, "ev", "info");
    /* unknown duration (-1: no container duration): leave the key out (PLAYER_CLIENT.md: optional, ≥ 0) */
    if (p->duration_ms >= 0) cd_jw_int(w, "durationMs", p->duration_ms);
    {
        char cont[32];
        snprintf(cont, sizeof cont, "%s", p->fmt->iformat->name);
        cont[strcspn(cont, ",")] = '\0';
        cd_jw_str(w, "container", cont);
    }
    cd_jw_raw(w, "video", ""); /* key only; the nested object is built by hand below */
    cd_jw_append(w, "{\"codec\":");
    cd_jw_append_quoted(w, codec_name(vp->codec_id));
    cd_jw_append(w, ",\"profile\":");
    cd_jw_append_quoted(w, prof ? prof : "");
    {
        /* the decoder the session will try first (flags.degraded tells if it fell back to sw) */
        cd_dec_kind k = vp->codec_id == AV_CODEC_ID_H264 ? caps.h264
                      : vp->codec_id == AV_CODEC_ID_HEVC ? caps.hevc : CD_DEC_NONE;
        snprintf(tmp, sizeof tmp, ",\"w\":%d,\"h\":%d,\"fps\":%.3f,\"decoder\":\"%s\",\"pixfmt\":", vp->width, vp->height,
                 fr.den ? (double)fr.num / fr.den : 0.0, cd_dec_kind_name(k));
    }
    cd_jw_append(w, tmp);
    cd_jw_append_quoted(w, vp->format >= 0 ? av_get_pix_fmt_name((enum AVPixelFormat)vp->format) : "");
    cd_jw_append(w, "},\"audio\":[");
    for (i = 0; i < p->fmt->nb_streams && i < CD_TRACKS_MAX; i++) { /* a higher index breaks the UI contract: the whole event would be lost */
        const AVStream *s = p->fmt->streams[i];
        const AVDictionaryEntry *lang;
        if (s->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) continue;
        lang = av_dict_get(s->metadata, "language", NULL, 0);
        snprintf(tmp, sizeof tmp, "%s{\"index\":%u,\"codec\":", first ? "" : ",", i);
        cd_jw_append(w, tmp);
        cd_jw_append_quoted(w, codec_name(s->codecpar->codec_id));
        lvl = track_level(s);
        snprintf(tmp, sizeof tmp, ",\"channels\":%d,\"default\":%s,\"selected\":%s,\"playable\":%s,\"transcode\":%s,\"lang\":",
                 s->codecpar->ch_layout.nb_channels, (s->disposition & AV_DISPOSITION_DEFAULT) ? "true" : "false",
                 (int)i == p->aidx ? "true" : "false", lvl >= 2 ? "true" : "false", lvl == 2 ? "true" : "false");
        cd_jw_append(w, tmp);
        cd_jw_append_quoted(w, lang && strlen(lang->value) <= 8 ? lang->value : "");
        if (title_max && track_title(s, title, title_max + 1)) {
            cd_jw_append(w, ",\"title\":");
            cd_jw_append_quoted(w, title);
        }
        cd_jw_append(w, "}");
        first = 0;
    }
    /* subs: the player shows none, and the UI offers a subtitle button for any entry */
    cd_jw_append(w, "],\"subs\":[]");
    return !w->overflow && w->len + 3 <= cap; /* emit_jw closes it with "}\n" */
}

static void emit_info(cd_player *p)
{
    char buf[EV_BUF]; /* not static: an abandoned player's demux thread may run at the same time */
    cd_jw w;
    /* too many tracks with long titles: shorter titles, then none; the tracks always stay */
    if (!build_info(p, &w, buf, sizeof buf, CD_TITLE_MAX) && !build_info(p, &w, buf, sizeof buf, CD_TITLE_MAX / 3))
        build_info(p, &w, buf, sizeof buf, 0);
    pthread_mutex_lock(&p->mu);
    emit_jw(p, &w, 0);
    pthread_mutex_unlock(&p->mu);
}

/* demux thread, mu held: the source gave up. A `network` error carries "<reason> <head|tail>
 * <offset>" (cd_source_net_detail) when an HTTP attempt failed, else `fallback`. */
static void fail_source_locked(cd_player *p, const char *code, const char *fallback)
{
    char d[160];
    const char *detail = fallback;
    int net = strcmp(code, "network") == 0;
    if (net && p->src.is_http && p->src.last_why) {
        cd_source_net_detail(&p->src, d, sizeof d);
        detail = d;
    }
    fail_locked(p, code, detail, net);
}

static void fail_source(cd_player *p, const char *code, const char *fallback)
{
    pthread_mutex_lock(&p->mu);
    fail_source_locked(p, code, fallback);
    pthread_mutex_unlock(&p->mu);
}

/* Resolving: open, probe, pick tracks, check codecs. 0 or -1 (session already failed/aborted). */
static int resolve(cd_player *p)
{
    const char *code, *why;
    unsigned i;
    int r, nth = 0, first_audio = -1, first_ok = 0, req_audio = -1;
    uint8_t *buf;
    AVCodecParameters *vp;
    cd_source_opts so;
    cd_caps caps;
    memset(&so, 0, sizeof so);
    so.retry_budget_ms = p->cfg.net_retry_ms;
    so.deadline_ms = p->opened_at + p->cfg.open_timeout_ms;
    so.connect_timeout_ms = p->cfg.http_connect_ms;
    so.header_timeout_ms = p->cfg.http_header_ms;
    so.idle_timeout_ms = p->cfg.http_idle_ms;
    so.on_net = on_net;
    so.ud = p;
    so.stats = &p->net;
    r = cd_source_open(&p->src, p->url, p->has_auth ? p->user : NULL, p->pass, &p->abort, &so, &code, &why);
    pthread_mutex_lock(&p->mu);
    cd_wipe(p->url, sizeof p->url); /* the source keeps what it needs; no URL copy stays around */
    cd_wipe(p->user, sizeof p->user);
    cd_wipe(p->pass, sizeof p->pass);
    pthread_mutex_unlock(&p->mu);
    if (r < 0) {
        if (!p->abort) fail_source(p, code, why);
        return -1;
    }
    cd_log("source: %s", p->src.host); /* host only */
    buf = av_malloc(AVIO_BUF);
    p->avio = buf ? avio_alloc_context(buf, AVIO_BUF, 0, p, avio_read_cb, NULL, avio_seek_cb) : NULL;
    p->fmt = avformat_alloc_context();
    if (!p->avio || !p->fmt) { if (!p->avio) av_free(buf); fail(p, "out_of_memory", "avio", 0); return -1; }
    p->fmt->pb = p->avio;
    p->fmt->flags |= AVFMT_FLAG_CUSTOM_IO;
    p->fmt->interrupt_callback.callback = interrupt_cb;
    p->fmt->interrupt_callback.opaque = p;
    p->fmt->probesize = p->cfg.probe_bytes;
    p->fmt->max_analyze_duration = (int64_t)p->cfg.probe_ms * 1000;
    /* Same container allow-list as the release build's demuxers (release/ffmpeg_configure.sh). */
    p->fmt->format_whitelist = av_strdup("matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpegts");
    r = avformat_open_input(&p->fmt, NULL, NULL, NULL);
    if (r < 0) {
        p->fmt = NULL; /* freed by avformat_open_input */
        if (p->abort) return -1;
        if (p->src.fatal) fail_source(p, p->src.fatal, "read");
        else fail(p, "bad_media", "container", 0);
        return -1;
    }
    r = avformat_find_stream_info(p->fmt, NULL);
    if (r < 0) {
        if (p->abort) return -1;
        if (p->src.fatal) fail_source(p, p->src.fatal, "read");
        else fail(p, "bad_media", "probe", 0);
        return -1;
    }
    if (p->abort) return -1;
    p->vidx = av_find_best_stream(p->fmt, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
    if (p->vidx < 0) { fail(p, "bad_media", "no_video", 0); return -1; }
    p->base_ms = p->fmt->start_time != AV_NOPTS_VALUE ? p->fmt->start_time / 1000 : 0;
    p->duration_ms = p->fmt->duration != AV_NOPTS_VALUE ? p->fmt->duration / 1000 : -1;
    vp = p->fmt->streams[p->vidx]->codecpar;
    p->vtb = p->fmt->streams[p->vidx]->time_base;
    {
        AVRational fr = p->fmt->streams[p->vidx]->avg_frame_rate;
        if (!fr.num || !fr.den) fr = p->fmt->streams[p->vidx]->r_frame_rate;
        p->frame_dur_ms = (fr.num > 0 && fr.den > 0) ? (int64_t)(1000.0 * fr.den / fr.num + 0.5) : 40;
        if (p->frame_dur_ms < 5 || p->frame_dur_ms > 200) p->frame_dur_ms = 40;
    }
    /* Audio track choice: the requested n-th audio stream, else by audioLangs, else the first AAC one, else
     * (0.1.6) the first one that can be turned into AAC. */
    p->aidx = -1;
    for (i = 0; i < p->fmt->nb_streams; i++) {
        AVCodecParameters *ap = p->fmt->streams[i]->codecpar;
        int lv;
        if (ap->codec_type != AVMEDIA_TYPE_AUDIO) continue;
        lv = track_level(p->fmt->streams[i]);
        /* for the refusal: a track that cannot sound names the codec (with audioLangs a commentary may be
         * playable and still not be taken) */
        if (first_audio < 0 || (first_ok && lv < 2)) {
            first_audio = (int)i;
            first_ok = lv >= 2;
        }
        if (p->audio_track_req >= 0 && nth == p->audio_track_req) req_audio = (int)i;
        if (p->audio_track_req < 0 && p->aidx < 0 && ap->codec_id == AV_CODEC_ID_AAC) p->aidx = (int)i;
        nth++;
    }
    if (p->audio_track_req < 0 && p->nlangs < 0 && p->aidx < 0) {
        for (i = 0; i < p->fmt->nb_streams && p->aidx < 0; i++)
            if (p->fmt->streams[i]->codecpar->codec_type == AVMEDIA_TYPE_AUDIO && track_level(p->fmt->streams[i]) >= 2)
                p->aidx = (int)i;
    }
    if (p->audio_track_req >= 0) p->aidx = req_audio;
    else if (p->nlangs >= 0) p->aidx = pick_audio(p);
    emit_info(p); /* before any codec refusal, so the UI can list the tracks */
    /* H.264 always (hw or sw); HEVC only when the probe found a hardware path or --sw-hevc is set
     * (ADR-0003 HEVC gate) and is still usable. The caps are the same ones hello/status report to Core. */
    cd_vdec_caps_now(p->cfg.caps, &caps);
    if (!(vp->codec_id == AV_CODEC_ID_H264 && caps.h264 != CD_DEC_NONE)
        && !(vp->codec_id == AV_CODEC_ID_HEVC && caps.hevc != CD_DEC_NONE)) {
        fail(p, "unsupported_video_codec", codec_name(vp->codec_id), 0);
        return -1;
    }
    if (vp->format != AV_PIX_FMT_YUV420P && vp->format != AV_PIX_FMT_YUVJ420P && vp->format != AV_PIX_FMT_NONE) {
        char d[96];
        snprintf(d, sizeof d, "%s %s", codec_name(vp->codec_id), av_get_pix_fmt_name((enum AVPixelFormat)vp->format));
        fail(p, "unsupported_video_codec", d, 0); /* 10-bit / 4:2:2 / 4:4:4: refused in v1 (ADR-0003) */
        return -1;
    }
    if (p->audio_track_req >= 0 && req_audio < 0) { fail(p, "bad_request", "audio_track", 0); return -1; }
    if (p->aidx < 0 && first_audio >= 0) {
        fail(p, "unsupported_audio_codec", codec_name(p->fmt->streams[first_audio]->codecpar->codec_id), 0);
        return -1;
    }
    if (p->aidx >= 0) {
        AVCodecParameters *ap = p->fmt->streams[p->aidx]->codecpar;
        int lv = track_level(p->fmt->streams[p->aidx]);
        p->atb = p->fmt->streams[p->aidx]->time_base;
        if (p->pcm_mode && lv >= 2) {
            /* 0.1.7 pcm: every playable track (AAC too) decoded, mixed to stereo, 48 kHz S16 (§4.3b) */
            cd_atrans *t = cd_at_open2(ap, p->atb, CD_AT_OUT_PCM, &why);
            if (!t) {
                char d[64];
                snprintf(d, sizeof d, "%s %s", codec_name(ap->codec_id), why);
                fail(p, "unsupported_audio_codec", d, 0);
                return -1;
            }
            cd_log("audio: %s %d ch %d Hz -> PCM S16 stereo 48 kHz", cd_at_decoder_name(t), ap->ch_layout.nb_channels, ap->sample_rate);
            pthread_mutex_lock(&p->mu);
            p->atr = t;
            p->atr_codec = codec_name(ap->codec_id);
            pthread_mutex_unlock(&p->mu);
        } else if (lv == 2) {
            /* not AAC (or AAC that ADTS cannot carry): decoded, mixed to stereo and encoded as AAC-LC (§4.3a) */
            cd_atrans *t = cd_at_open(ap, p->atb, &why);
            if (!t) {
                char d[64];
                snprintf(d, sizeof d, "%s %s", codec_name(ap->codec_id), why);
                fail(p, "unsupported_audio_codec", d, 0);
                return -1;
            }
            cd_log("audio: %s %d ch %d Hz -> AAC-LC stereo 48 kHz %d kbit/s", cd_at_decoder_name(t),
                   ap->ch_layout.nb_channels, ap->sample_rate, CD_AT_BITRATE / 1000);
            pthread_mutex_lock(&p->mu);
            p->atr = t;
            p->atr_codec = codec_name(ap->codec_id);
            pthread_mutex_unlock(&p->mu);
        } else if (ap->codec_id != AV_CODEC_ID_AAC) {
            fail(p, "unsupported_audio_codec", codec_name(ap->codec_id), 0);
            return -1;
        } else if (cd_aac_parse_asc(ap->extradata, (size_t)ap->extradata_size, &p->aac, &why) < 0) {
            if (strcmp(why, "aac_config_missing") == 0) p->aac_need_check = 1; /* maybe ADTS-framed packets */
            else { char d[64]; snprintf(d, sizeof d, "aac %s", why); fail(p, "unsupported_audio_codec", d, 0); return -1; }
        }
    }
    for (i = 0; i < p->fmt->nb_streams; i++)
        if ((int)i != p->vidx && (int)i != p->aidx) p->fmt->streams[i]->discard = AVDISCARD_ALL;
    pthread_mutex_lock(&p->mu);
    p->pcm_track = p->aidx >= 0;
    if (p->pcm_mode && !p->pcm_track && p->pcm_on) pcm_emit_locked(p, PS_NONE, NULL, 0, 0);
    pthread_mutex_unlock(&p->mu);
    return 0;
}

/* Connecting: decoder, MGVF, media dir, start position. */
static int connect_session(cd_player *p)
{
    const char *why = NULL;
    cd_vdec *d;
    int r;
    d = cd_vdec_open(&p->cfg.vdec, p->cfg.caps, p->fmt->streams[p->vidx]->codecpar, p->vtb, 1, &why);
    if (!d) { if (!p->abort) fail(p, "decoder_init", why, 0); return -1; }
    pthread_mutex_lock(&p->mu);
    p->dec = d;
    set_decoder_locked(p, cd_vdec_kind(d), cd_vdec_hw_fail(d));
    pthread_mutex_unlock(&p->mu);
    if ((r = cd_mgvf_open(&p->mgvf, p->cfg.mgvf_path, p->cfg.mgvf_create, p->cfg.mgvf_owner)) < 0) {
        cd_log("mgvf: cannot open frame file (%s)", strerror(-r));
        fail(p, "internal", "mgvf_open", 0);
        return -1;
    }
    if (p->aidx >= 0) {
        pthread_mutex_lock(&p->mu);
        make_sdir(p); /* on failure the film plays without sound: audioCut reports internal/audio_file */
        pthread_mutex_unlock(&p->mu);
    }
    if (p->start_ms > 0) {
        int64_t ts = (p->start_ms + p->base_ms) * 1000;
        if (av_seek_frame(p->fmt, -1, ts, AVSEEK_FLAG_BACKWARD) < 0)
            avformat_seek_file(p->fmt, -1, INT64_MIN, ts, ts, 0);
    }
    return 0;
}

static void *demux_main(void *arg)
{
    cd_player *p = arg;
    AVPacket *pkt = av_packet_alloc();
    unsigned my_gen;
    if (!pkt) { fail(p, "out_of_memory", "packet", 0); return NULL; }
    if (resolve(p) < 0) goto out;
    pthread_mutex_lock(&p->mu);
    sess_event(p, CD_EV_RESOLVED, NULL);
    pthread_mutex_unlock(&p->mu);
    if (connect_session(p) < 0) goto out;
    pthread_mutex_lock(&p->mu);
    if (p->abort || p->state != CD_ST_CONNECTING) { pthread_mutex_unlock(&p->mu); goto out; }
    if (p->src.fatal) { fail_source_locked(p, p->src.fatal, "read"); pthread_mutex_unlock(&p->mu); goto out; }
    cd_source_set_deadline(&p->src, 0); /* the open cap ends here; outages have their own budget */
    sess_event(p, CD_EV_CONNECTED, NULL);
    my_gen = p->seek_gen;
    pthread_mutex_unlock(&p->mu);
    if (pthread_create(&p->vout_th, NULL, vout_main, p) != 0) { fail(p, "internal", "thread", 0); goto out; }
    p->vout_started = 1;
    if (p->atr) {
        if (pthread_create(&p->audio_th, NULL, audio_main, p) != 0) { fail(p, "internal", "thread", 0); goto out; }
        p->audio_started = 1;
    }
    if (p->pcm_mode && p->aidx >= 0 && p->ring) {
        if (pthread_create(&p->pcm_th, NULL, pcm_main, p) != 0) { fail(p, "internal", "thread", 0); goto out; }
        p->pcm_started = 1;
    }

    for (;;) {
        int r;
        pthread_mutex_lock(&p->mu);
        for (;;) {
            if (p->abort || p->state == CD_ST_ERROR) break;
            astore_trim(p, play_pos(p) - p->cfg.audio_keep_behind_ms);
            if (my_gen != p->seek_gen) break;
            if (p->eof || demux_full(p)) {
                check_buffered(p);
                timedwait_ms(p, 100);
                continue;
            }
            break;
        }
        if (p->abort || p->state == CD_ST_ERROR) { pthread_mutex_unlock(&p->mu); break; }
        if (my_gen != p->seek_gen) {
            int64_t ts;
            my_gen = p->seek_gen;
            ts = (p->seek_target + p->base_ms) * 1000;
            q_flush(p);
            p->vconsumed = 0;
            p->eof = 0;
            /* A user seek has emptied the store (INT64_MIN: take every packet). A video resync re-reads
             * from the keyframe before the position: skip the sound that is stored already. */
            p->audio_skip_until = p->a_until;
            p->a_next_us = INT64_MIN;
            pthread_mutex_unlock(&p->mu);
            if (av_seek_frame(p->fmt, -1, ts, AVSEEK_FLAG_BACKWARD) < 0)
                avformat_seek_file(p->fmt, -1, INT64_MIN, ts, ts, 0);
            continue;
        }
        pthread_mutex_unlock(&p->mu);

        r = av_read_frame(p->fmt, pkt);
        if (r < 0) {
            if (p->abort) break;
            pthread_mutex_lock(&p->mu);
            if (p->src.fatal) {
                fail_source_locked(p, p->src.fatal, "read");
                pthread_mutex_unlock(&p->mu);
                break;
            }
            if (my_gen == p->seek_gen) p->eof = 1; /* EOF or unreadable tail: play what we have */
            check_buffered(p);
            pthread_cond_broadcast(&p->cv);
            pthread_mutex_unlock(&p->mu);
            continue;
        }
        if (pkt->stream_index == p->vidx) {
            int64_t ts = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
            qpkt *q = calloc(1, sizeof *q);
            if (!q || !(q->pkt = av_packet_alloc())) {
                free(q);
                av_packet_unref(pkt);
                fail(p, "out_of_memory", "queue", 0);
                break;
            }
            av_packet_move_ref(q->pkt, pkt);
            q->pts_ms = ts == AV_NOPTS_VALUE ? 0 : av_rescale_q(ts, p->vtb, (AVRational){ 1, 1000 }) - p->base_ms;
            q->end_ms = q->pts_ms + (q->pkt->duration > 0 ? av_rescale_q(q->pkt->duration, p->vtb, (AVRational){ 1, 1000 }) : p->frame_dur_ms);
            pthread_mutex_lock(&p->mu);
            if (my_gen != p->seek_gen) {
                pthread_mutex_unlock(&p->mu);
                q_free(q);
                continue;
            }
            q->gen = my_gen;
            if (p->qt) p->qt->next = q; else p->qh = q;
            p->qt = q;
            p->qn++;
            p->qbytes += (size_t)q->pkt->size;
            if (q->end_ms > p->q_last_end) p->q_last_end = q->end_ms;
            check_buffered(p);
            pthread_cond_broadcast(&p->cv);
            pthread_mutex_unlock(&p->mu);
        } else if (pkt->stream_index == p->aidx) {
            audio_packet(p, pkt, my_gen);
            av_packet_unref(pkt);
        } else {
            av_packet_unref(pkt);
        }
    }
out:
    av_packet_free(&pkt);
    return NULL;
}

/* ------------------------------------------------------------------------------------------ */
/* control API                                                                                  */

cd_player *cd_player_new(const cd_config *cfg, cd_emit_fn emit, void *ud)
{
    cd_player *p = calloc(1, sizeof *p);
    pthread_condattr_t ca;
    if (!p) return NULL;
    p->cfg = *cfg;
    p->cfg.vdec.abort = &p->abort; /* stop ends a hardware-open watchdog wait early */
    p->emit = emit;
    p->ud = ud;
    pthread_mutex_init(&p->mu, NULL);
    pthread_condattr_init(&ca);
    pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
    pthread_cond_init(&p->cv, &ca);
    pthread_condattr_destroy(&ca);
    p->state = CD_ST_IDLE;
    p->vq_cap = (size_t)cfg->vq_max_bytes;
    p->a_until = INT64_MIN;
    p->mgvf.fd = -1;
    p->q_last_end = -1;
    p->last_shown_ms = -1;
    p->duration_ms = -1;
    return p;
}

static void teardown(cd_player *p)
{
    cd_vdec *d;
    pthread_mutex_lock(&p->mu);
    q_flush(p);
    d = p->dec;
    p->dec = NULL;
    pthread_mutex_unlock(&p->mu);
    cd_vdec_free(&d);
    if (p->sws) { sws_freeContext(p->sws); p->sws = NULL; }
    av_freep(&p->conv[0]);
    p->conv_w = p->conv_h = 0;
    if (p->fmt) avformat_close_input(&p->fmt);
    if (p->avio) { av_freep(&p->avio->buffer); avio_context_free(&p->avio); }
    cd_source_close(&p->src);
    cd_mgvf_close(&p->mgvf);
    p->mgvf_ready = 0;
    pthread_mutex_lock(&p->mu);
    astore_clear(p);
    afiles_prune(p, 0);
    if (p->card_path[0]) { cd_card_kill(p->card_path); p->card_path[0] = '\0'; }
    if (p->sdir[0]) { rmdir(p->sdir); p->sdir[0] = '\0'; }
    cd_at_free(&p->atr);
    cd_aring_free(p->ring);
    p->ring = NULL;
    p->pcm_dev_open = 0;
    p->pcm_dev_route = NULL;
    cd_wipe(p->url, sizeof p->url);
    cd_wipe(p->user, sizeof p->user);
    cd_wipe(p->pass, sizeof p->pass);
    pthread_mutex_unlock(&p->mu);
}

static int g_abandoned; /* __atomic */

int cd_player_abandoned(void) { return __atomic_load_n(&g_abandoned, __ATOMIC_RELAXED); }

static void player_destroy(cd_player *p)
{
    if (p->wedged) __atomic_sub_fetch(&g_abandoned, 1, __ATOMIC_RELAXED); /* no other user is left */
    pthread_mutex_destroy(&p->mu);
    pthread_cond_destroy(&p->cv);
    free(p);
}

/* Joins the session threads and tears the session down off the control thread, so a thread stuck
 * in a driver or decoder call (or a stuck MFXClose in teardown) cannot block the control loop. */
static void *reaper_main(void *arg)
{
    cd_player *p = arg;
    int free_it;
    pthread_join(p->demux_th, NULL);
    if (p->vout_started) pthread_join(p->vout_th, NULL); /* set by demux: read after its join */
    if (p->audio_started) pthread_join(p->audio_th, NULL);
    if (p->pcm_started) pthread_join(p->pcm_th, NULL);
    teardown(p);
    pthread_mutex_lock(&p->mu);
    p->reap_done = 1;
    free_it = p->released;
    pthread_cond_broadcast(&p->cv);
    pthread_mutex_unlock(&p->mu);
    if (free_it) {
        player_destroy(p);
        cd_log("player: an abandoned session finally ended; freed");
    }
    return NULL;
}

static const char *stop_ev(cd_player *p, cd_event ev, const char *reason)
{
    pthread_t rt;
    pthread_attr_t at;
    int reaped = 0;
    pthread_mutex_lock(&p->mu);
    if (p->wedged) { pthread_mutex_unlock(&p->mu); return NULL; }
    if (cd_sm_next(p->state, ev) == CD_TR_INVALID) { pthread_mutex_unlock(&p->mu); return "bad_state"; }
    if (p->state == CD_ST_IDLE) { pthread_mutex_unlock(&p->mu); return NULL; }
    p->abort = 1;
    pthread_cond_broadcast(&p->cv);
    pthread_mutex_unlock(&p->mu);
    if (p->demux_started) {
        p->reap_done = 0;
        pthread_attr_init(&at);
        pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
        reaped = pthread_create(&rt, &at, reaper_main, p) == 0;
        pthread_attr_destroy(&at);
        if (reaped) {
            int64_t deadline = cd_now_ms() + p->cfg.stop_timeout_ms;
            pthread_mutex_lock(&p->mu);
            while (!p->reap_done) {
                int64_t left = deadline - cd_now_ms();
                if (left <= 0) break;
                timedwait_ms(p, left > 100 ? 100 : (int)left);
            }
            if (!p->reap_done) {
                /* A session thread is stuck (a driver or decoder call that never returns). Report the
                 * stop now and leave this player to the reaper; main.c swaps in a fresh one. */
                cd_log("player: session threads did not stop within %d ms: abandoned to the reaper", p->cfg.stop_timeout_ms);
                p->wedged = 1;
                __atomic_add_fetch(&g_abandoned, 1, __ATOMIC_RELAXED);
                if (p->dec_kind == CD_DEC_HW) {
                    /* most likely a driver call: the next session must not go back to that driver */
                    cd_vdec_hw_disable();
                    cd_log("vdec: the abandoned session had a hardware decoder: software decode from now on");
                }
                if (p->pcm_started && !p->pcm_stuck
                    && (__atomic_load_n(&p->pcm_call_since, __ATOMIC_SEQ_CST) != 0 || cd_pcm_busy())) {
                    /* the writer is in a libasound call that did not return (the tick's watchdog cannot run while
                     * the stop waits): the next session must not open that device again. PCM off for the process. */
                    const char *why = __atomic_load_n(&p->pcm_call_since, __ATOMIC_SEQ_CST) != 0
                                              && __atomic_load_n(&p->pcm_call_open, __ATOMIC_SEQ_CST)
                                          ? "open_timeout"
                                          : "alsa_stuck";
                    p->pcm_stuck = 1;
                    p->aclk_valid = 0;
                    p->pcm_dev_open = 0;
                    cd_pcm_disable(why);
                    cd_log("pcm: the abandoned session was in an ALSA call: PCM off for this process (%s)", why);
                }
                p->clk_run = 0;
                sess_event(p, ev, reason);
                p->muted = 1;
                /* the stuck thread may never end: give back now what is safe to free under the lock */
                q_flush(p);
                astore_clear(p);
                afiles_prune(p, 0);
                if (p->card_path[0]) { cd_card_kill(p->card_path); p->card_path[0] = '\0'; }
                if (p->sdir[0]) { rmdir(p->sdir); p->sdir[0] = '\0'; }
                pthread_mutex_unlock(&p->mu);
                return NULL;
            }
            pthread_mutex_unlock(&p->mu);
        } else {
            pthread_join(p->demux_th, NULL);
            if (p->vout_started) pthread_join(p->vout_th, NULL);
            if (p->audio_started) pthread_join(p->audio_th, NULL);
            if (p->pcm_started) pthread_join(p->pcm_th, NULL);
        }
    }
    p->demux_started = p->vout_started = p->audio_started = p->pcm_started = 0;
    if (!reaped) teardown(p);
    pthread_mutex_lock(&p->mu);
    p->abort = 0;
    p->clk_run = 0;
    sess_event(p, ev, reason);
    pthread_mutex_unlock(&p->mu);
    return NULL;
}

const char *cd_player_stop(cd_player *p, const char *reason) { return stop_ev(p, CD_EV_STOP, reason); }

/* The queue cap for MemAvailable `mb` with thresholds raised by `up` MB: vq_max_bytes, mid_mem_bytes below
 * mid_mem_mb, low_mem_bytes below low_mem_mb or unreadable (mb < 0); never above vq_max_bytes. */
static size_t mem_cap(const cd_config *c, long mb, long up)
{
    size_t top = (size_t)c->vq_max_bytes, cap = top;
    if (mb < 0 || mb < c->low_mem_mb + up) cap = (size_t)c->low_mem_bytes;
    else if (c->mid_mem_mb > 0 && mb < c->mid_mem_mb + up) cap = (size_t)c->mid_mem_bytes;
    return cap < top ? cap : top;
}

/* Control thread, mu not held: the queue's byte cap follows the free memory of the machine (three steps,
 * docs/PLAYER.md §9). Memory that cannot be read counts as short. A smaller cap applies at once; a larger one
 * only MEM_HYST_MB above its threshold, so a machine near a threshold does not switch every 5 s. */
static void check_memory(cd_player *p)
{
    long kb = -1;
    size_t cap = (size_t)p->cfg.vq_max_bytes;
    p->mem_checked = cd_now_ms();
    if (p->cfg.low_mem_mb > 0) {
        char line[128];
        size_t down, up;
        FILE *f = fopen(p->cfg.meminfo_path, "re");
        while (f && fgets(line, sizeof line, f))
            if (sscanf(line, "MemAvailable: %ld", &kb) == 1) break;
        if (f) fclose(f);
        down = mem_cap(&p->cfg, kb < 0 ? -1 : kb / 1024, 0);
        up = mem_cap(&p->cfg, kb < 0 ? -1 : kb / 1024, MEM_HYST_MB);
        pthread_mutex_lock(&p->mu);
        cap = p->vq_cap;
        pthread_mutex_unlock(&p->mu);
        if (down < cap) cap = down;
        else if (up > cap) cap = up;
    }
    pthread_mutex_lock(&p->mu);
    if (cap != p->vq_cap) {
        cd_log("memory: %ld MB available, video queue cap now %zu KiB", kb < 0 ? -1 : kb / 1024, cap / 1024);
        p->vq_cap = cap;
        pthread_cond_broadcast(&p->cv);
    }
    pthread_mutex_unlock(&p->mu);
}

const char *cd_player_open(cd_player *p, const cd_open_args *a)
{
    check_memory(p);
    if (cd_player_state(p) != CD_ST_IDLE) cd_player_stop(p, "open");
    pthread_mutex_lock(&p->mu);
    if (p->wedged) { pthread_mutex_unlock(&p->mu); return "wedged"; }
    if (cd_sm_next(p->state, CD_EV_OPEN) < 0) { pthread_mutex_unlock(&p->mu); return "bad_state"; }
    snprintf(p->url, sizeof p->url, "%s", a->url);
    p->has_auth = a->user != NULL;
    snprintf(p->user, sizeof p->user, "%s", a->user ? a->user : "");
    snprintf(p->pass, sizeof p->pass, "%s", a->pass ? a->pass : "");
    p->start_ms = a->start_ms;
    p->autoplay = a->autoplay;
    p->intent_play = a->autoplay;
    p->audio_track_req = a->audio_track;
    p->nlangs = a->nlangs;
    memcpy(p->langs, a->langs, sizeof p->langs);
    p->atag_len = a->audio_tag && a->audio_tag_len <= sizeof p->atag ? a->audio_tag_len : 0;
    if (p->atag_len) memcpy(p->atag, a->audio_tag, p->atag_len);
    p->pcm_mode = a->audio_pcm;
    p->pcm_track = -1;
    p->pcm_on = 0;
    p->pcm_route = p->pcm_dev_route = NULL;
    p->pcm_epoch++;
    p->pcm_st = PS_OFF;
    p->pcm_reason = NULL;
    p->pcm_err = 0;
    p->pcm_lock_valid = 0;
    p->pcm_dev_open = 0;
    p->pcm_buffer_ms = p->pcm_period_ms = 0;
    p->pcm_hold_since = 0;
    p->pcm_stuck = 0;
    p->pcm_fail_at = 0;
    p->aclk_valid = p->snap_pending = 0;
    p->pcm_ring_ms_now = 0;
    memset(&p->pst, 0, sizeof p->pst);
    p->card_id = 0;
    p->card_path[0] = '\0';
    if (p->pcm_mode) {
        p->ring = cd_aring_new(p->cfg.pcm_ring_ms + PCM_RETAIN_MS);
        if (!p->ring) { pthread_mutex_unlock(&p->mu); return "internal"; }
        cd_aring_reset(p->ring, p->audio_gen, a->start_ms * 1000 - PCM_RETAIN_MS * 1000LL);
    }
    p->first_buffered = 0;
    p->video_on = 0; /* every session starts with video off (ARCHITECTURE §7.7) */
    p->video_epoch++;
    p->reconnecting = 0;
    p->seek_gen = 0;
    p->seek_target = -1;
    p->seek_resync = 0;
    p->vconsumed = 0;
    p->audio_skip_until = p->a_until = p->a_next_us = INT64_MIN;
    p->clk_nofile.last_elapsed = -1;
    p->clk_nofile.back_ms = p->clk_nofile.fwd_ms = 0;
    memset(p->clock_why, 0, sizeof p->clock_why);
    p->clock_back_ms = 0;
    p->eof = 0;
    p->q_last_end = -1;
    p->clk_run = 0;
    clock_set(p, a->start_ms);
    p->duration_ms = -1;
    p->last_shown_ms = -1;
    p->frame_dur_ms = 40;
    p->decoded = p->shown = p->dropped = p->dec_errors = 0;
    p->aac_framed = p->aac_need_check = 0;
    p->a_done = 0;
    p->a_dropped = p->a_failures = 0;
    memset(&p->atst, 0, sizeof p->atst);
    p->afile_id = 0;
    p->vidx = p->aidx = -1;
    p->dec_kind = CD_DEC_NONE;
    p->degraded = 0;
    p->audio_player[0] = '\0';
    p->clock_ticks = p->clock_ignored = 0;
    p->degraded_reason = NULL;
    p->opened_at = cd_now_ms();
    p->buffering_since = 0;
    p->last_progress = 0;
    __atomic_store_n(&p->net.attempt, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&p->net.wait_since, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&p->net.bytes, 0, __ATOMIC_RELAXED);
    sess_event(p, CD_EV_OPEN, "open");
    pthread_mutex_unlock(&p->mu);
    if (pthread_create(&p->demux_th, NULL, demux_main, p) != 0) {
        fail(p, "internal", "thread", 0);
        return NULL;
    }
    p->demux_started = 1;
    return NULL;
}

static const char *simple(cd_player *p, cd_event ev, int intent)
{
    int r;
    pthread_mutex_lock(&p->mu);
    r = sess_event(p, ev, NULL);
    if (r != CD_TR_INVALID && intent >= 0) p->intent_play = intent;
    pthread_mutex_unlock(&p->mu);
    return r == CD_TR_INVALID ? "bad_state" : NULL;
}

const char *cd_player_play(cd_player *p) { return simple(p, CD_EV_PLAY, 1); }
const char *cd_player_pause(cd_player *p) { return simple(p, CD_EV_PAUSE, 0); }
const char *cd_player_suspend(cd_player *p) { return simple(p, CD_EV_SUSPEND, -1); }
const char *cd_player_resume(cd_player *p) { return simple(p, CD_EV_RESUME, 0); }

const char *cd_player_seek(cd_player *p, int64_t ms, int relative)
{
    int64_t target;
    pthread_mutex_lock(&p->mu);
    target = relative ? play_pos(p) + ms : ms; /* quick presses add up: not from the old place while Seeking */
    if (target < 0) target = 0;
    if (p->duration_ms > 0 && target > p->duration_ms) target = p->duration_ms;
    if (sess_event(p, CD_EV_SEEK, "seek") == CD_TR_INVALID) { pthread_mutex_unlock(&p->mu); return "bad_state"; }
    p->seek_target = target;
    p->seek_resync = 0;
    /* The sound of the old position is void now. The newest file stays on disk until the next cut or
     * stop (MediaPlayer may still read it), but its clock ticks are ignored. */
    p->audio_gen++;
    astore_clear(p);
    if (p->ring) {
        /* pcm: the old position's sound is void; what the audio thread decodes from the keyframe before the target
         * is dropped up to the target (the floor), the writer drops and starts again at the target */
        cd_aring_reset(p->ring, p->audio_gen, target * 1000 - PCM_RETAIN_MS * 1000LL);
        p->pcm_epoch++;
        p->aclk_valid = 0;
    }
    afiles_prune(p, 1);
    if (p->nafiles) p->afiles[0].stale = 1;
    p->clk_nofile.last_elapsed = -1;
    p->clk_nofile.back_ms = p->clk_nofile.fwd_ms = 0;
    bump_gen_locked(p);
    pthread_mutex_unlock(&p->mu);
    return NULL;
}

void cd_player_video(cd_player *p, int on)
{
    pthread_mutex_lock(&p->mu);
    if (p->video_on != !!on) {
        p->video_on = !!on;
        p->video_epoch++;
        if (on && p->vconsumed) {
            /* Video on mid-session (e.g. parked after driving): the packets since the last keyframe
             * are gone (dropped while gated, or fed to the decoder that the gate flushed). Re-read
             * video from the keyframe before the clock position without touching audio or state. */
            switch (p->state) {
            case CD_ST_PLAYING: case CD_ST_PAUSED: case CD_ST_BUFFERING: case CD_ST_READY:
            case CD_ST_RECONNECTING: case CD_ST_SUSPENDED:
                p->seek_target = clock_pos(p);
                p->seek_resync = 1;
                bump_gen_locked(p);
                break;
            default: /* Seeking: the pending seek shows its frame; Ended/Error/Idle: nothing to show */
                break;
            }
        }
        emit_flags_locked(p);
        pthread_cond_broadcast(&p->cv);
    }
    pthread_mutex_unlock(&p->mu);
}

void cd_player_clock(cd_player *p, int64_t elapsed_ms, int64_t mono_ms, long long file_id, cd_clock_res *res)
{
    /* The player's own clock is the timeline; a MediaPlayer reading may only correct it within limits
     * (docs/PLAYER.md §5). A stopped MediaPlayer keeps answering with the same currentItemTime: such
     * a reading, stamped with a fresh monoMs, pulled the picture back once a second on the car (0.1.3).
     * monoMs must be CLOCK_MONOTONIC (ms) at the moment elapsedMs was true. */
    int64_t now, d = 0;
    clkrec *c = NULL;
    int why = -1, i;
    memset(res, 0, sizeof *res);
    pthread_mutex_lock(&p->mu);
    now = cd_now_ms();
    if (p->pcm_mode) why = CK_ROUTE; /* the device is the clock */
    else if (p->state != CD_ST_PLAYING || p->abort) why = CK_STATE;
    else if (mono_ms > now + CD_CLOCK_MAX_AHEAD_MS || now - mono_ms > CD_CLOCK_MAX_AGE_MS) why = CK_TIME;
    else {
        int64_t base = 0;
        if (file_id < 0) c = &p->clk_nofile;
        for (i = 0; !c && i < p->nafiles; i++)
            if (p->afiles[i].id == file_id && !p->afiles[i].stale) { c = &p->afiles[i].clk; base = p->afiles[i].start_ms; }
        if (!c) why = CK_FILE;
        else {
            d = base + elapsed_ms + (now - mono_ms) - (p->clk_media + (now - p->clk_mono));
            res->has_drift = 1;
            res->drift_ms = d;
            if (elapsed_ms <= c->last_elapsed) why = CK_REPEAT;
            else {
                c->last_elapsed = elapsed_ms;
                if (d > CD_CLOCK_MAX_STEP_MS || d < -CD_CLOCK_MAX_STEP_MS) why = CK_FAR;
                else if (d < -CD_CLOCK_DEAD_MS && c->back_ms - d > CD_CLOCK_MAX_BACK_MS) why = CK_BUDGET;
                else if (d > CD_CLOCK_DEAD_MS && c->fwd_ms + d > CD_CLOCK_MAX_FWD_MS) why = CK_BUDGET;
            }
        }
    }
    if (why >= 0) {
        p->clock_ignored++;
        p->clock_why[why]++;
        res->why = CK_NAMES[why];
    } else {
        res->applied = 1;
        p->clock_ticks++;
        if (d > CD_CLOCK_DEAD_MS || d < -CD_CLOCK_DEAD_MS) {
            if (d < 0) { c->back_ms -= d; p->clock_back_ms -= d; }
            else c->fwd_ms += d;
            p->clk_media += (now - p->clk_mono) + d;
            p->clk_mono = now;
            pthread_cond_broadcast(&p->cv);
        }
    }
    pthread_mutex_unlock(&p->mu);
}

void cd_player_audio_player(cd_player *p, const char *state)
{
    pthread_mutex_lock(&p->mu);
    snprintf(p->audio_player, sizeof p->audio_player, "%s", state);
    pthread_mutex_unlock(&p->mu);
}

void cd_player_offset(cd_player *p, int ms)
{
    pthread_mutex_lock(&p->mu);
    p->offset_ms = ms;
    pthread_mutex_unlock(&p->mu);
}

const char *cd_player_audio_out(cd_player *p, int on, const char *route, char *data, size_t cap, const char **detail)
{
    const cd_pcm_route_t *r = on ? cd_pcm_route(route) : NULL;
    const char *why = NULL;
    int st;
    *detail = NULL;
    pthread_mutex_lock(&p->mu);
    if (!p->pcm_mode || p->state == CD_ST_IDLE || p->wedged) {
        pthread_mutex_unlock(&p->mu);
        *detail = "route";
        return "bad_state";
    }
    if (!on) {
        /* idempotent: the writer drops and closes the device (event off when one was open) */
        if (p->pcm_on) {
            p->pcm_on = 0;
            p->pcm_epoch++;
            p->aclk_valid = 0;
            pthread_cond_broadcast(&p->cv);
        }
        snprintf(data, cap, "{\"state\":\"off\",\"writtenMs\":%llu,\"xruns\":%llu}",
                 (unsigned long long)(p->pst.written * 1000 / CD_PCM_RATE), (unsigned long long)p->pst.xruns);
        pthread_mutex_unlock(&p->mu);
        return NULL;
    }
    if (!r) { pthread_mutex_unlock(&p->mu); *detail = "route"; return "bad_request"; }
    if (p->state == CD_ST_ENDED || p->state == CD_ST_ERROR || p->state == CD_ST_SUSPENDED) {
        /* the writer opens nothing in these states: an `opening` reply would never be followed by an event */
        pthread_mutex_unlock(&p->mu);
        *detail = "state";
        return "bad_state";
    }
    if (p->pcm_track == 0) {
        p->pcm_route = r;
        pcm_emit_locked(p, PS_NONE, NULL, 0, 0);
        st = PS_NONE;
    } else if (!cd_pcm_usable(&why)) {
        p->pcm_route = r;
        p->pcm_on = 0;
        pcm_emit_locked(p, PS_FAILED, why, 0, 0);
        st = PS_FAILED;
    } else {
        if (!p->pcm_on || p->pcm_route != r) p->pcm_epoch++;
        p->pcm_on = 1;
        p->pcm_route = r;
        p->pcm_fail_at = 0; /* the UI asked: try at once */
        if (p->pcm_dev_open && p->pcm_dev_route == r) st = p->pcm_st;
        else st = p->pcm_st = PS_OPENING; /* the writer emits `opening` when it begins */
        pthread_cond_broadcast(&p->cv);
    }
    snprintf(data, cap, "{\"state\":\"%s\"}", PS_NAMES[st]);
    pthread_mutex_unlock(&p->mu);
    return NULL;
}

int cd_player_card_ok(void)
{
    uint8_t f[CD_AT_SILENT_MAX];
    return cd_at_silent_adts(f, sizeof f) > 0;
}

const char *cd_player_car_card(cd_player *p, int64_t from_ms, cd_card_res *out, const char **detail)
{
    uint8_t frame[CD_AT_SILENT_MAX], *tag = NULL;
    int flen = cd_at_silent_adts(frame, sizeof frame), capped = 0, fd, bad;
    size_t tl = 0;
    int64_t len, nfr, opened;
    char old[CD_CUT_PATH];
    memset(out, 0, sizeof *out);
    *detail = NULL;
    pthread_mutex_lock(&p->mu);
    if (p->wedged || p->abort || p->state == CD_ST_IDLE || p->state == CD_ST_RESOLVING || p->state == CD_ST_CONNECTING
        || p->state == CD_ST_ERROR) {
        pthread_mutex_unlock(&p->mu);
        return "bad_state";
    }
    if (flen <= 0 || make_sdir(p) < 0) { pthread_mutex_unlock(&p->mu); *detail = "audio_file"; return "internal"; }
    len = cd_card_len_ms(p->duration_ms, from_ms, &capped);
    if (p->atag_len && (tag = malloc(p->atag_len + CD_ID3_TIME_MAX)))
        tl = cd_id3_for_cut(p->atag, p->atag_len, from_ms, p->duration_ms, tag, p->atag_len + CD_ID3_TIME_MAX);
    memcpy(old, p->card_path, sizeof old);
    p->card_path[0] = '\0';
    snprintf(out->path, sizeof out->path, "%s/card-%d.aac", p->sdir, ++p->card_id);
    opened = p->opened_at;
    pthread_mutex_unlock(&p->mu);
    if (old[0]) cd_card_kill(old); /* a new card replaces the old one */
    fd = open(out->path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0644);
    if (fd < 0) {
        cd_log("card: cannot create file (%s)", strerror(errno));
        free(tag);
        *detail = "audio_file";
        return "internal";
    }
    nfr = cd_card_frames(len);
    bad = fchmod(fd, 0644) < 0 || cd_card_write(fd, tag, tl, frame, (size_t)flen, nfr) < 0; /* readable by MediaPlayer */
    if (bad) cd_log("card: write failed (%s)", strerror(errno));
    if (close(fd) < 0) bad = 1;
    free(tag);
    if (bad) { unlink(out->path); *detail = "audio_write"; return "internal"; }
    pthread_mutex_lock(&p->mu);
    if (p->abort || p->wedged || p->opened_at != opened || p->state == CD_ST_IDLE) {
        pthread_mutex_unlock(&p->mu);
        cd_card_kill(out->path);
        return "bad_state";
    }
    memcpy(p->card_path, out->path, sizeof p->card_path);
    pthread_mutex_unlock(&p->mu);
    out->len_ms = len;
    out->bytes = (size_t)(nfr * flen);
    out->tag_bytes = tl;
    out->capped = capped;
    cd_log("card: %lld ms from %lld ms, %zu bytes", (long long)len, (long long)from_ms, out->bytes + tl);
    return NULL;
}

cd_state cd_player_state(cd_player *p)
{
    cd_state s;
    pthread_mutex_lock(&p->mu);
    s = p->state;
    pthread_mutex_unlock(&p->mu);
    return s;
}

void cd_player_status(cd_player *p, char *out, size_t cap)
{
    cd_jw w;
    char tmp[512];
    size_t fbytes = 0;
    int i;
    pthread_mutex_lock(&p->mu);
    cd_jw_begin(&w, out, cap);
    cd_jw_str(&w, "state", cd_state_name(p->state));
    cd_jw_int(&w, "posMs", clock_pos(p));
    if (p->duration_ms >= 0) cd_jw_int(&w, "durationMs", p->duration_ms); else cd_jw_null(&w, "durationMs");
    cd_jw_int(&w, "bufferedMs", buffered_ms(p));
    cd_jw_bool(&w, "videoOn", p->video_on);
    cd_jw_bool(&w, "intentPlay", p->intent_play);
    flags_json(p, &w);
    snprintf(tmp, sizeof tmp, "{\"pkts\":%d,\"bytes\":%zu,\"ms\":%lld,\"eof\":%s,\"capBytes\":%zu}", p->qn, p->qbytes,
             (long long)(p->qh ? p->q_last_end - p->qh->pts_ms : 0), p->eof ? "true" : "false", p->vq_cap);
    cd_jw_raw(&w, "queue", tmp);
    for (i = 0; i < p->nafiles; i++) fbytes += p->afiles[i].bytes;
    snprintf(tmp, sizeof tmp, "{\"files\":%d,\"bytes\":%zu,\"storeMs\":%lld,\"storeBytes\":%zu,\"leadMs\":%lld}", p->nafiles,
             fbytes, (long long)(p->ah ? p->at->end_ms - p->ah->ms : 0), p->abytes, (long long)audio_lead_ms(p));
    cd_jw_raw(&w, "audio", tmp);
    if (p->atr) {
        snprintf(tmp, sizeof tmp, "{\"codec\":\"%s\",\"frames\":%llu,\"errors\":%llu,\"gaps\":%llu,\"gapMs\":%lld,"
                 "\"overlaps\":%llu,\"restarts\":%llu,\"packets\":%llu,\"queued\":%d,\"queuedBytes\":%zu,\"dropped\":%llu,"
                 "\"failures\":%llu,\"done\":%s}", cd_at_decoder_name(p->atr), (unsigned long long)p->atst.frames,
                 (unsigned long long)p->atst.errors, (unsigned long long)p->atst.gaps, (long long)(p->atst.gap_us / 1000),
                 (unsigned long long)p->atst.overlaps, (unsigned long long)p->atst.restarts, (unsigned long long)p->atst.packets,
                 p->rn, p->rbytes, (unsigned long long)p->a_dropped, (unsigned long long)p->a_failures, p->a_done ? "true" : "false");
        cd_jw_raw(&w, "transcode", tmp);
    } else {
        cd_jw_null(&w, "transcode");
    }
    snprintf(tmp, sizeof tmp, "{\"decoded\":%llu,\"shown\":%llu,\"dropped\":%llu,\"decodeErrors\":%llu,\"lastShownMs\":%lld}",
             (unsigned long long)p->decoded, (unsigned long long)p->shown, (unsigned long long)p->dropped,
             (unsigned long long)p->dec_errors, (long long)p->last_shown_ms);
    cd_jw_raw(&w, "frames", tmp);
    cd_jw_int(&w, "mgvfSeq", p->mgvf_seq);
    cd_jw_str(&w, "decoder", cd_dec_kind_name(p->dec_kind));
    cd_jw_bool(&w, "decoderOpen", p->dec != NULL);
    if (p->degraded && p->degraded_reason) cd_jw_str(&w, "degradedReason", p->degraded_reason);
    else cd_jw_null(&w, "degradedReason");
    if (p->audio_player[0]) cd_jw_str(&w, "audioPlayer", p->audio_player); else cd_jw_null(&w, "audioPlayer");
    {
        int n = snprintf(tmp, sizeof tmp, "{\"applied\":%llu,\"ignored\":%llu", (unsigned long long)p->clock_ticks,
                         (unsigned long long)p->clock_ignored);
        for (i = 0; i < CK__COUNT; i++)
            n += snprintf(tmp + n, sizeof tmp - (size_t)n, ",\"%s\":%llu", CK_NAMES[i], (unsigned long long)p->clock_why[i]);
        snprintf(tmp + n, sizeof tmp - (size_t)n, ",\"backMs\":%lld}", (long long)p->clock_back_ms);
    }
    cd_jw_raw(&w, "clock", tmp);
    cd_jw_int(&w, "offsetMs", p->offset_ms);
    cd_jw_str(&w, "route", p->pcm_mode ? "pcm" : "mediaplayer");
    if (p->pcm_mode) {
        const cd_pcm_route_t *r = pcm_ev_route(p);
        char lk[160], big[1024];
        if (p->pcm_lock_valid)
            snprintf(lk, sizeof lk, "{\"state\":\"%s\",\"gid\":%ld,\"mode\":\"%04o\"}", p->pcm_lock.state, p->pcm_lock.gid, p->pcm_lock.mode);
        else
            snprintf(lk, sizeof lk, "null");
        snprintf(big, sizeof big,
                 "{\"on\":%s,\"route\":%s%s%s,\"device\":%s%s%s,\"state\":\"%s\",\"reason\":%s%s%s,\"err\":%d,\"clock\":\"%s\","
                 "\"opens\":%llu,\"writtenFrames\":%llu,\"silenceFrames\":%llu,\"lateFrames\":%llu,\"delayMs\":%lld,"
                 "\"bufferMs\":%d,\"periodMs\":%d,\"ringMs\":%lld,\"xruns\":%llu,\"recoverFails\":%llu,\"starves\":%llu,"
                 "\"starveMs\":%lld,\"stalls\":%llu,\"snaps\":%llu,\"driftMs\":%lld,\"lock\":%s}",
                 p->pcm_on ? "true" : "false", r ? "\"" : "", r ? r->name : "null", r ? "\"" : "",
                 r ? "\"" : "", r ? cd_pcm_device(r) : "null", r ? "\"" : "", PS_NAMES[p->pcm_st],
                 p->pcm_reason ? "\"" : "", p->pcm_reason ? p->pcm_reason : "null", p->pcm_reason ? "\"" : "", p->pcm_err,
                 p->aclk_valid ? "pcm" : "mono", (unsigned long long)p->pst.opens, (unsigned long long)p->pst.written,
                 (unsigned long long)p->pst.silence, (unsigned long long)p->pst.late, (long long)p->pst.delay_ms,
                 p->pcm_dev_open ? p->pcm_buffer_ms : 0, p->pcm_dev_open ? p->pcm_period_ms : 0, (long long)p->pcm_ring_ms_now,
                 (unsigned long long)p->pst.xruns, (unsigned long long)p->pst.recover_fails, (unsigned long long)p->pst.starves,
                 (long long)p->pst.starve_ms, (unsigned long long)p->pst.stalls, (unsigned long long)p->pst.snaps,
                 (long long)p->pst.drift_ms, lk);
        cd_jw_raw(&w, "pcm", big);
    } else {
        cd_jw_null(&w, "pcm");
    }
    /* drop the trailing newline: the caller embeds this object */
    if (cd_jw_end(&w) > 2) { w.len -= 1; w.buf[w.len] = '\0'; }
    pthread_mutex_unlock(&p->mu);
}

/* mu held: the `progress` event (docs/PLAYER.md §7), at most one per cfg.progress_ms:
 *   connecting    Resolving / Connecting (waitedMs since open)
 *   reconnecting  flags.reconnecting (waitedMs since the outage began)
 *   buffering     Buffering (waitedMs since it began, percent of the start threshold) */
static void progress_locked(cd_player *p)
{
    char buf[256];
    cd_jw w;
    const char *stage = NULL;
    int64_t now = cd_now_ms(), waited = 0, since;
    int64_t attempt = __atomic_load_n(&p->net.attempt, __ATOMIC_RELAXED);
    int64_t bytes = __atomic_load_n(&p->net.bytes, __ATOMIC_RELAXED);
    int pct = -1;
    switch (p->state) {
    case CD_ST_RESOLVING: case CD_ST_CONNECTING:
        stage = "connecting";
        waited = now - p->opened_at;
        break;
    case CD_ST_IDLE: case CD_ST_ERROR: case CD_ST_ENDED:
        break;
    default:
        if (p->reconnecting) {
            stage = "reconnecting";
            since = __atomic_load_n(&p->net.wait_since, __ATOMIC_RELAXED);
            waited = since ? now - since : 0;
        } else if (p->state == CD_ST_BUFFERING) {
            int64_t need = start_need_ms(p);
            stage = "buffering";
            waited = p->buffering_since ? now - p->buffering_since : 0;
            pct = need > 0 ? (int)(lead_ms(p) * 100 / need) : 99;
            if (pct > 99) pct = 99;
            if (pct < 0) pct = 0;
        }
    }
    if (!stage || now - p->last_progress < p->cfg.progress_ms) return;
    p->last_progress = now;
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "progress");
    cd_jw_str(&w, "stage", stage);
    cd_jw_int(&w, "attempt", attempt > 0 ? attempt : 1);
    cd_jw_int(&w, "waitedMs", waited > 0 ? waited : 0);
    cd_jw_int(&w, "bytes", bytes);
    if (pct >= 0) cd_jw_int(&w, "percent", pct);
    emit_jw(p, &w, CD_COAL_PROGRESS);
}

void cd_player_tick(cd_player *p, int suspend_timeout_ms)
{
    int timeout = 0;
    if (cd_player_state(p) != CD_ST_IDLE && cd_now_ms() - p->mem_checked >= 5000) check_memory(p);
    pthread_mutex_lock(&p->mu);
    if (p->pcm_mode) {
        int64_t since = __atomic_load_n(&p->pcm_call_since, __ATOMIC_SEQ_CST);
        pcm_trim_locked(p); /* also when the audio thread is blocked */
        if (since && !p->pcm_stuck) {
            int open = __atomic_load_n(&p->pcm_call_open, __ATOMIC_SEQ_CST);
            int64_t lim = open ? p->cfg.pcm_open_timeout_ms : p->cfg.pcm_call_timeout_ms;
            if (cd_now_ms() - since > lim) {
                /* Watchdog: a libasound call did not return. PCM off for the process; the writer is left in its
                 * call (a stop abandons the session to the reaper, the bounded-stop path); the picture goes on. */
                const char *why = open ? "open_timeout" : "alsa_stuck";
                p->pcm_stuck = 1;
                p->aclk_valid = 0;
                p->pcm_dev_open = 0;
                cd_pcm_disable(why);
                cd_log("pcm: an ALSA call has not returned for %lld ms: PCM off for this process (%s)",
                       (long long)(cd_now_ms() - since), why);
                pcm_emit_locked(p, PS_FAILED, why, 0, 0);
                pthread_cond_broadcast(&p->cv);
            }
        }
    }
    check_buffered(p); /* the soft start rule must also work while the demuxer waits for the network */
    progress_locked(p);
    if ((p->state == CD_ST_RESOLVING || p->state == CD_ST_CONNECTING) && !p->abort
        && cd_now_ms() - p->opened_at >= (int64_t)p->cfg.open_timeout_ms + 15000) {
        /* Safety net: every wait of the source is capped at open_timeout_ms; getting here means
         * something else held the session (e.g. a decoder open past its watchdog). */
        cd_log("session: still %s %d ms after open: giving up", cd_state_name(p->state), p->cfg.open_timeout_ms + 15000);
        p->abort = 1;
        pthread_cond_broadcast(&p->cv);
        fail_locked(p, "network", "open_timeout", 1);
    }
    if (p->state == CD_ST_PLAYING && cd_now_ms() - p->last_time_emit >= 250) {
        char buf[256];
        cd_jw w;
        p->last_time_emit = cd_now_ms();
        cd_jw_begin(&w, buf, sizeof buf);
        cd_jw_str(&w, "ev", "time");
        cd_jw_int(&w, "posMs", clock_pos(p));
        if (p->duration_ms >= 0) cd_jw_int(&w, "durationMs", p->duration_ms);
        cd_jw_int(&w, "bufferedMs", buffered_ms(p));
        emit_jw(p, &w, CD_COAL_TIME);
    }
    if (p->state == CD_ST_SUSPENDED && cd_now_ms() - p->suspended_at >= suspend_timeout_ms) timeout = 1;
    pthread_mutex_unlock(&p->mu);
    if (timeout) stop_ev(p, CD_EV_TIMEOUT, "suspend_timeout");
}

int cd_player_wedged(cd_player *p)
{
    int w;
    pthread_mutex_lock(&p->mu);
    w = p->wedged;
    pthread_mutex_unlock(&p->mu);
    return w;
}

void cd_player_release(cd_player *p)
{
    int done;
    pthread_mutex_lock(&p->mu);
    done = p->reap_done;
    p->released = 1;
    pthread_mutex_unlock(&p->mu);
    if (done) player_destroy(p);
}

void cd_player_decoder(cd_player *p, cd_dec_kind *kind, int *degraded, const char **reason)
{
    pthread_mutex_lock(&p->mu);
    *kind = p->dec_kind;
    *degraded = p->degraded;
    *reason = p->degraded ? p->degraded_reason : NULL;
    pthread_mutex_unlock(&p->mu);
}

void cd_player_free(cd_player *p)
{
    if (!p) return;
    cd_player_stop(p, "quit");
    if (cd_player_wedged(p)) { cd_player_release(p); return; } /* the reaper frees it, if ever */
    player_destroy(p);
}
