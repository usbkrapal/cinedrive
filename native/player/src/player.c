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
#include "json.h"
#include "log.h"
#include "mgvf.h"
#include "source.h"

#define AVIO_BUF 65536
#define MAX_AFILES 64
#define EV_BUF 16384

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
    c->vq_max_ms = 6000;
    c->vq_max_bytes = 16 * 1024 * 1024;
    c->vq_max_pkts = 4096;
    c->start_ms = 6000;
    c->audio_chunk_ms = 60000;
    c->audio_max_bytes = 32 * 1024 * 1024;
    c->audio_keep_behind_ms = 10000;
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
}

typedef struct qpkt {
    AVPacket *pkt;
    int64_t pts_ms, end_ms;
    unsigned gen;
    struct qpkt *next;
} qpkt;

typedef struct {
    int id;
    int open;
    int64_t start_ms, until_ms;
    size_t bytes;
    char path[640];
} afile;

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
    afile afiles[MAX_AFILES];
    int nafiles;
    size_t abytes;
    int64_t last_time_emit, suspended_at;
    char sdir[512];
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
    pthread_t demux_th, vout_th;
    int demux_started, vout_started;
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
    int afd, afile_id;
    int64_t afile_start, afile_until, afile_emitted;
    int audio_skip;                 /* after a video resync: skip audio packets already written */
    int64_t audio_skip_until;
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
    if (p->qn >= p->cfg.vq_max_pkts || p->qbytes >= (size_t)p->cfg.vq_max_bytes) return 1;
    return p->qh && p->q_last_end - p->qh->pts_ms >= p->cfg.vq_max_ms;
}

static int64_t buffered_ms(cd_player *p)
{
    int64_t ahead;
    if (!p->qh) return 0;
    ahead = p->q_last_end - clock_pos(p);
    return ahead > 0 ? ahead : 0;
}

static void check_buffered(cd_player *p)
{
    int need;
    if (p->state != CD_ST_BUFFERING) return;
    need = p->cfg.start_ms;
    if (need > p->cfg.vq_max_ms * 3 / 4) need = p->cfg.vq_max_ms * 3 / 4;
    if (!(p->eof || q_full(p) || buffered_ms(p) >= need)) return;
    if (!p->first_buffered && !p->autoplay) sess_event(p, CD_EV_BUFFERED_READY, "buffered");
    else sess_event(p, p->intent_play ? CD_EV_BUFFERED_PLAY : CD_EV_BUFFERED_PAUSE, "buffered");
    p->first_buffered = 1;
}

/* ------------------------------------------------------------------------------------------ */
/* audio: AAC remux to rotating ADTS files (ADR-0004)                                           */

static void afiles_cleanup_locked(cd_player *p, int all)
{
    int i, j = 0;
    int64_t pos = clock_pos(p);
    for (i = 0; i < p->nafiles; i++) {
        afile *f = &p->afiles[i];
        if (all || (!f->open && f->until_ms + p->cfg.audio_keep_behind_ms < pos)) {
            unlink(f->path);
            p->abytes -= f->bytes;
            continue;
        }
        if (j != i) p->afiles[j] = *f;
        j++;
    }
    p->nafiles = j;
}

static void emit_audio_append(cd_player *p, int closed, int final)
{
    char buf[256];
    cd_jw w;
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "audioAppend");
    cd_jw_int(&w, "fileId", p->afile_id);
    cd_jw_int(&w, "untilMs", p->afile_until);
    if (closed) cd_jw_bool(&w, "closed", 1);
    if (final) cd_jw_bool(&w, "final", 1);
    pthread_mutex_lock(&p->mu);
    emit_jw(p, &w, 0);
    pthread_mutex_unlock(&p->mu);
    p->afile_emitted = p->afile_until;
}

static void audio_close(cd_player *p, int final)
{
    int i;
    if (p->afd < 0) return;
    close(p->afd);
    p->afd = -1;
    pthread_mutex_lock(&p->mu);
    for (i = 0; i < p->nafiles; i++)
        if (p->afiles[i].id == p->afile_id) { p->afiles[i].open = 0; p->afiles[i].until_ms = p->afile_until; }
    pthread_mutex_unlock(&p->mu);
    emit_audio_append(p, 1, final);
}

static int audio_open(cd_player *p, int64_t start_ms)
{
    char buf[1024];
    cd_jw w;
    afile *f;
    pthread_mutex_lock(&p->mu);
    if (p->wedged) { pthread_mutex_unlock(&p->mu); return -1; } /* abandoned: its files are gone for good */
    if (p->nafiles >= MAX_AFILES) afiles_cleanup_locked(p, 0);
    if (p->nafiles >= MAX_AFILES) { pthread_mutex_unlock(&p->mu); return -1; }
    f = &p->afiles[p->nafiles];
    memset(f, 0, sizeof *f);
    f->id = ++p->afile_id;
    f->open = 1;
    f->start_ms = f->until_ms = start_ms;
    snprintf(f->path, sizeof f->path, "%s/a-%d.aac", p->sdir, f->id);
    p->afd = open(f->path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0644);
    if (p->afd < 0) { pthread_mutex_unlock(&p->mu); cd_log("audio: cannot create file (%s)", strerror(errno)); return -1; }
    fchmod(p->afd, 0644); /* readable by the car's MediaPlayer (PLAYER_RESEARCH §5.5) */
    p->nafiles++;
    p->afile_start = p->afile_until = p->afile_emitted = start_ms;
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "audioFile");
    cd_jw_int(&w, "fileId", f->id);
    cd_jw_str(&w, "path", f->path);
    cd_jw_int(&w, "startMs", start_ms);
    cd_jw_bool(&w, "final", 0);
    emit_jw(p, &w, 0);
    pthread_mutex_unlock(&p->mu);
    return 0;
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

static void audio_packet(cd_player *p, AVPacket *pkt)
{
    int64_t ts = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
    int64_t ms, dur;
    uint8_t hdr[CD_ADTS_HDR];
    size_t n = 0;
    int i;
    if (ts == AV_NOPTS_VALUE || pkt->size <= 0) return;
    ms = av_rescale_q(ts, p->atb, (AVRational){ 1, 1000 }) - p->base_ms;
    dur = pkt->duration > 0 ? av_rescale_q(pkt->duration, p->atb, (AVRational){ 1, 1000 }) : 21;
    if (p->aac_need_check) {
        p->aac_need_check = 0;
        p->aac_framed = cd_adts_is_framed(pkt->data, (size_t)pkt->size);
        if (!p->aac_framed) { fail(p, "unsupported_audio_codec", "aac_config_missing", 0); return; }
    }
    if (p->audio_skip) {
        /* Video resync re-reads from an earlier keyframe: these packets are already in the files. */
        if (ms + dur / 2 < p->audio_skip_until) return;
        p->audio_skip = 0;
    }
    if (p->afd >= 0 && ms - p->afile_start >= p->cfg.audio_chunk_ms) audio_close(p, 0);
    if (p->afd < 0 && audio_open(p, ms) < 0) {
        /* Without the audio files the car plays nothing: fail loudly, never play on silently. */
        fail(p, "internal", "audio_file", 0);
        return;
    }
    if (!p->aac_framed) {
        if (cd_adts_header(hdr, &p->aac, (size_t)pkt->size) < 0) return; /* oversized frame: skipped */
        n = sizeof hdr;
    }
    if ((n && write_all(p->afd, hdr, n)) || write_all(p->afd, pkt->data, (size_t)pkt->size)) {
        cd_log("audio: write failed (%s)", strerror(errno));
        fail(p, "internal", "audio_write", 0);
        return;
    }
    p->afile_until = ms + dur;
    pthread_mutex_lock(&p->mu);
    for (i = 0; i < p->nafiles; i++)
        if (p->afiles[i].id == p->afile_id) { p->afiles[i].bytes += n + (size_t)pkt->size; p->afiles[i].until_ms = p->afile_until; }
    p->abytes += n + (size_t)pkt->size;
    pthread_mutex_unlock(&p->mu);
    if (p->afile_until - p->afile_emitted >= 1000) emit_audio_append(p, 0, 0);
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
    p->seek_gen++;
    pthread_cond_broadcast(&p->cv);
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

static void emit_info(cd_player *p)
{
    char buf[EV_BUF]; /* not static: an abandoned player's demux thread may run at the same time */
    char tmp[512];
    cd_caps caps;
    cd_jw w;
    unsigned i;
    const AVCodecParameters *vp = p->fmt->streams[p->vidx]->codecpar;
    AVRational fr = p->fmt->streams[p->vidx]->avg_frame_rate;
    const char *prof = avcodec_profile_name(vp->codec_id, vp->profile);
    int first = 1;
    cd_vdec_caps_now(p->cfg.caps, &caps);
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "info");
    /* unknown duration (-1: no container duration): leave the key out (PLAYER_CLIENT.md: optional, ≥ 0) */
    if (p->duration_ms >= 0) cd_jw_int(&w, "durationMs", p->duration_ms);
    {
        char cont[32];
        snprintf(cont, sizeof cont, "%s", p->fmt->iformat->name);
        cont[strcspn(cont, ",")] = '\0';
        cd_jw_str(&w, "container", cont);
    }
    cd_jw_raw(&w, "video", ""); /* key only; the nested object is built by hand below */
    cd_jw_append(&w, "{\"codec\":");
    cd_jw_append_quoted(&w, codec_name(vp->codec_id));
    cd_jw_append(&w, ",\"profile\":");
    cd_jw_append_quoted(&w, prof ? prof : "");
    {
        /* the decoder the session will try first (flags.degraded tells if it fell back to sw) */
        cd_dec_kind k = vp->codec_id == AV_CODEC_ID_H264 ? caps.h264
                      : vp->codec_id == AV_CODEC_ID_HEVC ? caps.hevc : CD_DEC_NONE;
        snprintf(tmp, sizeof tmp, ",\"w\":%d,\"h\":%d,\"fps\":%.3f,\"decoder\":\"%s\",\"pixfmt\":", vp->width, vp->height,
                 fr.den ? (double)fr.num / fr.den : 0.0, cd_dec_kind_name(k));
    }
    cd_jw_append(&w, tmp);
    cd_jw_append_quoted(&w, vp->format >= 0 ? av_get_pix_fmt_name((enum AVPixelFormat)vp->format) : "");
    cd_jw_append(&w, "},\"audio\":[");
    for (i = 0; i < p->fmt->nb_streams; i++) {
        const AVStream *s = p->fmt->streams[i];
        const AVDictionaryEntry *lang;
        if (s->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) continue;
        lang = av_dict_get(s->metadata, "language", NULL, 0);
        snprintf(tmp, sizeof tmp, "%s{\"index\":%u,\"codec\":", first ? "" : ",", i);
        cd_jw_append(&w, tmp);
        cd_jw_append_quoted(&w, codec_name(s->codecpar->codec_id));
        snprintf(tmp, sizeof tmp, ",\"channels\":%d,\"default\":%s,\"selected\":%s,\"lang\":",
                 s->codecpar->ch_layout.nb_channels, (s->disposition & AV_DISPOSITION_DEFAULT) ? "true" : "false",
                 (int)i == p->aidx ? "true" : "false");
        cd_jw_append(&w, tmp);
        cd_jw_append_quoted(&w, lang && strlen(lang->value) <= 8 ? lang->value : "");
        cd_jw_append(&w, "}");
        first = 0;
    }
    cd_jw_append(&w, "],\"subs\":[]");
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
    int r, nth = 0, first_audio = -1, req_audio = -1;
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
    /* Audio track choice: requested n-th audio stream, else the first AAC one. */
    p->aidx = -1;
    for (i = 0; i < p->fmt->nb_streams; i++) {
        AVCodecParameters *ap = p->fmt->streams[i]->codecpar;
        if (ap->codec_type != AVMEDIA_TYPE_AUDIO) continue;
        if (first_audio < 0) first_audio = (int)i;
        if (p->audio_track_req >= 0 && nth == p->audio_track_req) req_audio = (int)i;
        if (p->audio_track_req < 0 && p->aidx < 0 && ap->codec_id == AV_CODEC_ID_AAC) p->aidx = (int)i;
        nth++;
    }
    if (p->audio_track_req >= 0) p->aidx = req_audio;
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
        if (ap->codec_id != AV_CODEC_ID_AAC) { fail(p, "unsupported_audio_codec", codec_name(ap->codec_id), 0); return -1; }
        p->atb = p->fmt->streams[p->aidx]->time_base;
        if (cd_aac_parse_asc(ap->extradata, (size_t)ap->extradata_size, &p->aac, &why) < 0) {
            if (strcmp(why, "aac_config_missing") == 0) p->aac_need_check = 1; /* maybe ADTS-framed packets */
            else { char d[64]; snprintf(d, sizeof d, "aac %s", why); fail(p, "unsupported_audio_codec", d, 0); return -1; }
        }
    }
    for (i = 0; i < p->fmt->nb_streams; i++)
        if ((int)i != p->vidx && (int)i != p->aidx) p->fmt->streams[i]->discard = AVDISCARD_ALL;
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
        /* process-wide counter: an abandoned player's session dir may still exist (stop_ev) */
        static int session_counter;
        snprintf(p->sdir, sizeof p->sdir, "%s/s%d-%d", p->cfg.media_dir, (int)getpid(),
                 __atomic_add_fetch(&session_counter, 1, __ATOMIC_RELAXED));
        if (mkdir(p->sdir, 0711) < 0 || chmod(p->sdir, 0711) < 0) {
            cd_log("audio: cannot create session dir (%s)", strerror(errno));
            p->sdir[0] = '\0';
            fail(p, "internal", "media_dir", 0);
            return -1;
        }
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

    for (;;) {
        int r;
        pthread_mutex_lock(&p->mu);
        for (;;) {
            if (p->abort || p->state == CD_ST_ERROR) break;
            afiles_cleanup_locked(p, 0);
            if (my_gen != p->seek_gen) break;
            if (p->eof || q_full(p) || p->abytes >= (size_t)p->cfg.audio_max_bytes) {
                check_buffered(p);
                timedwait_ms(p, 100);
                continue;
            }
            break;
        }
        if (p->abort || p->state == CD_ST_ERROR) { pthread_mutex_unlock(&p->mu); break; }
        if (my_gen != p->seek_gen) {
            int64_t ts;
            int resync = p->seek_resync;
            my_gen = p->seek_gen;
            ts = (p->seek_target + p->base_ms) * 1000;
            q_flush(p);
            p->vconsumed = 0;
            p->eof = 0;
            pthread_mutex_unlock(&p->mu);
            if (av_seek_frame(p->fmt, -1, ts, AVSEEK_FLAG_BACKWARD) < 0)
                avformat_seek_file(p->fmt, -1, INT64_MIN, ts, ts, 0);
            if (resync) {
                /* Video resync: re-read video from the keyframe before the position; audio goes on
                 * in the current file, packets already written are skipped. */
                p->audio_skip = 1;
                p->audio_skip_until = p->afile_until;
                continue;
            }
            /* Audio restarts in a new file at the first packet after the seek point. */
            p->audio_skip = 0;
            audio_close(p, 0);
            p->afile_until = INT64_MIN;
            pthread_mutex_lock(&p->mu);
            afiles_cleanup_locked(p, 1);
            pthread_mutex_unlock(&p->mu);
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
            if (my_gen == p->seek_gen) audio_close(p, 1);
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
            audio_packet(p, pkt);
            av_packet_unref(pkt);
        } else {
            av_packet_unref(pkt);
        }
    }
out:
    if (p->afd >= 0) { close(p->afd); p->afd = -1; } /* a stuck vout must not keep the file's blocks */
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
    p->afd = -1;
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
    if (p->afd >= 0) { close(p->afd); p->afd = -1; }
    pthread_mutex_lock(&p->mu);
    afiles_cleanup_locked(p, 1);
    p->abytes = 0;
    if (p->sdir[0]) { rmdir(p->sdir); p->sdir[0] = '\0'; }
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
                p->clk_run = 0;
                sess_event(p, ev, reason);
                p->muted = 1;
                /* the stuck thread may never end: give back now what is safe to free under the lock */
                q_flush(p);
                if (p->nafiles > 0) { afiles_cleanup_locked(p, 1); rmdir(p->sdir); }
                pthread_mutex_unlock(&p->mu);
                return NULL;
            }
            pthread_mutex_unlock(&p->mu);
        } else {
            pthread_join(p->demux_th, NULL);
            if (p->vout_started) pthread_join(p->vout_th, NULL);
        }
    }
    p->demux_started = p->vout_started = 0;
    if (!reaped) teardown(p);
    pthread_mutex_lock(&p->mu);
    p->abort = 0;
    p->clk_run = 0;
    sess_event(p, ev, reason);
    pthread_mutex_unlock(&p->mu);
    return NULL;
}

const char *cd_player_stop(cd_player *p, const char *reason) { return stop_ev(p, CD_EV_STOP, reason); }

const char *cd_player_open(cd_player *p, const cd_open_args *a)
{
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
    p->first_buffered = 0;
    p->video_on = 0; /* every session starts with video off (ARCHITECTURE §7.7) */
    p->video_epoch++;
    p->reconnecting = 0;
    p->seek_gen = 0;
    p->seek_target = -1;
    p->seek_resync = 0;
    p->vconsumed = 0;
    p->audio_skip = 0;
    p->afile_until = INT64_MIN;
    p->eof = 0;
    p->q_last_end = -1;
    p->clk_run = 0;
    clock_set(p, a->start_ms);
    p->duration_ms = -1;
    p->last_shown_ms = -1;
    p->frame_dur_ms = 40;
    p->decoded = p->shown = p->dropped = p->dec_errors = 0;
    p->aac_framed = p->aac_need_check = 0;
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
    target = relative ? clock_pos(p) + ms : ms;
    if (target < 0) target = 0;
    if (p->duration_ms > 0 && target > p->duration_ms) target = p->duration_ms;
    if (sess_event(p, CD_EV_SEEK, "seek") == CD_TR_INVALID) { pthread_mutex_unlock(&p->mu); return "bad_state"; }
    p->seek_target = target;
    p->seek_resync = 0;
    p->seek_gen++;
    pthread_cond_broadcast(&p->cv);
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
                p->seek_gen++;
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

int cd_player_clock(cd_player *p, int64_t elapsed_ms, int64_t mono_ms, long long file_id)
{
    /* Audio master (ADR-0004, docs/PLAYER.md §5): the UI forwards MediaPlayer currentItemTime.
     * With fileId the time is inside that ADTS file: media = file startMs + elapsed. A tick for a
     * file that is gone (deleted on seek: an old MediaPlayer tick racing a seek) is ignored.
     * Re-anchor when the extrapolated audio position drifts more than 120 ms from ours.
     * monoMs must be CLOCK_MONOTONIC (ms) read when the tick was taken: a tick from the future
     * (another clock, e.g. Date.now()) or older than CD_CLOCK_MAX_AGE_MS (another origin, or stuck
     * in a queue) would move the master clock by an arbitrary amount, so it is ignored. */
    int applied = 0;
    int64_t now = cd_now_ms();
    pthread_mutex_lock(&p->mu);
    if (p->state == CD_ST_PLAYING && mono_ms <= now + CD_CLOCK_MAX_AHEAD_MS && now - mono_ms <= CD_CLOCK_MAX_AGE_MS) {
        int64_t base = 0;
        int known = file_id < 0, i;
        for (i = 0; !known && i < p->nafiles; i++)
            if (p->afiles[i].id == file_id) { known = 1; base = p->afiles[i].start_ms; }
        if (known) {
            int64_t audio_pos = base + elapsed_ms + (now - mono_ms), d = audio_pos - clock_pos(p);
            applied = 1;
            p->clock_ticks++;
            if (d > 120 || d < -120) { clock_set(p, audio_pos); pthread_cond_broadcast(&p->cv); }
        }
    }
    if (!applied) p->clock_ignored++;
    pthread_mutex_unlock(&p->mu);
    return applied;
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
    char tmp[256];
    pthread_mutex_lock(&p->mu);
    cd_jw_begin(&w, out, cap);
    cd_jw_str(&w, "state", cd_state_name(p->state));
    cd_jw_int(&w, "posMs", clock_pos(p));
    if (p->duration_ms >= 0) cd_jw_int(&w, "durationMs", p->duration_ms); else cd_jw_null(&w, "durationMs");
    cd_jw_int(&w, "bufferedMs", buffered_ms(p));
    cd_jw_bool(&w, "videoOn", p->video_on);
    cd_jw_bool(&w, "intentPlay", p->intent_play);
    flags_json(p, &w);
    snprintf(tmp, sizeof tmp, "{\"pkts\":%d,\"bytes\":%zu,\"ms\":%lld,\"eof\":%s}", p->qn, p->qbytes,
             (long long)(p->qh ? p->q_last_end - p->qh->pts_ms : 0), p->eof ? "true" : "false");
    cd_jw_raw(&w, "queue", tmp);
    snprintf(tmp, sizeof tmp, "{\"files\":%d,\"bytes\":%zu}", p->nafiles, p->abytes);
    cd_jw_raw(&w, "audio", tmp);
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
    snprintf(tmp, sizeof tmp, "{\"applied\":%llu,\"ignored\":%llu}", (unsigned long long)p->clock_ticks,
             (unsigned long long)p->clock_ignored);
    cd_jw_raw(&w, "clock", tmp);
    cd_jw_int(&w, "offsetMs", p->offset_ms);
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
            int64_t need = p->cfg.start_ms;
            if (need > p->cfg.vq_max_ms * 3 / 4) need = p->cfg.vq_max_ms * 3 / 4;
            stage = "buffering";
            waited = p->buffering_since ? now - p->buffering_since : 0;
            pct = need > 0 ? (int)(buffered_ms(p) * 100 / need) : 99;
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
    pthread_mutex_lock(&p->mu);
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
