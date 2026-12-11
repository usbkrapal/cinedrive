/* SPDX-License-Identifier: MIT */
/* Test and measuring tool for src/atrans.c (never shipped): reads a local file with libavformat, turns the
 * n-th audio stream into AAC exactly as the player does and prints one JSON line: what it read, the CPU
 * time of the transcoder alone (CLOCK_THREAD_CPUTIME_ID around cd_at_send/receive, one thread), the
 * process's peak RSS and whether the packet times join. Optionally writes the ADTS stream.
 * -p: the 0.1.7 PCM mode instead (decode + downmix + resample to S16 stereo 48 kHz, no encoder; -o writes raw S16LE).
 *   atrans_tool IN [-s NTH] [-o OUT.aac] [-t SECONDS] [-k START_MS] [-p]
 * Wall time, where shown, is CLOCK_MONOTONIC. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>

#include <libavformat/avformat.h>

#include "atrans.h"

/* Our own file reading: the release FFmpeg has no protocols at all (also no file:). */
static int rd(void *f, uint8_t *b, int n)
{
    size_t k = fread(b, 1, (size_t)n, f);
    return k ? (int)k : AVERROR_EOF;
}

static int64_t sk(void *f, int64_t off, int whence)
{
    if (whence & AVSEEK_SIZE) {
        long cur = ftell(f), end;
        fseek(f, 0, SEEK_END);
        end = ftell(f);
        fseek(f, cur, SEEK_SET);
        return end;
    }
    return fseek(f, (long)off, whence & ~AVSEEK_FORCE) == 0 ? ftell(f) : -1;
}

static int64_t cpu_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts);
    return (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

static int64_t mono_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

int main(int argc, char **argv)
{
    const char *in = NULL, *outp = NULL, *why = NULL;
    int nth = 0, i, idx = -1, n, contiguous = 1, k = 0, pcm = 0;
    static int16_t pbuf[CD_AT_FRAME * 2];
    double max_s = 1e9;
    int64_t start_ms = 0, cpu = 0, c0, w0, first_us = INT64_MIN, end_us = INT64_MIN, base_us, us, dur, bytes = 0;
    AVFormatContext *fmt = NULL;
    AVPacket *pkt;
    cd_atrans *t;
    cd_at_stats st;
    uint8_t buf[CD_AT_PKT_MAX];
    FILE *out = NULL;
    struct rusage ru;
    av_log_set_level(AV_LOG_ERROR);
    for (i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "-s") && i + 1 < argc) nth = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-o") && i + 1 < argc) outp = argv[++i];
        else if (!strcmp(argv[i], "-t") && i + 1 < argc) max_s = atof(argv[++i]);
        else if (!strcmp(argv[i], "-k") && i + 1 < argc) start_ms = atoll(argv[++i]);
        else if (!strcmp(argv[i], "-p")) pcm = 1;
        else in = argv[i];
    }
    if (!in) { fprintf(stderr, "usage: atrans_tool IN [-s NTH] [-o OUT.aac] [-t SECONDS] [-k START_MS]\n"); return 2; }
    {
        FILE *f = fopen(in, "rb");
        uint8_t *ab = av_malloc(65536);
        if (!f || !ab || !(fmt = avformat_alloc_context())) { fprintf(stderr, "cannot open\n"); return 1; }
        fmt->pb = avio_alloc_context(ab, 65536, 0, f, rd, NULL, sk);
        fmt->flags |= AVFMT_FLAG_CUSTOM_IO;
    }
    if (avformat_open_input(&fmt, NULL, NULL, NULL) < 0 || avformat_find_stream_info(fmt, NULL) < 0) { fprintf(stderr, "cannot open\n"); return 1; }
    for (i = 0; i < (int)fmt->nb_streams; i++)
        if (fmt->streams[i]->codecpar->codec_type == AVMEDIA_TYPE_AUDIO && k++ == nth) idx = i;
    if (idx < 0) { fprintf(stderr, "no audio stream %d\n", nth); return 1; }
    for (i = 0; i < (int)fmt->nb_streams; i++)
        if (i != idx) fmt->streams[i]->discard = AVDISCARD_ALL;
    t = cd_at_open2(fmt->streams[idx]->codecpar, fmt->streams[idx]->time_base, pcm ? CD_AT_OUT_PCM : CD_AT_OUT_AAC, &why);
    if (!t) { fprintf(stderr, "cd_at_open: %s\n", why); return 1; }
    base_us = fmt->start_time != AV_NOPTS_VALUE ? fmt->start_time : 0;
    if (start_ms > 0) av_seek_frame(fmt, -1, start_ms * 1000 + base_us, AVSEEK_FLAG_BACKWARD);
    if (outp && !(out = fopen(outp, "wb"))) { fprintf(stderr, "cannot write\n"); return 1; }
    pkt = av_packet_alloc();
    w0 = mono_ns();
    for (;;) {
        int r = av_read_frame(fmt, pkt);
        if (r >= 0 && pkt->stream_index != idx) { av_packet_unref(pkt); continue; }
        if (r >= 0 && pkt->pts != AV_NOPTS_VALUE
            && av_rescale_q(pkt->pts, fmt->streams[idx]->time_base, AV_TIME_BASE_Q) - base_us > (int64_t)(max_s * 1e6)) {
            av_packet_unref(pkt);
            r = AVERROR_EOF;
        }
        c0 = cpu_ns();
        if (cd_at_send(t, r >= 0 ? pkt : NULL, base_us) < 0) { fprintf(stderr, "transcoder error\n"); return 1; }
        while (pcm && (n = cd_at_receive_pcm(t, pbuf, CD_AT_FRAME, &us)) > 0) {
            dur = av_rescale(n, 1000000, CD_AT_RATE);
            if (end_us != INT64_MIN && llabs(us - end_us) > 1) contiguous = 0;
            if (first_us == INT64_MIN) first_us = us;
            end_us = us + dur;
            bytes += n * 4;
            if (out) fwrite(pbuf, 4, (size_t)n, out);
        }
        while (!pcm && (n = cd_at_receive(t, buf, sizeof buf, &us, &dur)) > 0) {
            if (end_us != INT64_MIN && llabs(us - end_us) > 1) contiguous = 0;
            if (first_us == INT64_MIN) first_us = us;
            end_us = us + dur;
            bytes += n;
            if (out) fwrite(buf, 1, (size_t)n, out);
        }
        cpu += cpu_ns() - c0;
        if (r < 0) break;
        av_packet_unref(pkt);
    }
    if (out) fclose(out);
    cd_at_stats_get(t, &st);
    getrusage(RUSAGE_SELF, &ru);
    {
        const AVCodecParameters *a = fmt->streams[idx]->codecpar;
        double film_s = (double)(end_us - first_us) / 1e6;
        printf("{\"mode\":\"%s\",\"codec\":\"%s\",\"decoder\":\"%s\",\"channels\":%d,\"rate\":%d,\"bitRate\":%lld,\"filmMs\":%lld,"
               "\"firstUs\":%lld,\"endUs\":%lld,\"contiguous\":%s,\"packets\":%llu,\"bytes\":%lld,\"cpuMs\":%.1f,"
               "\"cpuSecPerFilmHour\":%.1f,\"wallMs\":%.1f,\"rssKb\":%ld,\"frames\":%llu,\"errors\":%llu,\"gaps\":%llu,"
               "\"overlaps\":%llu,\"restarts\":%llu}\n",
               pcm ? "pcm" : "aac", avcodec_get_name(a->codec_id), cd_at_decoder_name(t), a->ch_layout.nb_channels, a->sample_rate,
               (long long)a->bit_rate, (long long)(film_s * 1000), (long long)first_us, (long long)end_us,
               contiguous ? "true" : "false", (unsigned long long)st.packets, (long long)bytes, cpu / 1e6,
               film_s > 0 ? cpu / 1e9 / film_s * 3600 : 0.0, (mono_ns() - w0) / 1e6, ru.ru_maxrss,
               (unsigned long long)st.frames, (unsigned long long)st.errors, (unsigned long long)st.gaps,
               (unsigned long long)st.overlaps, (unsigned long long)st.restarts);
    }
    cd_at_free(&t);
    av_packet_free(&pkt);
    avformat_close_input(&fmt);
    return 0;
}
