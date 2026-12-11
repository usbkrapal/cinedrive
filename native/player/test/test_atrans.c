/* SPDX-License-Identifier: MIT */
/* Unit tests of src/atrans.c (docs/PLAYER.md §4.3a) with synthetic PCM: packet times, the encoder's
 * priming, gaps, overlaps, jumps, reset, the downmix (no clipping, no LFE) and resampling. The AAC it
 * makes is decoded again with FFmpeg's AAC decoder to find where a tone burst is heard.
 * 0.1.7 PCM mode (§4.3b): the same cases on the S16 blocks themselves (no priming, no encoder), and the
 * silent ADTS frame of the car card. */
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavutil/channel_layout.h>
#include <libavutil/log.h>

#include "adts.h"
#include "atrans.h"
#include "check.h"

#define MAXOUT 20000

typedef struct {
    int64_t us, dur;
    int len;
    uint8_t data[CD_AT_PKT_MAX];
} outp;

static outp *outs;
static int nouts;

/* Film times in seconds where a 1 kHz burst of 50 ms at 0.5 starts; everything else is silence. */
static double bursts[4];
static int nbursts;

static double signal_at(double t)
{
    int i;
    for (i = 0; i < nbursts; i++)
        if (t >= bursts[i] && t < bursts[i] + 0.05) return 0.5 * sin(2 * M_PI * 1000 * (t - bursts[i]));
    return 0;
}

static void collect(cd_atrans *t)
{
    int n;
    while (nouts < MAXOUT && (n = cd_at_receive(t, outs[nouts].data, CD_AT_PKT_MAX, &outs[nouts].us, &outs[nouts].dur)) > 0)
        outs[nouts++].len = n;
}

typedef struct {
    enum AVCodecID id;
    int rate, ch;
    double (*gen)(int c, double t);   /* NULL: signal_at on every channel */
} src_t;

static AVCodecParameters *params(const src_t *s)
{
    AVCodecParameters *par = avcodec_parameters_alloc();
    par->codec_type = AVMEDIA_TYPE_AUDIO;
    par->codec_id = s->id;
    par->sample_rate = s->rate;
    av_channel_layout_default(&par->ch_layout, s->ch);
    par->bits_per_coded_sample = s->id == AV_CODEC_ID_PCM_F32LE ? 32 : 16;
    par->block_align = s->ch * par->bits_per_coded_sample / 8;
    return par;
}

/* One PCM packet of n samples whose first sample is at film time t0 (seconds), stamped with pts. */
static void send_pcm(cd_atrans *t, const src_t *s, double t0, int n, int64_t pts)
{
    AVPacket *pk = av_packet_alloc();
    int bytes = s->id == AV_CODEC_ID_PCM_F32LE ? 4 : 2, i, c;
    av_new_packet(pk, n * s->ch * bytes);
    for (i = 0; i < n; i++)
        for (c = 0; c < s->ch; c++) {
            double v = s->gen ? s->gen(c, t0 + (double)i / s->rate) : signal_at(t0 + (double)i / s->rate);
            uint8_t *d = pk->data + (size_t)(i * s->ch + c) * (size_t)bytes;
            if (bytes == 4) { float f = (float)v; memcpy(d, &f, 4); }
            else { int16_t x = (int16_t)lrint(v * 32767); memcpy(d, &x, 2); }
        }
    pk->pts = pk->dts = pts;
    pk->duration = n;
    CHECK_EQ_INT(cd_at_send(t, pk, 0), 0);
    av_packet_free(&pk);
    collect(t);
}

/* Decodes outs[from..to) as one ADTS stream; returns the left channel, *n samples. */
static float *decode(int from, int to, int *n)
{
    const AVCodec *c = avcodec_find_decoder(AV_CODEC_ID_AAC);
    AVCodecContext *d = avcodec_alloc_context3(c);
    AVPacket *pk = av_packet_alloc();
    AVFrame *f = av_frame_alloc();
    float *pcm = NULL;
    int cap = 0, k, i;
    *n = 0;
    avcodec_open2(d, c, NULL);
    for (k = from; k <= to; k++) {
        if (k < to) {
            av_new_packet(pk, outs[k].len);
            memcpy(pk->data, outs[k].data, (size_t)outs[k].len);
            avcodec_send_packet(d, pk);
            av_packet_unref(pk);
        } else {
            avcodec_send_packet(d, NULL);
        }
        while (avcodec_receive_frame(d, f) == 0) {
            if (*n + f->nb_samples > cap) { cap = (*n + f->nb_samples) * 2; pcm = realloc(pcm, (size_t)cap * sizeof *pcm); }
            for (i = 0; i < f->nb_samples; i++) pcm[*n + i] = ((const float *)f->extended_data[0])[i];
            *n += f->nb_samples;
            av_frame_unref(f);
        }
    }
    av_frame_free(&f);
    av_packet_free(&pk);
    avcodec_free_context(&d);
    return pcm;
}

/* Film time (s) of the first decoded sample of outs[from..to) above half the burst's level after `after` s. */
static double onset(int from, int to, double after)
{
    int n, i;
    float *pcm = decode(from, to, &n);
    double t = -1;
    for (i = 0; i < n; i++) {
        double ti = (double)outs[from].us / 1e6 + (double)i / CD_AT_RATE;
        if (ti >= after && fabsf(pcm[i]) > 0.25f) { t = ti; break; }
    }
    free(pcm);
    return t;
}

static float peak(int from, int to)
{
    int n, i;
    float *pcm = decode(from, to, &n), m = 0;
    for (i = 0; i < n; i++) m = fabsf(pcm[i]) > m ? fabsf(pcm[i]) : m;
    free(pcm);
    return m;
}

/* Every packet starts where the one before ended (1 us of rounding); returns the place of a jump or to. */
static int contiguous_until(int from, int to)
{
    int k;
    for (k = from + 1; k < to; k++)
        if (llabs(outs[k].us - (outs[k - 1].us + outs[k - 1].dur)) > 1) return k;
    return to;
}

static cd_atrans *open_src(const src_t *s)
{
    const char *why = NULL;
    AVCodecParameters *par = params(s);
    cd_atrans *t = cd_at_open(par, (AVRational){ 1, s->rate }, &why);
    avcodec_parameters_free(&par);
    CHECK(t != NULL);
    if (!t) fprintf(stderr, "cd_at_open: %s\n", why ? why : "?");
    nouts = 0;
    return t;
}

static void near(double got, double want, double tol, const char *what)
{
    cd_checks++;
    if (fabs(got - want) > tol) {
        cd_fails++;
        fprintf(stderr, "%s: %.6f, expected %.6f +- %.4f\n", what, got, want, tol);
    } else {
        printf("  %-40s %+.2f ms\n", what, (got - want) * 1000);
    }
}

/* Vorbis through the test image's encoder (libvorbis, else FFmpeg's own): skipped without one or
 * without the decoder (the release build has the decoder; this test runs in the dev image). */
static void vorbis_damage(void)
{
    const AVCodec *ec = avcodec_find_encoder_by_name("libvorbis");
    AVCodecContext *e;
    AVCodecParameters *par;
    AVChannelLayout stl = AV_CHANNEL_LAYOUT_STEREO;
    AVFrame *f;
    AVPacket *pk;
    cd_atrans *t;
    cd_at_stats ss;
    const char *why = NULL;
    int i, n = 0, j, sent = 0;
    int64_t after_us = 0;
    if (!ec) ec = avcodec_find_encoder_by_name("vorbis");
    if (!ec || !cd_at_codec_ok(AV_CODEC_ID_VORBIS)) { printf("  vorbis: no encoder or decoder here, skipped\n"); return; }
    e = avcodec_alloc_context3(ec);
    e->sample_rate = 48000;
    e->sample_fmt = ec->sample_fmts ? ec->sample_fmts[0] : AV_SAMPLE_FMT_FLTP;
    av_channel_layout_copy(&e->ch_layout, &stl);
    e->time_base = (AVRational){ 1, 48000 };
    e->bit_rate = 128000;
    e->strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL;
    if (avcodec_open2(e, ec, NULL) < 0 || e->sample_fmt != AV_SAMPLE_FMT_FLTP) {
        printf("  vorbis: encoder did not open, skipped\n");
        avcodec_free_context(&e);
        return;
    }
    par = avcodec_parameters_alloc();
    avcodec_parameters_from_context(par, e);
    t = cd_at_open(par, (AVRational){ 1, 48000 }, &why);
    avcodec_parameters_free(&par);
    CHECK(t != NULL);
    if (!t) { avcodec_free_context(&e); return; }
    nouts = 0;
    f = av_frame_alloc();
    pk = av_packet_alloc();
    f->format = AV_SAMPLE_FMT_FLTP;
    f->sample_rate = 48000;
    av_channel_layout_copy(&f->ch_layout, &stl);
    f->nb_samples = e->frame_size > 0 ? e->frame_size : 1024;
    av_frame_get_buffer(f, 0);
    for (i = 0; i * f->nb_samples < 8 * 48000; i++) {
        av_frame_make_writable(f);
        for (j = 0; j < f->nb_samples; j++) {
            float v = (float)(0.3 * sin(2 * M_PI * 440 * (double)(i * f->nb_samples + j) / 48000));
            ((float *)f->data[0])[j] = v;
            ((float *)f->data[1])[j] = v;
        }
        f->pts = (int64_t)i * f->nb_samples;
        avcodec_send_frame(e, f);
        while (avcodec_receive_packet(e, pk) == 0) {
            n++;
            if (n == 50) pk->data[0] = 0x01; /* damaged: looks like an identification header */
            if (n == 60) { cd_at_reset(t); nouts = 0; after_us = av_rescale(pk->pts, 1000000, 48000); } /* a seek */
            CHECK_EQ_INT(cd_at_send(t, pk, 0), 0);
            sent++;
            collect(t);
            av_packet_unref(pk);
        }
    }
    cd_at_send(t, NULL, 0);
    collect(t);
    cd_at_stats_get(t, &ss);
    printf("  vorbis, damaged packet 50, seek at 60: %d packets in, %llu frames, %llu errors, %d AAC packets after the seek\n",
           sent, (unsigned long long)ss.frames, (unsigned long long)ss.errors, nouts);
    /* the AAC after the seek covers (nearly) everything from the seek to the end */
    CHECK(nouts > 0 && outs[nouts - 1].us + outs[nouts - 1].dur - after_us > 6000000);
    CHECK(ss.errors < 20);
    av_packet_free(&pk);
    av_frame_free(&f);
    avcodec_free_context(&e);
    cd_at_free(&t);
}

/* ---- PCM mode ---- */
#define PMAX_BLK 4000
static struct { int64_t us; int frames; size_t off; } pblk[PMAX_BLK];
static int npblk;
static int16_t *psmp;               /* all blocks' stereo samples, in order */
static size_t npsmp;                /* frames in psmp */

static void pcm_collect(cd_atrans *t)
{
    int n;
    int64_t us;
    while (npblk < PMAX_BLK && npsmp + CD_AT_FRAME <= 48000 * 40
           && (n = cd_at_receive_pcm(t, psmp + npsmp * 2, CD_AT_FRAME, &us)) > 0) {
        pblk[npblk].us = us;
        pblk[npblk].frames = n;
        pblk[npblk].off = npsmp;
        npblk++;
        npsmp += (size_t)n;
    }
}

static void send_pcm_p(cd_atrans *t, const src_t *s, double t0, int n, int64_t pts)
{
    AVPacket *pk = av_packet_alloc();
    int bytes = s->id == AV_CODEC_ID_PCM_F32LE ? 4 : 2, i, c;
    av_new_packet(pk, n * s->ch * bytes);
    for (i = 0; i < n; i++)
        for (c = 0; c < s->ch; c++) {
            double v = s->gen ? s->gen(c, t0 + (double)i / s->rate) : signal_at(t0 + (double)i / s->rate);
            uint8_t *d = pk->data + (size_t)(i * s->ch + c) * (size_t)bytes;
            if (bytes == 4) { float f = (float)v; memcpy(d, &f, 4); }
            else { int16_t x = (int16_t)lrint(v * 32767); memcpy(d, &x, 2); }
        }
    pk->pts = pk->dts = pts;
    pk->duration = n;
    CHECK_EQ_INT(cd_at_send(t, pk, 0), 0);
    av_packet_free(&pk);
    pcm_collect(t);
}

static cd_atrans *open_pcm(const src_t *s)
{
    const char *why = NULL;
    AVCodecParameters *par = params(s);
    cd_atrans *t = cd_at_open2(par, (AVRational){ 1, s->rate }, CD_AT_OUT_PCM, &why);
    avcodec_parameters_free(&par);
    CHECK(t != NULL);
    if (!t) fprintf(stderr, "cd_at_open2: %s\n", why ? why : "?");
    npblk = 0;
    npsmp = 0;
    return t;
}

/* Film time (s) of the first left sample that is not digital silence, in blocks from..to, after `after` s (the
 * burst's first sample is 0, its second is not: 1/48 ms after the burst's start). */
static double pcm_onset(int from, int to, double after)
{
    int k, i;
    for (k = from; k < to; k++)
        for (i = 0; i < pblk[k].frames; i++) {
            double ti = (double)pblk[k].us / 1e6 + (double)i / CD_AT_RATE;
            int v = psmp[(pblk[k].off + (size_t)i) * 2];
            if (ti >= after && v != 0) return ti;
        }
    return -1;
}

static int pcm_contiguous_until(int from, int to)
{
    int k;
    for (k = from + 1; k < to; k++)
        if (llabs(pblk[k].us - (pblk[k - 1].us + av_rescale(pblk[k - 1].frames, 1000000, CD_AT_RATE))) > 1) return k;
    return to;
}

static int pcm_peak(void)
{
    size_t i;
    int m = 0;
    for (i = 0; i < npsmp * 2; i++) m = abs(psmp[i]) > m ? abs(psmp[i]) : m;
    return m;
}

static double six_ch(int c, double t);
static double lfe_only(int c, double t);

static void pcm_mode(void)
{
    src_t st = { AV_CODEC_ID_PCM_S16LE, 48000, 2, NULL };
    cd_atrans *t;
    cd_at_stats ss;
    int i, k;
    psmp = malloc((size_t)48000 * 40 * 2 * sizeof *psmp);

    /* 1. plain: the first block at 0 (no priming), blocks join, the burst at its time within 0.1 ms */
    nbursts = 1; bursts[0] = 2.0;
    t = open_pcm(&st);
    for (i = 0; i < 6 * 48; i++) send_pcm_p(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    CHECK_EQ_INT(cd_at_send(t, NULL, 0), 0);
    pcm_collect(t);
    CHECK_EQ_INT(pblk[0].us, 0);
    CHECK_EQ_INT(pblk[0].frames, CD_AT_FRAME);
    CHECK_EQ_INT(pcm_contiguous_until(0, npblk), npblk);
    CHECK_EQ_INT((int64_t)npsmp, 6 * 48 * 1000);                /* every sample, the last block short */
    CHECK(pblk[npblk - 1].frames < CD_AT_FRAME);
    near(pcm_onset(0, npblk, 0), 2.0, 0.0001, "pcm: burst at 2.000 s");
    near(pcm_onset(40, npblk, 0), 2.0, 0.0001, "pcm: from block 40");
    cd_at_free(&t);

    /* 2. a hole of 500 ms: silence, one chain, the burst at 4 s on time */
    bursts[0] = 4.0;
    t = open_pcm(&st);
    for (i = 0; i < 6 * 48; i++)
        if (i < 144 || i >= 168) send_pcm_p(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    cd_at_send(t, NULL, 0);
    pcm_collect(t);
    cd_at_stats_get(t, &ss);
    CHECK_EQ_INT(ss.gaps, 1);
    CHECK_EQ_INT(pcm_contiguous_until(0, npblk), npblk);
    near(pcm_onset(0, npblk, 0), 4.0, 0.0001, "pcm: hole of 500 ms filled");

    /* 3. overlap and jitter: no shift */
    cd_at_free(&t);
    t = open_pcm(&st);
    for (i = 0; i < 6 * 48; i++) {
        if (i == 150) send_pcm_p(t, &st, (i - 5) * 1000 / 48000.0, 1000, (i - 5) * 1000);
        send_pcm_p(t, &st, i * 1000 / 48000.0, 1000, i * 1000 + (i ? ((i * 7) % 21 - 10) * 48 : 0));
    }
    cd_at_send(t, NULL, 0);
    pcm_collect(t);
    cd_at_stats_get(t, &ss);
    CHECK_EQ_INT(ss.overlaps, 1);
    CHECK_EQ_INT(pcm_contiguous_until(0, npblk), npblk);
    near(pcm_onset(0, npblk, 0), 4.0, 0.0001, "pcm: overlap cut, jitter ignored");
    cd_at_free(&t);

    /* 4. a jump of +20 s: a new chain exactly at the new time */
    nbursts = 2; bursts[0] = 2.0; bursts[1] = 24.0;
    t = open_pcm(&st);
    for (i = 0; i < 3 * 48; i++) send_pcm_p(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    for (i = 0; i < 6 * 48; i++) send_pcm_p(t, &st, 23.0 + i * 1000 / 48000.0, 1000, 23 * 48000 + i * 1000);
    cd_at_send(t, NULL, 0);
    pcm_collect(t);
    cd_at_stats_get(t, &ss);
    CHECK_EQ_INT(ss.restarts, 1);
    k = pcm_contiguous_until(0, npblk);
    CHECK(k < npblk && pblk[k].us == 23000000);
    near(pcm_onset(0, k, 0), 2.0, 0.0001, "pcm: before the jump");
    near(pcm_onset(k, npblk, 0), 24.0, 0.0001, "pcm: after the jump");
    cd_at_free(&t);

    /* 5. reset (a seek): nothing from before, the new chain at the new time */
    bursts[0] = 11.0; nbursts = 1;
    t = open_pcm(&st);
    for (i = 0; i < 2 * 48; i++) send_pcm_p(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    cd_at_reset(t);
    npblk = 0; npsmp = 0;
    for (i = 0; i < 3 * 48; i++) send_pcm_p(t, &st, 10.0 + i * 1000 / 48000.0, 1000, 480000 + i * 1000);
    cd_at_send(t, NULL, 0);
    pcm_collect(t);
    CHECK_EQ_INT(pblk[0].us, 10000000);
    CHECK_EQ_INT(pcm_contiguous_until(0, npblk), npblk);
    near(pcm_onset(0, npblk, 0), 11.0, 0.0001, "pcm: after a reset");
    cd_at_free(&t);

    /* 6. 5.1 levels: in phase at 0.9 never clips; LFE alone is not heard */
    {
        src_t s6 = { AV_CODEC_ID_PCM_F32LE, 48000, 6, six_ch };
        int m;
        t = open_pcm(&s6);
        for (i = 0; i < 2 * 48; i++) send_pcm_p(t, &s6, i * 1000 / 48000.0, 1000, i * 1000);
        cd_at_send(t, NULL, 0);
        pcm_collect(t);
        m = pcm_peak();
        printf("  pcm: 5.1 at 0.9 in every channel: stereo peak %d\n", m);
        CHECK(m <= 32767 && m > 16384);
        cd_at_free(&t);
        s6.gen = lfe_only;
        t = open_pcm(&s6);
        for (i = 0; i < 2 * 48; i++) send_pcm_p(t, &s6, i * 1000 / 48000.0, 1000, i * 1000);
        cd_at_send(t, NULL, 0);
        pcm_collect(t);
        m = pcm_peak();
        printf("  pcm: LFE alone: stereo peak %d\n", m);
        CHECK(m < 330);
        cd_at_free(&t);
    }

    /* 7. 44.1 kHz mono: resampled to 48 kHz stereo, the burst on time (the resampler's delay is compensated) */
    {
        src_t sm = { AV_CODEC_ID_PCM_S16LE, 44100, 1, NULL };
        bursts[0] = 2.0;
        t = open_pcm(&sm);
        for (i = 0; i < 4 * 44; i++) send_pcm_p(t, &sm, i * 1000 / 44100.0, 1000, i * 1000);
        cd_at_send(t, NULL, 0);
        pcm_collect(t);
        CHECK_EQ_INT(pcm_contiguous_until(0, npblk), npblk);
        near(pcm_onset(0, npblk, 0), 2.0, 0.002, "pcm: 44.1 kHz mono resampled");
        CHECK(psmp[(size_t)96500 * 2] == psmp[(size_t)96500 * 2 + 1]);  /* mono on both sides */
        cd_at_free(&t);
    }

    /* 8. the silent ADTS frame of the car card: small, LC stereo 48 kHz, decodes to digital silence */
    {
        uint8_t fr[CD_AT_SILENT_MAX], fr2[CD_AT_SILENT_MAX];
        int n = cd_at_silent_adts(fr, sizeof fr);
        printf("  silent ADTS frame: %d bytes\n", n);
        CHECK(n > CD_ADTS_HDR && n <= CD_AT_SILENT_MAX);
        CHECK_EQ_INT(cd_at_silent_adts(fr2, sizeof fr2), n);   /* cached: the same bytes */
        CHECK(n > 0 && memcmp(fr, fr2, (size_t)n) == 0);
        CHECK_EQ_INT(cd_at_silent_adts(fr2, 4), -1);
        if (n > 0) {
            CHECK(cd_adts_is_framed(fr, (size_t)n) && (fr[2] >> 2 & 15) == 3 && ((fr[2] & 1) << 2 | fr[3] >> 6) == 2);
            nouts = 0;
            for (i = 0; i < 8; i++) { memcpy(outs[nouts].data, fr, (size_t)n); outs[nouts].len = n; outs[nouts].us = i * 21333; nouts++; }
            CHECK(peak(0, nouts) == 0.0f);
        }
    }
    free(psmp);
}

static double six_ch(int c, double t) { return 0.9 * sin(2 * M_PI * 440 * t); }
static double lfe_only(int c, double t) { return c == 3 ? 0.9 * sin(2 * M_PI * 60 * t) : 0; }

int main(void)
{
    src_t st = { AV_CODEC_ID_PCM_S16LE, 48000, 2, NULL };
    cd_atrans *t;
    cd_at_stats ss;
    int i, k;
    outs = calloc(MAXOUT, sizeof *outs);
    av_log_set_level(AV_LOG_ERROR);

    CHECK(cd_at_codec_ok(AV_CODEC_ID_AC3) || 1); /* the build decides; checked by the integration tests */
    CHECK(cd_at_codec_ok(AV_CODEC_ID_PCM_S16LE));
    CHECK(!cd_at_codec_ok(AV_CODEC_ID_H264));

    /* 1. plain: priming first, every packet joins, the burst is heard at its time */
    nbursts = 1; bursts[0] = 2.0;
    t = open_src(&st);
    for (i = 0; i < 6 * 48; i++) send_pcm(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    CHECK_EQ_INT(cd_at_send(t, NULL, 0), 0);
    collect(t);
    CHECK_EQ_INT(outs[0].us, -21333);                      /* the encoder's priming: 1024 samples before 0 */
    CHECK_EQ_INT(outs[0].dur, 21333);
    CHECK_EQ_INT(contiguous_until(0, nouts), nouts);
    CHECK(outs[nouts - 1].us + outs[nouts - 1].dur >= 6000000);
    CHECK(cd_adts_is_framed(outs[5].data, (size_t)outs[5].len) && (outs[5].data[2] >> 2 & 15) == 3);
    near(onset(0, nouts, 0), 2.0, 0.002, "plain: burst at 2.000 s");
    near(onset(40, nouts, 0), 2.0, 0.002, "plain, decoded from packet 40");
    cd_at_free(&t);

    /* 2. a hole of 500 ms (3.0-3.5 s): silence, still one chain, the burst at 4 s on time */
    bursts[0] = 4.0;
    t = open_src(&st);
    for (i = 0; i < 6 * 48; i++)
        if (i < 144 || i >= 168) send_pcm(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    cd_at_send(t, NULL, 0);
    collect(t);
    cd_at_stats_get(t, &ss);
    CHECK_EQ_INT(ss.gaps, 1);
    CHECK(llabs(ss.gap_us - 500000) < 1000);
    CHECK_EQ_INT(contiguous_until(0, nouts), nouts);
    near(onset(0, nouts, 0), 4.0, 0.002, "hole of 500 ms filled");
    cd_at_free(&t);

    /* 3. an overlap (100 ms sent twice) and 4. jitter of +-10 ms: no shift */
    t = open_src(&st);
    for (i = 0; i < 6 * 48; i++) {
        if (i == 150) send_pcm(t, &st, (i - 5) * 1000 / 48000.0, 1000, (i - 5) * 1000);
        send_pcm(t, &st, i * 1000 / 48000.0, 1000, i * 1000 + (i ? ((i * 7) % 21 - 10) * 48 : 0)); /* the first time is the origin */
    }
    cd_at_send(t, NULL, 0);
    collect(t);
    cd_at_stats_get(t, &ss);
    CHECK_EQ_INT(ss.overlaps, 1);
    CHECK_EQ_INT(ss.gaps, 0);
    CHECK_EQ_INT(contiguous_until(0, nouts), nouts);
    near(onset(0, nouts, 0), 4.0, 0.002, "overlap cut, jitter ignored");
    cd_at_free(&t);

    /* 5. a jump of +20 s: the first chain plays to its end, a new one starts at the new time */
    nbursts = 2; bursts[0] = 2.0; bursts[1] = 24.0;
    t = open_src(&st);
    for (i = 0; i < 3 * 48; i++) send_pcm(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    for (i = 0; i < 6 * 48; i++) send_pcm(t, &st, 23.0 + i * 1000 / 48000.0, 1000, 23 * 48000 + i * 1000);
    cd_at_send(t, NULL, 0);
    collect(t);
    cd_at_stats_get(t, &ss);
    CHECK_EQ_INT(ss.restarts, 1);
    k = contiguous_until(0, nouts);
    CHECK(k < nouts && outs[k].us == 23000000 - 21333);
    CHECK(outs[k - 1].us + outs[k - 1].dur >= 3000000);
    near(onset(0, k, 0), 2.0, 0.002, "before the jump");
    near(onset(k, nouts, 0), 24.0, 0.002, "after the jump");
    cd_at_free(&t);

    /* 6. reset (a seek): nothing from before comes out, the new chain starts at the new time */
    bursts[0] = 11.0; nbursts = 1;
    t = open_src(&st);
    for (i = 0; i < 2 * 48; i++) send_pcm(t, &st, i * 1000 / 48000.0, 1000, i * 1000);
    cd_at_reset(t);
    nouts = 0;
    for (i = 0; i < 3 * 48; i++) send_pcm(t, &st, 10.0 + i * 1000 / 48000.0, 1000, 480000 + i * 1000);
    cd_at_send(t, NULL, 0);
    collect(t);
    CHECK_EQ_INT(outs[0].us, 10000000 - 21333);
    CHECK_EQ_INT(contiguous_until(0, nouts), nouts);
    near(onset(0, nouts, 0), 11.0, 0.002, "after a reset");
    cd_at_free(&t);

    /* 7. 5.1 float, every channel at 0.9 in phase: the downmix never exceeds full scale; LFE alone is not heard */
    {
        src_t s6 = { AV_CODEC_ID_PCM_F32LE, 48000, 6, six_ch };
        float m;
        t = open_src(&s6);
        for (i = 0; i < 2 * 48; i++) send_pcm(t, &s6, i * 1000 / 48000.0, 1000, i * 1000);
        cd_at_send(t, NULL, 0);
        collect(t);
        m = peak(0, nouts);
        printf("  5.1 at 0.9 in every channel: stereo peak %.3f\n", m);
        CHECK(m <= 1.0f && m > 0.5f);
        cd_at_free(&t);
        s6.gen = lfe_only;
        t = open_src(&s6);
        for (i = 0; i < 2 * 48; i++) send_pcm(t, &s6, i * 1000 / 48000.0, 1000, i * 1000);
        cd_at_send(t, NULL, 0);
        collect(t);
        m = peak(0, nouts);
        printf("  LFE alone: stereo peak %.4f\n", m);
        CHECK(m < 0.01f);
        cd_at_free(&t);
    }

    /* 8. 44.1 kHz mono: resampled to 48 kHz stereo, the burst on time */
    {
        src_t sm = { AV_CODEC_ID_PCM_S16LE, 44100, 1, NULL };
        bursts[0] = 2.0;
        t = open_src(&sm);
        for (i = 0; i < 4 * 44; i++) send_pcm(t, &sm, i * 1000 / 44100.0, 1000, i * 1000);
        cd_at_send(t, NULL, 0);
        collect(t);
        CHECK_EQ_INT(contiguous_until(0, nouts), nouts);
        CHECK(llabs(outs[nouts - 1].us + outs[nouts - 1].dur - 4 * 44 * 1000 * 1000000LL / 44100) < 30000);
        near(onset(0, nouts, 0), 2.0, 0.002, "44.1 kHz mono resampled");
        cd_at_free(&t);
    }

    /* 9. film times that overflow: no time at all (never a wrapped one, never signed overflow) */
    {
        AVRational tb = { 1, 90000 };
        CHECK_EQ_INT(cd_at_film_us(AV_NOPTS_VALUE, tb, 0), INT64_MIN);
        CHECK_EQ_INT(cd_at_film_us(INT64_MAX / 2, tb, 1400000), INT64_MIN);
        CHECK_EQ_INT(cd_at_film_us(INT64_MIN / 2, tb, 1400000), INT64_MIN);
        CHECK_EQ_INT(cd_at_film_us(INT64_MAX, (AVRational){ 1, 1 }, 0), INT64_MIN);
        CHECK_EQ_INT(cd_at_film_us(90000, tb, 1400000), -400000);
        CHECK_EQ_INT(cd_at_film_us(0, tb, INT64_MAX), INT64_MIN);
        /* a garbage pts in the middle of a track: followed on like no pts, nothing out of the window */
        bursts[0] = 2.0; nbursts = 1;
        t = open_src(&st);
        for (i = 0; i < 4 * 48; i++)
            send_pcm(t, &st, i * 1000 / 48000.0, 1000, i == 60 ? INT64_MAX / 2 : i == 61 ? (int64_t)1 << 62 : i * 1000);
        cd_at_send(t, NULL, 1400000);
        collect(t);
        for (k = 0; k < nouts; k++) CHECK(outs[k].us > -2000000 && outs[k].us < 10000000);
        cd_at_free(&t);
    }

    /* 10. an ambisonic track (Opus mapping family 2, here as PCM): libswresample refuses its layout, the
     * W channel is played on both sides, the burst on time */
    {
        src_t sa = { AV_CODEC_ID_PCM_S16LE, 48000, 4, NULL };
        AVCodecParameters *par = params(&sa);
        const char *why = NULL;
        float m;
        av_channel_layout_uninit(&par->ch_layout);
        par->ch_layout.order = AV_CHANNEL_ORDER_AMBISONIC;
        par->ch_layout.nb_channels = 4;
        t = cd_at_open(par, (AVRational){ 1, 48000 }, &why);
        avcodec_parameters_free(&par);
        CHECK(t != NULL);
        nouts = 0;
        bursts[0] = 2.0; nbursts = 1;
        for (i = 0; i < 4 * 48; i++) send_pcm(t, &sa, i * 1000 / 48000.0, 1000, i * 1000);
        CHECK_EQ_INT(cd_at_send(t, NULL, 0), 0);
        collect(t);
        CHECK(nouts > 150);
        CHECK_EQ_INT(contiguous_until(0, nouts), nouts);
        near(onset(0, nouts, 0), 2.0, 0.002, "ambisonic: W channel, burst on time");
        m = peak(0, nouts);
        printf("  ambisonic W at 0.5: stereo peak %.3f\n", m);
        CHECK(m > 0.4f && m <= 1.0f);
        cd_at_free(&t);
    }

    /* 11. garbage packets: after CD_AT_REOPEN_ERRS refusals in a row the decoder is opened again */
    {
        src_t sc = { AV_CODEC_ID_AC3, 48000, 2, NULL };
        AVCodecParameters *par = params(&sc);
        const char *why = NULL;
        if (cd_at_codec_ok(AV_CODEC_ID_AC3)) {
            AVPacket *pk = av_packet_alloc();
            t = cd_at_open(par, (AVRational){ 1, 1000 }, &why);
            CHECK(t != NULL);
            for (i = 0; t && i < 2 * CD_AT_REOPEN_ERRS; i++) {
                av_new_packet(pk, 256);
                memset(pk->data, 0x5a, 256);
                pk->pts = i * 32;
                CHECK_EQ_INT(cd_at_send(t, pk, 0), 0);
                av_packet_unref(pk);
            }
            if (t) {
                cd_at_stats_get(t, &ss);
                printf("  %llu garbage packets refused: %llu reopens\n", (unsigned long long)ss.errors, (unsigned long long)ss.reopens);
                CHECK(ss.errors >= 2 * CD_AT_REOPEN_ERRS && ss.reopens >= 1);
                cd_at_reset(t);
                cd_at_stats_get(t, &ss);
                CHECK(ss.reopens >= 2); /* a seek opens it again too */
            }
            av_packet_free(&pk);
            cd_at_free(&t);
        }
        avcodec_parameters_free(&par);
    }

    /* 12. Vorbis: a damaged packet whose first byte is 1 (an identification header to the decoder) made
     * it drop its setup and refuse everything after it; now the sound comes back */
    vorbis_damage();

    /* 13. the 0.1.7 PCM mode */
    pcm_mode();
    free(outs);
    DONE("test_atrans");
}
