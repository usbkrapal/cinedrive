/* SPDX-License-Identifier: MIT */
#include "atrans.h"

#include <math.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

#include <libavutil/audio_fifo.h>
#include <libavutil/channel_layout.h>
#include <libavutil/mathematics.h>
#include <libavutil/opt.h>
#include <libswresample/swresample.h>

#include "adts.h"

#define MAX_CH 64

typedef struct opkt {
    struct opkt *next;
    int64_t us, dur_us;
    size_t len;
    uint8_t data[];
} opkt;

struct cd_atrans {
    AVCodecContext *dec, *enc;
    AVCodecParameters *par;         /* the stream's parameters: the decoder is opened again from them */
    int dec_err_run;                /* decoder errors since the last decoded frame */
    SwrContext *swr;
    AVChannelLayout in_layout;      /* what swr was set up for */
    int in_rate, in_fmt;
    AVAudioFifo *fifo;              /* 48 kHz stereo float planar, waiting for a whole encoder frame */
    AVFrame *frame, *eframe;
    AVPacket *epkt;
    AVRational tb;
    uint8_t *cbuf[2];               /* swr output */
    int cbuf_cap;
    int chain;                      /* origin known: samples are flowing */
    int drained;                    /* the encoder had its end: a new one before the next sample */
    int64_t origin_us;              /* film time of encoder sample 0 of this chain */
    int64_t fed;                    /* 48 kHz samples put into the fifo since the origin (silence too) */
    int64_t enc_pts;                /* samples given to the encoder (PCM mode: put out) since the origin */
    int pcm;                        /* CD_AT_OUT_PCM: S16 blocks out, no encoder */
    cd_aac_cfg acfg;
    opkt *oh, *ot;
    cd_at_stats st;
};

int cd_at_codec_ok(enum AVCodecID id)
{
    switch (id) {
    case AV_CODEC_ID_AC3: case AV_CODEC_ID_EAC3: case AV_CODEC_ID_DTS: case AV_CODEC_ID_TRUEHD:
    case AV_CODEC_ID_MP3: case AV_CODEC_ID_MP2: case AV_CODEC_ID_OPUS: case AV_CODEC_ID_VORBIS:
    case AV_CODEC_ID_FLAC: case AV_CODEC_ID_AAC:
    case AV_CODEC_ID_PCM_S16LE: case AV_CODEC_ID_PCM_S16BE: case AV_CODEC_ID_PCM_S24LE: case AV_CODEC_ID_PCM_S24BE:
    case AV_CODEC_ID_PCM_S32LE: case AV_CODEC_ID_PCM_S32BE: case AV_CODEC_ID_PCM_F32LE: case AV_CODEC_ID_PCM_F32BE:
    case AV_CODEC_ID_PCM_F64LE: case AV_CODEC_ID_PCM_U8: case AV_CODEC_ID_PCM_BLURAY:
        return avcodec_find_decoder(id) != NULL;
    default:
        return 0;
    }
}

int64_t cd_at_film_us(int64_t ts, AVRational tb, int64_t base_us)
{
    int64_t r;
    if (ts == AV_NOPTS_VALUE || tb.num <= 0 || tb.den <= 0) return INT64_MIN;
    if (base_us > CD_AT_SANE_US || base_us < -CD_AT_SANE_US) return INT64_MIN;
    r = av_rescale_q(ts, tb, AV_TIME_BASE_Q); /* INT64_MIN when it overflows */
    if (r == INT64_MIN || r > CD_AT_SANE_US || r < -CD_AT_SANE_US) return INT64_MIN;
    r -= base_us; /* both within 10^13: no overflow */
    return r > CD_AT_SANE_US || r < -CD_AT_SANE_US ? INT64_MIN : r;
}

static void out_clear(cd_atrans *t)
{
    opkt *o;
    while ((o = t->oh)) { t->oh = o->next; free(o); }
    t->ot = NULL;
}

static int enc_open(cd_atrans *t)
{
    const AVCodec *c = avcodec_find_encoder_by_name("aac"); /* FFmpeg's own LGPL encoder, nothing else */
    AVChannelLayout st = AV_CHANNEL_LAYOUT_STEREO;
    AVCodecContext *e;
    if (t->enc) avcodec_free_context(&t->enc);
    if (!c || !(e = avcodec_alloc_context3(c))) return AVERROR_ENCODER_NOT_FOUND;
    e->sample_fmt = AV_SAMPLE_FMT_FLTP;
    e->sample_rate = CD_AT_RATE;
    av_channel_layout_copy(&e->ch_layout, &st);
    e->bit_rate = CD_AT_BITRATE;
    e->profile = FF_PROFILE_AAC_LOW;
    e->time_base = (AVRational){ 1, CD_AT_RATE };
    e->thread_count = 1;
    if (avcodec_open2(e, c, NULL) < 0 || e->frame_size != CD_AT_FRAME) { avcodec_free_context(&e); return AVERROR_ENCODER_NOT_FOUND; }
    t->enc = e;
    t->enc_pts = 0;
    t->drained = 0;
    return 0;
}

/* A decoder for t->par into *out: 0 or an AVERROR. */
static int dec_open(cd_atrans *t, AVCodecContext **out)
{
    const AVCodecParameters *par = t->par;
    const AVCodec *dc = avcodec_find_decoder(par->codec_id);
    AVDictionary *o = NULL;
    AVCodecContext *d;
    int r;
    *out = NULL;
    if (!dc) return AVERROR_DECODER_NOT_FOUND;
    if (!(d = avcodec_alloc_context3(dc))) return AVERROR(ENOMEM);
    if ((r = avcodec_parameters_to_context(d, par)) < 0) { avcodec_free_context(&d); return r; }
    d->pkt_timebase = t->tb;
    d->thread_count = 1;
    /* The decoder's own stereo where it has one: AC-3 / E-AC-3 mix with the levels the stream carries
     * (and skip work). Not TrueHD: in FFmpeg 5.1.11 its "downmix" fails on every packet ("assignment of
     * matrix channel 0 to invalid output channel"), so all its channels are decoded and mixed below.
     * DTS: the core (also of DTS-HD MA/HRA), the lossless extension costs a lot and adds nothing to a
     * stereo AAC. Unknown options stay unused. */
    if (par->codec_id == AV_CODEC_ID_AC3 || par->codec_id == AV_CODEC_ID_EAC3)
        av_dict_set(&o, "downmix", "stereo", 0);
    if (par->codec_id == AV_CODEC_ID_DTS) {
        av_dict_set(&o, "core_only", "1", 0);
        av_dict_set(&o, "downmix", "stereo", 0);
    }
    r = avcodec_open2(d, dc, &o);
    av_dict_free(&o);
    if (r < 0) { avcodec_free_context(&d); return r; }
    *out = d;
    return 0;
}

/* The decoder opened again (its state may be broken beyond what a flush clears); the old one stays when
 * that fails. */
static void dec_reopen(cd_atrans *t)
{
    AVCodecContext *d;
    t->dec_err_run = 0;
    if (dec_open(t, &d) < 0) { avcodec_flush_buffers(t->dec); return; }
    avcodec_free_context(&t->dec);
    t->dec = d;
    t->st.reopens++;
}

cd_atrans *cd_at_open(const AVCodecParameters *par, AVRational tb, const char **why)
{
    return cd_at_open2(par, tb, CD_AT_OUT_AAC, why);
}

cd_atrans *cd_at_open2(const AVCodecParameters *par, AVRational tb, int out, const char **why)
{
    cd_atrans *t;
    *why = "no_decoder";
    if (!cd_at_codec_ok(par->codec_id) || !avcodec_find_decoder(par->codec_id)) return NULL;
    *why = "no_memory";
    if (!(t = calloc(1, sizeof *t))) return NULL;
    t->tb = tb;
    t->pcm = out == CD_AT_OUT_PCM;
    t->in_rate = t->in_fmt = -1;
    t->acfg.object_type = 2;   /* AAC-LC */
    t->acfg.sf_index = 3;      /* 48 kHz */
    t->acfg.channel_config = 2;
    t->frame = av_frame_alloc();
    t->eframe = av_frame_alloc();
    t->epkt = av_packet_alloc();
    t->fifo = av_audio_fifo_alloc(AV_SAMPLE_FMT_FLTP, 2, CD_AT_FRAME * 4);
    t->par = avcodec_parameters_alloc();
    if (!t->frame || !t->eframe || !t->epkt || !t->fifo || !t->par) goto fail;
    if (avcodec_parameters_copy(t->par, par) < 0) goto fail;
    *why = "decoder_init";
    if (dec_open(t, &t->dec) < 0) goto fail;
    *why = "encoder_init";
    if (!t->pcm && enc_open(t) < 0) goto fail;
    t->eframe->format = AV_SAMPLE_FMT_FLTP;
    t->eframe->sample_rate = CD_AT_RATE;
    t->eframe->nb_samples = CD_AT_FRAME;
    {
        AVChannelLayout st = AV_CHANNEL_LAYOUT_STEREO;
        av_channel_layout_copy(&t->eframe->ch_layout, &st);
    }
    *why = "no_memory";
    if (av_frame_get_buffer(t->eframe, 0) < 0) goto fail;
    *why = NULL;
    return t;
fail:
    cd_at_free(&t);
    return NULL;
}

void cd_at_free(cd_atrans **tp)
{
    cd_atrans *t = *tp;
    if (!t) return;
    out_clear(t);
    avcodec_free_context(&t->dec);
    avcodec_parameters_free(&t->par);
    avcodec_free_context(&t->enc);
    swr_free(&t->swr);
    av_channel_layout_uninit(&t->in_layout);
    if (t->fifo) av_audio_fifo_free(t->fifo);
    av_frame_free(&t->frame);
    av_frame_free(&t->eframe);
    av_packet_free(&t->epkt);
    av_freep(&t->cbuf[0]);
    free(t);
    *tp = NULL;
}

/* Encoded packets -> the output list (one ADTS frame each, with its film time). */
static int enc_pull(cd_atrans *t)
{
    int r;
    while ((r = avcodec_receive_packet(t->enc, t->epkt)) == 0) {
        AVPacket *k = t->epkt;
        opkt *o;
        if (k->size > 0 && k->size <= CD_ADTS_MAX_PAYLOAD && (o = malloc(sizeof *o + CD_ADTS_HDR + (size_t)k->size))) {
            cd_adts_header(o->data, &t->acfg, (size_t)k->size);
            memcpy(o->data + CD_ADTS_HDR, k->data, (size_t)k->size);
            o->len = CD_ADTS_HDR + (size_t)k->size;
            /* pts in 1/48000 since the origin; the first packet is the priming at -1024 */
            o->us = t->origin_us + av_rescale(k->pts, 1000000, CD_AT_RATE);
            o->dur_us = av_rescale(k->duration > 0 ? k->duration : CD_AT_FRAME, 1000000, CD_AT_RATE);
            o->next = NULL;
            if (t->ot) t->ot->next = o; else t->oh = o;
            t->ot = o;
            t->st.packets++;
        } else if (k->size > 0) {
            av_packet_unref(k);
            return AVERROR(ENOMEM);
        }
        av_packet_unref(k);
    }
    return r == AVERROR(EAGAIN) || r == AVERROR_EOF ? 0 : r;
}

/* Whole encoder frames out of the fifo; `final`: the rest too, then the encoder's end. */
static int enc_push(cd_atrans *t, int final)
{
    int r;
    while (av_audio_fifo_size(t->fifo) >= CD_AT_FRAME || (final && av_audio_fifo_size(t->fifo) > 0)) {
        int n = av_audio_fifo_size(t->fifo), c, i;
        if (n > CD_AT_FRAME) n = CD_AT_FRAME;
        t->eframe->nb_samples = CD_AT_FRAME;
        if ((r = av_frame_make_writable(t->eframe)) < 0) return r; /* the encoder may still hold the last one */
        t->eframe->nb_samples = n;
        if (av_audio_fifo_read(t->fifo, (void **)t->eframe->data, n) != n) return AVERROR(EINVAL);
        for (c = 0; c < 2; c++) { /* rounding overshoot of the resampler only: the matrix never exceeds 1 */
            float *s = (float *)t->eframe->data[c];
            for (i = 0; i < n; i++) s[i] = s[i] > 1.0f ? 1.0f : s[i] < -1.0f ? -1.0f : s[i];
        }
        t->eframe->pts = t->enc_pts;
        t->enc_pts += n;
        if ((r = avcodec_send_frame(t->enc, t->eframe)) < 0) return r;
        if ((r = enc_pull(t)) < 0) return r;
    }
    if (final && !t->drained) {
        t->drained = 1;
        if ((r = avcodec_send_frame(t->enc, NULL)) < 0) return r;
        return enc_pull(t);
    }
    return 0;
}

/* PCM mode (docs/PLAYER.md §4.3b): whole CD_AT_FRAME blocks out of the fifo as interleaved stereo S16 (clamped,
 * lrintf(x * 32767)); `final`: the rest too, and the chain ends. Each block's time is the origin plus its samples:
 * no priming, no offset. */
static int pcm_push(cd_atrans *t, int final)
{
    int r;
    while (av_audio_fifo_size(t->fifo) >= CD_AT_FRAME || (final && av_audio_fifo_size(t->fifo) > 0)) {
        int n = av_audio_fifo_size(t->fifo), i, c;
        int16_t *d;
        opkt *o;
        if (n > CD_AT_FRAME) n = CD_AT_FRAME;
        t->eframe->nb_samples = CD_AT_FRAME;
        if ((r = av_frame_make_writable(t->eframe)) < 0) return r;
        t->eframe->nb_samples = n;
        if (av_audio_fifo_read(t->fifo, (void **)t->eframe->data, n) != n) return AVERROR(EINVAL);
        if (!(o = malloc(sizeof *o + (size_t)n * 2 * sizeof(int16_t)))) return AVERROR(ENOMEM);
        d = (int16_t *)(void *)o->data;
        for (c = 0; c < 2; c++) {
            const float *s = (const float *)t->eframe->data[c];
            for (i = 0; i < n; i++) {
                float x = s[i] > 1.0f ? 1.0f : s[i] < -1.0f ? -1.0f : s[i];
                d[2 * i + c] = (int16_t)lrintf(x * 32767.0f);
            }
        }
        o->us = t->origin_us + av_rescale(t->enc_pts, 1000000, CD_AT_RATE);
        o->dur_us = t->origin_us + av_rescale(t->enc_pts + n, 1000000, CD_AT_RATE) - o->us;
        o->len = (size_t)n * 2 * sizeof(int16_t);
        o->next = NULL;
        if (t->ot) t->ot->next = o; else t->oh = o;
        t->ot = o;
        t->enc_pts += n;
        t->st.packets++;
    }
    if (final) t->drained = 1;
    return 0;
}

static int out_push(cd_atrans *t, int final) { return t->pcm ? pcm_push(t, final) : enc_push(t, final); }

static int fifo_put(cd_atrans *t, uint8_t **data, int n)
{
    if (n <= 0) return 0;
    if (av_audio_fifo_write(t->fifo, (void **)data, n) != n) return AVERROR(ENOMEM);
    t->fed += n;
    return 0;
}

static int cbuf_need(cd_atrans *t, int n)
{
    if (n <= t->cbuf_cap) return 0;
    av_freep(&t->cbuf[0]);
    t->cbuf_cap = 0;
    if (av_samples_alloc(t->cbuf, NULL, 2, n, AV_SAMPLE_FMT_FLTP, 0) < 0) return AVERROR(ENOMEM);
    t->cbuf_cap = n;
    return 0;
}

/* What the resampler still holds goes into the fifo (before a gap, a format change or the end). */
static int swr_drain(cd_atrans *t)
{
    int n, r;
    if (!t->swr) return 0;
    n = swr_get_out_samples(t->swr, 0);
    if (n <= 0) { swr_free(&t->swr); t->in_rate = t->in_fmt = -1; return 0; }
    if ((r = cbuf_need(t, n)) < 0) return r;
    n = swr_convert(t->swr, t->cbuf, n, NULL, 0);
    swr_free(&t->swr); /* a fresh one for whatever comes next */
    t->in_rate = t->in_fmt = -1;
    return n < 0 ? n : fifo_put(t, t->cbuf, n);
}

static int silence(cd_atrans *t, int64_t n)
{
    int r;
    while (n > 0) {
        int k = n > 4096 ? 4096 : (int)n;
        if ((r = cbuf_need(t, 4096)) < 0) return r;
        memset(t->cbuf[0], 0, (size_t)k * sizeof(float));
        memset(t->cbuf[1], 0, (size_t)k * sizeof(float));
        if ((r = fifo_put(t, t->cbuf, k)) < 0) return r;
        n -= k;
    }
    return 0;
}

/* One resampler for input layout `in`; w_only: a custom matrix that takes channel 0 alone into both
 * outputs (the omnidirectional W channel of an ambisonic track: its sound field as mono). */
static int swr_try(cd_atrans *t, const AVFrame *f, AVChannelLayout *in, int w_only)
{
    AVChannelLayout out = AV_CHANNEL_LAYOUT_STEREO;
    int r = swr_alloc_set_opts2(&t->swr, &out, AV_SAMPLE_FMT_FLTP, CD_AT_RATE, in, (enum AVSampleFormat)f->format,
                                f->sample_rate, 0, NULL);
    if (r >= 0) r = av_opt_set_double(t->swr, "rematrix_maxval", 1.0, 0);
    if (r >= 0 && w_only) {
        double m[2 * MAX_CH];
        memset(m, 0, sizeof m);
        m[0] = m[MAX_CH] = 1.0;
        r = swr_set_matrix(t->swr, m, MAX_CH);
    }
    if (r >= 0) r = swr_init(t->swr);
    if (r < 0) swr_free(&t->swr);
    return r;
}

/* Stereo, 48 kHz, float planar from whatever the decoder gives. Centre and surrounds at -3 dB (the
 * defaults), no LFE (ITU-R BS.775 / ATSC A/52 Lo/Ro), the matrix scaled so that no sum exceeds 1.
 * libswresample takes only layouts in native order: an ambisonic track (Opus mapping family 2/3) is
 * played as its W channel; any other layout it refuses is taken as the default layout of as many
 * channels, and if that fails too, as its first channel alone. */
static int swr_setup(cd_atrans *t, const AVFrame *f)
{
    AVChannelLayout in = { 0 };
    int r, nb = f->ch_layout.nb_channels;
    swr_free(&t->swr);
    av_channel_layout_uninit(&t->in_layout);
    t->in_rate = t->in_fmt = -1;
    if (nb < 1 || nb > MAX_CH) return AVERROR(EINVAL);
    if (f->ch_layout.order == AV_CHANNEL_ORDER_AMBISONIC) {
        av_channel_layout_default(&in, nb);
        r = swr_try(t, f, &in, 1);
    } else {
        if (f->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC || av_channel_layout_check(&f->ch_layout) == 0)
            av_channel_layout_default(&in, nb);
        else if ((r = av_channel_layout_copy(&in, &f->ch_layout)) < 0)
            return r;
        r = swr_try(t, f, &in, 0);
        if (r < 0 && f->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC) {
            av_channel_layout_uninit(&in);
            av_channel_layout_default(&in, nb);
            r = swr_try(t, f, &in, 0);
        }
        if (r < 0) r = swr_try(t, f, &in, 1);
    }
    av_channel_layout_uninit(&in);
    if (r < 0) return r;
    if ((r = av_channel_layout_copy(&t->in_layout, &f->ch_layout)) < 0) { swr_free(&t->swr); return r; }
    t->in_rate = f->sample_rate;
    t->in_fmt = f->format;
    return 0;
}

static int same_input(const cd_atrans *t, const AVFrame *f)
{
    return t->swr && t->in_rate == f->sample_rate && t->in_fmt == f->format
        && av_channel_layout_compare(&t->in_layout, &f->ch_layout) == 0;
}

/* A new chain from film time us: the old one (if any) was drained by the caller. */
static int chain_start(cd_atrans *t, int64_t us)
{
    int r;
    if (!t->pcm && (t->drained || t->enc_pts > 0)) {
        if ((r = enc_open(t)) < 0) return r;
    }
    t->drained = 0;
    av_audio_fifo_reset(t->fifo);
    swr_free(&t->swr);
    t->in_rate = t->in_fmt = -1;
    t->origin_us = us;
    t->fed = 0;
    t->enc_pts = 0;
    t->chain = 1;
    return 0;
}

static int put_frame(cd_atrans *t, AVFrame *f, int64_t base_us)
{
    int64_t ts = f->best_effort_timestamp != AV_NOPTS_VALUE ? f->best_effort_timestamp : f->pts;
    int64_t us = cd_at_film_us(ts, t->tb, base_us); /* INT64_MIN: none, or garbage */
    const uint8_t *in[MAX_CH];
    int n = f->nb_samples, skip = 0, r, c, bps, planar, outn;
    if (n <= 0 || f->sample_rate <= 0 || f->ch_layout.nb_channels < 1 || f->ch_layout.nb_channels > MAX_CH) return 0;
    t->st.frames++;
    if (!t->chain || t->drained) {
        if (us == INT64_MIN) return 0; /* nothing to go by (right after a seek): dropped */
        if ((r = chain_start(t, us)) < 0) return r;
    } else {
        if (!same_input(t, f) && (r = swr_drain(t)) < 0) return r;
        if (us != INT64_MIN) {
            int64_t held = t->swr ? swr_get_delay(t->swr, CD_AT_RATE) : 0;
            int64_t expect = t->origin_us + av_rescale(t->fed + held, 1000000, CD_AT_RATE);
            int64_t d = us - expect;
            if (d > CD_AT_FILL_US || d < -CD_AT_FILL_US) {
                /* a jump: what came before plays to its end, a new chain starts at the new time */
                t->st.restarts++;
                if ((r = swr_drain(t)) < 0 || (r = out_push(t, 1)) < 0) return r;
                if ((r = chain_start(t, us)) < 0) return r;
            } else if (d > CD_AT_TOL_US) {
                t->st.gaps++;
                t->st.gap_us += d;
                if ((r = swr_drain(t)) < 0) return r;
                if ((r = silence(t, av_rescale(d, CD_AT_RATE, 1000000))) < 0) return r;
            } else if (d < -CD_AT_TOL_US) {
                t->st.overlaps++;
                skip = (int)av_rescale(-d, f->sample_rate, 1000000);
                if (skip >= n) return 0;
            }
        }
    }
    if (!same_input(t, f) && (r = swr_setup(t, f)) < 0) return r;
    planar = av_sample_fmt_is_planar((enum AVSampleFormat)f->format);
    bps = av_get_bytes_per_sample((enum AVSampleFormat)f->format);
    if (bps <= 0) return 0;
    for (c = 0; c < (planar ? f->ch_layout.nb_channels : 1); c++)
        in[c] = f->extended_data[c] + (size_t)skip * (size_t)bps * (size_t)(planar ? 1 : f->ch_layout.nb_channels);
    outn = swr_get_out_samples(t->swr, n - skip);
    if (outn < 0) return outn;
    if ((r = cbuf_need(t, outn > 0 ? outn : 1)) < 0) return r;
    outn = swr_convert(t->swr, t->cbuf, outn, in, n - skip);
    if (outn < 0) return outn;
    if ((r = fifo_put(t, t->cbuf, outn)) < 0) return r;
    return out_push(t, 0);
}

void cd_at_reset(cd_atrans *t)
{
    dec_reopen(t);
    out_clear(t);
    av_audio_fifo_reset(t->fifo);
    swr_free(&t->swr);
    t->in_rate = t->in_fmt = -1;
    if (t->pcm) {
        t->drained = 0;
        t->enc_pts = 0;
    } else if (t->drained || t->enc_pts > 0) {
        if (enc_open(t) < 0) t->drained = 1; /* tried again at the next chain start */
    }
    t->chain = 0;
    t->fed = 0;
}

int cd_at_send(cd_atrans *t, const AVPacket *pkt, int64_t base_us)
{
    int r = avcodec_send_packet(t->dec, pkt);
    if (r < 0 && r != AVERROR_EOF) {
        if (r == AVERROR(ENOMEM)) return r;
        t->st.errors++; /* corrupt data: the next packet goes on (its time keeps the timeline) */
        t->dec_err_run++;
    }
    for (;;) {
        r = avcodec_receive_frame(t->dec, t->frame);
        if (r == AVERROR(EAGAIN) || r == AVERROR_EOF) break;
        if (r < 0) {
            if (r == AVERROR(ENOMEM)) return r;
            t->st.errors++;
            t->dec_err_run++;
            continue;
        }
        t->dec_err_run = 0;
        r = put_frame(t, t->frame, base_us);
        av_frame_unref(t->frame);
        if (r < 0) return r;
    }
    /* Errors without end: a decoder whose state broke (Vorbis that took a damaged packet for its
     * identification header refuses every packet after it) starts again from the stream's headers. */
    if (t->dec_err_run >= CD_AT_REOPEN_ERRS) dec_reopen(t);
    if (!pkt) {
        avcodec_flush_buffers(t->dec); /* takes packets again after its end */
        if (t->chain && !t->drained) {
            if ((r = swr_drain(t)) < 0 || (r = out_push(t, 1)) < 0) return r;
        }
    }
    return 0;
}

int cd_at_receive(cd_atrans *t, uint8_t *buf, size_t cap, int64_t *us, int64_t *dur_us)
{
    opkt *o = t->oh;
    int n;
    if (!o) return 0;
    if (o->len > cap) return AVERROR(EINVAL);
    t->oh = o->next;
    if (!t->oh) t->ot = NULL;
    memcpy(buf, o->data, o->len);
    *us = o->us;
    *dur_us = o->dur_us;
    n = (int)o->len;
    free(o);
    return n;
}

int cd_at_receive_pcm(cd_atrans *t, int16_t *buf, int cap_frames, int64_t *us)
{
    opkt *o = t->oh;
    int n;
    if (!o) return 0;
    n = (int)(o->len / (2 * sizeof(int16_t)));
    if (n > cap_frames) return AVERROR(EINVAL);
    t->oh = o->next;
    if (!t->oh) t->ot = NULL;
    memcpy(buf, o->data, o->len);
    *us = o->us;
    free(o);
    return n;
}

void cd_at_stats_get(const cd_atrans *t, cd_at_stats *s) { *s = t->st; }

/* Four frames of digital silence through FFmpeg's native AAC encoder (stereo, 48 kHz, 64 kbit/s); the last packet
 * as one ADTS frame. Our own generator: no bytes from elsewhere. */
static int make_silent_adts(uint8_t *out, size_t cap)
{
    const AVCodec *c = avcodec_find_encoder_by_name("aac");
    AVChannelLayout st = AV_CHANNEL_LAYOUT_STEREO;
    AVCodecContext *e = NULL;
    AVFrame *f = av_frame_alloc();
    AVPacket *k = av_packet_alloc();
    cd_aac_cfg acfg;
    int i, len = -1, plen = 0;
    uint8_t last[CD_AT_PKT_MAX];
    if (!c || !f || !k || !(e = avcodec_alloc_context3(c))) goto out;
    e->sample_fmt = AV_SAMPLE_FMT_FLTP;
    e->sample_rate = CD_AT_RATE;
    av_channel_layout_copy(&e->ch_layout, &st);
    e->bit_rate = 64000;
    e->profile = FF_PROFILE_AAC_LOW;
    e->time_base = (AVRational){ 1, CD_AT_RATE };
    e->thread_count = 1;
    if (avcodec_open2(e, c, NULL) < 0 || e->frame_size != CD_AT_FRAME) goto out;
    f->format = AV_SAMPLE_FMT_FLTP;
    f->sample_rate = CD_AT_RATE;
    f->nb_samples = CD_AT_FRAME;
    av_channel_layout_copy(&f->ch_layout, &st);
    if (av_frame_get_buffer(f, 0) < 0) goto out;
    for (i = 0; i < 4; i++) {
        if (av_frame_make_writable(f) < 0) goto out;
        memset(f->data[0], 0, CD_AT_FRAME * sizeof(float));
        memset(f->data[1], 0, CD_AT_FRAME * sizeof(float));
        f->pts = (int64_t)i * CD_AT_FRAME;
        if (avcodec_send_frame(e, f) < 0) goto out;
        while (avcodec_receive_packet(e, k) == 0) {
            if (k->size > 0 && (size_t)k->size <= sizeof last - CD_ADTS_HDR) { memcpy(last, k->data, (size_t)k->size); plen = k->size; }
            av_packet_unref(k);
        }
    }
    acfg.object_type = 2;
    acfg.sf_index = 3;
    acfg.channel_config = 2;
    if (plen <= 0 || (size_t)plen + CD_ADTS_HDR > cap) goto out;
    if (cd_adts_header(out, &acfg, (size_t)plen) < 0) goto out;
    memcpy(out + CD_ADTS_HDR, last, (size_t)plen);
    len = plen + CD_ADTS_HDR;
out:
    av_frame_free(&f);
    av_packet_free(&k);
    avcodec_free_context(&e);
    return len;
}

int cd_at_silent_adts(uint8_t *buf, size_t cap)
{
    static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    static int done, flen = -1;
    static uint8_t frame[CD_AT_SILENT_MAX];
    int n;
    pthread_mutex_lock(&mu);
    if (!done) {
        done = 1;
        flen = make_silent_adts(frame, sizeof frame);
    }
    n = flen;
    pthread_mutex_unlock(&mu);
    if (n <= 0 || (size_t)n > cap) return -1;
    memcpy(buf, frame, (size_t)n);
    return n;
}

const char *cd_at_decoder_name(const cd_atrans *t) { return t->dec && t->dec->codec ? t->dec->codec->name : "?"; }
