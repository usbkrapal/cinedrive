/* SPDX-License-Identifier: MIT */
/* Audio that MediaPlayer cannot take as it is (AC-3, E-AC-3, DTS, MP3, Opus, FLAC, PCM, ...) becomes
 * AAC-LC, stereo, 48 kHz, in ADTS frames (ADR-0004 revision 3, docs/PLAYER.md §4.3a):
 *   FFmpeg decoder (a stereo downmix asked from the decoder where it has one: AC-3/E-AC-3 with the
 *   stream's own mix levels; DTS core only)
 *   -> libswresample (whatever is left: downmix with -3 dB centre and surrounds, no LFE, matrix
 *      normalised so that no sum of full-scale channels exceeds full scale; 48 kHz; float planar)
 *   -> FFmpeg's native AAC encoder, AAC-LC, CD_AT_BITRATE, 1024 samples per frame.
 * The output keeps the source's timeline: every packet carries the film time of its first decoded
 * sample, the encoder's priming (1024 samples) included, so a cut that starts at a packet is heard at
 * the packet's time. Gaps in the source are filled with silence, overlaps cut, larger jumps start a
 * new chain at the new time. One instance belongs to one thread; nothing here takes a lock. */
#ifndef CD_ATRANS_H
#define CD_ATRANS_H

#include <stddef.h>
#include <stdint.h>
#include <libavcodec/avcodec.h>

#define CD_AT_RATE 48000
#define CD_AT_BITRATE 160000      /* kbit/s choice: docs/PLAYER.md §4.3a */
#define CD_AT_FRAME 1024
#define CD_AT_TOL_US 30000        /* timestamp jitter up to this is not a gap */
#define CD_AT_FILL_US 2000000     /* gaps up to this are filled with silence, overlaps up to this cut */
#define CD_AT_PKT_MAX (7 + 6144)  /* one ADTS frame: header + the largest AAC-LC stereo frame */
#define CD_AT_SANE_US 10000000000000LL /* |film time| beyond 10^13 us (116 days) is garbage: no time */
#define CD_AT_REOPEN_ERRS 16      /* decoder errors in a row: the decoder is opened again from the stream's parameters */

/* What the player can turn into AAC: decoders of the release build (release/ffmpeg_configure.sh).
 * AV_CODEC_ID_AAC is listed for AAC configurations that cannot be copied (resolve() decides). */
int cd_at_codec_ok(enum AVCodecID id);

typedef struct cd_atrans cd_atrans;

typedef struct {
    uint64_t frames;          /* decoded frames */
    uint64_t errors;          /* packets the decoder refused (corrupt data): skipped */
    uint64_t gaps;            /* holes filled with silence */
    int64_t gap_us;           /* their total length */
    uint64_t overlaps;        /* overlaps cut */
    uint64_t restarts;        /* jumps larger than CD_AT_FILL_US: a new chain */
    uint64_t packets;         /* AAC packets out */
    uint64_t reopens;         /* decoder opened again (seek, or CD_AT_REOPEN_ERRS errors in a row) */
} cd_at_stats;

/* ts (time base tb) minus base_us in microseconds; INT64_MIN when ts is AV_NOPTS_VALUE or the result is
 * outside +-CD_AT_SANE_US (an overflowing rescale gives INT64_MIN, never a wrapped time). */
int64_t cd_at_film_us(int64_t ts, AVRational tb, int64_t base_us);

/* tb: the stream's time base. NULL with *why: "no_decoder" (codec not in the build), "decoder_init",
 * "encoder_init", "no_memory". cd_at_open = cd_at_open2(..., CD_AT_OUT_AAC, ...). */
cd_atrans *cd_at_open(const AVCodecParameters *par, AVRational tb, const char **why);
/* out: CD_AT_OUT_AAC (ADTS packets, cd_at_receive) or CD_AT_OUT_PCM (0.1.7, docs/PLAYER.md §4.3b: no encoder;
 * blocks of CD_AT_FRAME interleaved stereo S16 frames at 48 kHz, cd_at_receive_pcm, each at the origin plus its
 * samples: no priming). Gap fill, overlap cut, jitter, chains, the reopen and the downmix are the same. */
#define CD_AT_OUT_AAC 0
#define CD_AT_OUT_PCM 1
cd_atrans *cd_at_open2(const AVCodecParameters *par, AVRational tb, int out, const char **why);
void cd_at_free(cd_atrans **t);
/* A new position (seek): decoder opened again from the stream's parameters (a decoder whose state broke,
 * e.g. Vorbis after a damaged packet that looked like a header, starts clean), buffered samples and
 * packets dropped, new encoder. */
void cd_at_reset(cd_atrans *t);
/* One compressed packet (times in the stream's time base; no pts: it follows the one before).
 * NULL: end of the stream, everything buffered comes out (the next packet starts a new chain).
 * base_us: subtracted from every time (the container's start). 0 or an AVERROR (out of memory, encoder). */
int cd_at_send(cd_atrans *t, const AVPacket *pkt, int64_t base_us);
/* The next AAC packet as one ADTS frame into buf (cap >= CD_AT_PKT_MAX): its length, 0 when none is
 * ready. *us: film time of its first sample, *dur_us its length. */
int cd_at_receive(cd_atrans *t, uint8_t *buf, size_t cap, int64_t *us, int64_t *dur_us);
/* PCM mode: the next block into buf (cap_frames stereo frames, >= CD_AT_FRAME): its frames, 0 when none is ready.
 * *us: film time of its first sample. */
int cd_at_receive_pcm(cd_atrans *t, int16_t *buf, int cap_frames, int64_t *us);
void cd_at_stats_get(const cd_atrans *t, cd_at_stats *s);
/* One ADTS frame of digital silence (AAC-LC stereo 48 kHz 64 kbit/s, FFmpeg's native encoder; made once per
 * process) into buf: its length, or -1 (no encoder, or cap too small). At most CD_AT_SILENT_MAX bytes. */
#define CD_AT_SILENT_MAX 64
int cd_at_silent_adts(uint8_t *buf, size_t cap);
/* The decoder's channel count and name for logs. */
const char *cd_at_decoder_name(const cd_atrans *t);

#endif
