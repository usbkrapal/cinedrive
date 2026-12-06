/* SPDX-License-Identifier: MIT */
/* TEST ONLY, never shipped: a FAKE Intel Media SDK + libva for Docker, where no Intel GPU exists.
 * One shared object stands in for libmfxhw64.so, libva.so.1, libva-drm.so.1 and the HEVC decoder
 * plugin (CreatePlugin). It "decodes" with the image's own libavcodec and hands out NV12 surfaces,
 * so the player's MSDK loop (src/msdk.c) runs end to end: dlopen, init, header, surfaces,
 * DecodeFrameAsync status handling (MORE_SURFACE, DEVICE_BUSY, MORE_DATA), sync, reset, drain,
 * close and the software fallback. It proves the loop logic only, never the real library's ABI
 * or behaviour (UNVERIFIED ON CAR).
 *
 * Knobs (environment of the player process):
 *   FAKE_MSDK_FAIL=init|va        MFXInitEx / vaInitialize fail
 *   FAKE_MSDK_FAIL_AFTER=N        DecodeFrameAsync returns MFX_ERR_DEVICE_FAILED after N frames
 *   FAKE_MSDK_HEVC=1              the HEVC plugin exists and decodes
 *   FAKE_MSDK_DPB=N               hold N decoded frames back (1..32) and release them only when more
 *                                 arrive or at the drain, like a decoder that bumps on a full DPB
 *                                 (no VUI max_dec_frame_buffering): the drain then returns N frames
 *   FAKE_MSDK_STATS=PATH          counters appended at each MFXClose ("sessions frames resets busy moresurf")
 *   FAKE_MSDK_HANG=init|close|decode   once FAKE_MSDK_HANG_ARM (a path) exists, the next MFXInitEx (a
 *                                 wedged driver at decoder open), MFXClose (a stuck teardown) or
 *                                 DecodeFrameAsync (a stuck vout) blocks for FAKE_MSDK_HANG_MS (default
 *                                 30000); once per process. The test creates the file after the start-up
 *                                 probe, or before the start to hang the probe itself.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <libavcodec/avcodec.h>

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-const-variable"
#pragma GCC diagnostic ignored "-Wunused-variable"
#include "mfxvideo.h"
#include "mfxplugin.h"
#pragma GCC diagnostic pop

#define FAKE_CODEC_HEVC MFX_MAKEFOURCC('H', 'E', 'V', 'C')
#define FAKE_HELD_MAX 33

struct _mfxSession {
    int hevc_plugin;
    mfxU32 codec;
    AVCodecContext *dec;
    AVPacket *pkt;
    AVFrame *fr;
    int drain_sent, eof;
    AVFrame *held[FAKE_HELD_MAX];   /* FAKE_MSDK_DPB: frames decoded but not yet output */
    int hhead, nheld;
    long calls, frames, resets, busy, moresurf;
};

static int env_int(const char *k) { const char *v = getenv(k); return v ? atoi(v) : 0; }
static int fail_is(const char *what) { const char *v = getenv("FAKE_MSDK_FAIL"); return v && strcmp(v, what) == 0; }

/* FAKE_MSDK_HANG: blocks once when `what` is the armed call and the arm file exists. */
static int g_hung;
static void maybe_hang(const char *what)
{
    const char *v = getenv("FAKE_MSDK_HANG"), *arm = getenv("FAKE_MSDK_HANG_ARM");
    int ms = env_int("FAKE_MSDK_HANG_MS");
    struct timespec ts;
    FILE *f;
    if (!v || strcmp(v, what) != 0 || !arm || !(f = fopen(arm, "r"))) return;
    fclose(f);
    if (__atomic_exchange_n(&g_hung, 1, __ATOMIC_SEQ_CST)) return;
    if (ms <= 0) ms = 30000;
    fprintf(stderr, "fake_msdk: %s hangs for %d ms\n", what, ms);
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    while (nanosleep(&ts, &ts) != 0) {}
}

/* --- libva ---------------------------------------------------------------------------------- */
static int fake_display;
void *vaGetDisplayDRM(int fd) { return fd >= 0 ? &fake_display : NULL; }
int vaInitialize(void *dpy, int *maj, int *min) { (void)dpy; *maj = 0; *min = 39; return fail_is("va") ? 1 : 0; }
int vaTerminate(void *dpy) { (void)dpy; return 0; }

/* --- session ------------------------------------------------------------------------------- */
mfxStatus MFXInitEx(mfxInitParam par, mfxSession *s)
{
    maybe_hang("init");
    if (fail_is("init") || !(par.Implementation & MFX_IMPL_HARDWARE)) return MFX_ERR_UNSUPPORTED;
    *s = calloc(1, sizeof **s);
    return *s ? MFX_ERR_NONE : MFX_ERR_MEMORY_ALLOC;
}

static void held_drop(mfxSession s)
{
    while (s->nheld) {
        av_frame_free(&s->held[s->hhead]);
        s->hhead = (s->hhead + 1) % FAKE_HELD_MAX;
        s->nheld--;
    }
}

static void dec_free(mfxSession s)
{
    held_drop(s);
    avcodec_free_context(&s->dec);
    av_packet_free(&s->pkt);
    av_frame_free(&s->fr);
}

mfxStatus MFXClose(mfxSession s)
{
    const char *path = getenv("FAKE_MSDK_STATS");
    maybe_hang("close");
    if (path && s->codec) {
        FILE *f = fopen(path, "a");
        if (f) { fprintf(f, "session %s frames=%ld resets=%ld busy=%ld moresurf=%ld\n", s->codec == FAKE_CODEC_HEVC ? "hevc" : "h264", s->frames, s->resets, s->busy, s->moresurf); fclose(f); }
    }
    dec_free(s);
    free(s);
    return MFX_ERR_NONE;
}

mfxStatus MFXQueryVersion(mfxSession s, mfxVersion *v) { (void)s; v->Major = 1; v->Minor = 24; return MFX_ERR_NONE; }
mfxStatus MFXVideoCORE_SetHandle(mfxSession s, mfxHandleType t, mfxHDL h) { (void)s; return (t == MFX_HANDLE_VA_DISPLAY && h) ? MFX_ERR_NONE : MFX_ERR_INVALID_HANDLE; }
mfxStatus MFXVideoCORE_SyncOperation(mfxSession s, mfxSyncPoint sp, mfxU32 wait) { (void)s; (void)wait; return sp ? MFX_ERR_NONE : MFX_ERR_NULL_PTR; }

/* --- plugin -------------------------------------------------------------------------------- */
static const mfxU8 HEVCD_UID[16] = { 0x33, 0xa6, 0x1c, 0x0b, 0x4c, 0x27, 0x45, 0x4c, 0xa8, 0xd8, 0x5d, 0xde, 0x75, 0x7c, 0x6f, 0x8e };
static int fake_plugin;
mfxStatus CreatePlugin(mfxPluginUID uid, mfxPlugin *pl)
{
    if (!env_int("FAKE_MSDK_HEVC") || memcmp(uid.Data, HEVCD_UID, 16) != 0) return MFX_ERR_NOT_FOUND;
    memset(pl, 0, sizeof *pl);
    pl->pthis = &fake_plugin;
    return MFX_ERR_NONE;
}
mfxStatus MFXVideoUSER_Register(mfxSession s, mfxU32 type, const mfxPlugin *pl)
{
    if (type != MFX_PLUGINTYPE_VIDEO_DECODE || !pl || pl->pthis != &fake_plugin) return MFX_ERR_INVALID_HANDLE;
    s->hevc_plugin = 1;
    return MFX_ERR_NONE;
}
mfxStatus MFXVideoUSER_Unregister(mfxSession s, mfxU32 type) { (void)type; s->hevc_plugin = 0; return MFX_ERR_NONE; }

/* --- decode -------------------------------------------------------------------------------- */
static int codec_ok(mfxSession s, mfxU32 codec) { return codec == MFX_CODEC_AVC || (codec == FAKE_CODEC_HEVC && s->hevc_plugin); }

mfxStatus MFXVideoDECODE_Query(mfxSession s, mfxVideoParam *in, mfxVideoParam *out)
{
    if (!in || !out) return MFX_ERR_NULL_PTR;
    *out = *in;
    if (!codec_ok(s, in->mfx.CodecId) || in->IOPattern != MFX_IOPATTERN_OUT_SYSTEM_MEMORY) return MFX_ERR_UNSUPPORTED;
    return MFX_ERR_NONE;
}

/* Finds the picture size by decoding a copy of the buffered data with a throwaway decoder. */
mfxStatus MFXVideoDECODE_DecodeHeader(mfxSession s, mfxBitstream *bs, mfxVideoParam *par)
{
    const AVCodec *c;
    AVCodecContext *ctx;
    AVPacket *pkt;
    mfxStatus st = MFX_ERR_MORE_DATA;
    if (!codec_ok(s, par->mfx.CodecId)) return MFX_ERR_UNSUPPORTED;
    c = avcodec_find_decoder(par->mfx.CodecId == FAKE_CODEC_HEVC ? AV_CODEC_ID_HEVC : AV_CODEC_ID_H264);
    if (!c || !(ctx = avcodec_alloc_context3(c))) return MFX_ERR_UNKNOWN;
    ctx->thread_count = 1;
    if (avcodec_open2(ctx, c, NULL) < 0) { avcodec_free_context(&ctx); return MFX_ERR_UNKNOWN; }
    pkt = av_packet_alloc();
    if (pkt && av_new_packet(pkt, (int)bs->DataLength) == 0) {
        memcpy(pkt->data, bs->Data + bs->DataOffset, bs->DataLength);
        avcodec_send_packet(ctx, pkt); /* parses SPS/PPS even if no frame comes out yet */
        if (ctx->width > 0 && ctx->height > 0) {
            mfxFrameInfo *fi = &par->mfx.FrameInfo;
            fi->FourCC = MFX_FOURCC_NV12;
            fi->ChromaFormat = MFX_CHROMAFORMAT_YUV420;
            fi->PicStruct = MFX_PICSTRUCT_PROGRESSIVE;
            fi->Width = (mfxU16)((ctx->width + 15) & ~15);
            fi->Height = (mfxU16)((ctx->height + 15) & ~15);
            fi->CropX = fi->CropY = 0;
            fi->CropW = (mfxU16)ctx->width;
            fi->CropH = (mfxU16)ctx->height;
            st = MFX_ERR_NONE;
        }
    }
    av_packet_free(&pkt);
    avcodec_free_context(&ctx);
    return st;
}

mfxStatus MFXVideoDECODE_QueryIOSurf(mfxSession s, mfxVideoParam *par, mfxFrameAllocRequest *req)
{
    (void)s;
    memset(req, 0, sizeof *req);
    req->Info = par->mfx.FrameInfo;
    req->NumFrameMin = 2;
    req->NumFrameSuggested = 4;
    return MFX_ERR_NONE;
}

mfxStatus MFXVideoDECODE_Init(mfxSession s, mfxVideoParam *par)
{
    const AVCodec *c;
    if (par->IOPattern != MFX_IOPATTERN_OUT_SYSTEM_MEMORY || !codec_ok(s, par->mfx.CodecId)) return MFX_ERR_INVALID_VIDEO_PARAM;
    c = avcodec_find_decoder(par->mfx.CodecId == FAKE_CODEC_HEVC ? AV_CODEC_ID_HEVC : AV_CODEC_ID_H264);
    s->codec = par->mfx.CodecId;
    s->dec = c ? avcodec_alloc_context3(c) : NULL;
    s->pkt = av_packet_alloc();
    s->fr = av_frame_alloc();
    if (!s->dec || !s->pkt || !s->fr) return MFX_ERR_MEMORY_ALLOC;
    s->dec->thread_count = 1;
    if (avcodec_open2(s->dec, c, NULL) < 0) return MFX_ERR_UNKNOWN;
    return MFX_ERR_NONE;
}

mfxStatus MFXVideoDECODE_Reset(mfxSession s, mfxVideoParam *par)
{
    (void)par;
    if (!s->dec) return MFX_ERR_NOT_INITIALIZED;
    avcodec_flush_buffers(s->dec);
    held_drop(s);
    s->drain_sent = s->eof = 0;
    s->resets++;
    return MFX_ERR_NONE;
}

mfxStatus MFXVideoDECODE_Close(mfxSession s) { dec_free(s); return MFX_ERR_NONE; }

static void to_nv12(const AVFrame *f, mfxFrameSurface1 *w)
{
    int y, x;
    for (y = 0; y < f->height; y++)
        memcpy(w->Data.Y + (size_t)y * w->Data.Pitch, f->data[0] + (size_t)y * f->linesize[0], (size_t)f->width);
    for (y = 0; y < f->height / 2; y++) {
        mfxU8 *uv = w->Data.UV + (size_t)y * w->Data.Pitch;
        const uint8_t *u = f->data[1] + (size_t)y * f->linesize[1], *v = f->data[2] + (size_t)y * f->linesize[2];
        for (x = 0; x < f->width / 2; x++) { uv[2 * x] = u[x]; uv[2 * x + 1] = v[x]; }
    }
}

mfxStatus MFXVideoDECODE_DecodeFrameAsync(mfxSession s, mfxBitstream *bs, mfxFrameSurface1 *work,
                                          mfxFrameSurface1 **out, mfxSyncPoint *sp)
{
    int r, fail_after = env_int("FAKE_MSDK_FAIL_AFTER"), dpb = env_int("FAKE_MSDK_DPB");
    if (dpb > FAKE_HELD_MAX - 1) dpb = FAKE_HELD_MAX - 1;
    *out = NULL;
    *sp = NULL;
    if (!s->dec) return MFX_ERR_NOT_INITIALIZED;
    maybe_hang("decode");
    if (!work || work->Data.Locked) return MFX_ERR_UNDEFINED_BEHAVIOR;
    s->calls++;
    if (s->calls == 2) { s->moresurf++; return MFX_ERR_MORE_SURFACE; }   /* exercise the caller's retry paths */
    if (s->calls % 97 == 0) { s->busy++; return MFX_WRN_DEVICE_BUSY; }
    if (fail_after > 0 && s->frames >= fail_after) return MFX_ERR_DEVICE_FAILED;
    if (bs && bs->DataLength) {
        if (av_new_packet(s->pkt, (int)bs->DataLength) < 0) return MFX_ERR_MEMORY_ALLOC;
        memcpy(s->pkt->data, bs->Data + bs->DataOffset, bs->DataLength);
        s->pkt->pts = bs->TimeStamp == (mfxU64)-1 ? AV_NOPTS_VALUE : (int64_t)bs->TimeStamp;
        bs->DataOffset += bs->DataLength;
        bs->DataLength = 0;
        avcodec_send_packet(s->dec, s->pkt);
        av_packet_unref(s->pkt);
    } else if (!bs && !s->drain_sent) {
        s->drain_sent = 1;
        avcodec_send_packet(s->dec, NULL);
    }
    if (dpb > 0) {
        /* move every frame libavcodec has into the hold queue, output the oldest only when the hold
         * is over N frames, or at the drain */
        AVFrame *f;
        while (s->nheld < FAKE_HELD_MAX && (f = av_frame_alloc()) != NULL) {
            if (avcodec_receive_frame(s->dec, f) < 0) { av_frame_free(&f); break; }
            s->held[(s->hhead + s->nheld) % FAKE_HELD_MAX] = f;
            s->nheld++;
        }
        if (s->nheld == 0 || (bs && s->nheld <= dpb)) return MFX_ERR_MORE_DATA;
        av_frame_move_ref(s->fr, s->held[s->hhead]);
        av_frame_free(&s->held[s->hhead]);
        s->hhead = (s->hhead + 1) % FAKE_HELD_MAX;
        s->nheld--;
    } else {
        r = avcodec_receive_frame(s->dec, s->fr);
        if (r < 0) return MFX_ERR_MORE_DATA;
    }
    if (s->fr->format != AV_PIX_FMT_YUV420P && s->fr->format != AV_PIX_FMT_YUVJ420P) { av_frame_unref(s->fr); return MFX_ERR_UNSUPPORTED; }
    work->Info.CropW = (mfxU16)s->fr->width;
    work->Info.CropH = (mfxU16)s->fr->height;
    to_nv12(s->fr, work);
    work->Data.TimeStamp = s->fr->best_effort_timestamp == AV_NOPTS_VALUE ? (mfxU64)-1 : (mfxU64)s->fr->best_effort_timestamp;
    av_frame_unref(s->fr);
    s->frames++;
    *out = work;
    *sp = (mfxSyncPoint)work;
    return MFX_ERR_NONE;
}
