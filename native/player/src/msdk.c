/* SPDX-License-Identifier: MIT */
/* MSDK hardware decode loop (ADR-0003). Our own code, written from Intel's public Media SDK 1.x API
 * (MIT headers in third_party/mfx, class A). Nothing from RideTube's GPL decoder was used.
 *
 * Platform facts it relies on (MGU_COMPATIBILITY §1, PLAYER_RESEARCH §1, VERIFIED as reported by
 * RideTube): /usr/lib/libmfxhw64.so (Media SDK 2017, API 1.24, no dispatcher), libva.so.1,
 * libva-drm.so.1, render node /dev/dri/renderD128 (root:video 0660); HW decode works over VA-API
 * with GPU copy to system memory. Whether the unit has an HEVC decoder plugin is UNKNOWN (U-V1):
 * it is looked up in /etc/mediasdk/plugins.cfg and loaded like the dispatcher would.
 * UNVERIFIED ON CAR. In Docker the loop runs against test/fake_msdk.c only.
 *
 * Flow: dlopen → open render node → vaGetDisplayDRM → vaInitialize → MFXInitEx(HW | VAAPI, GPU copy)
 * → SetHandle(VA display) → [HEVC: plugin CreatePlugin + USER_Register] → DecodeHeader on Annex-B
 * data → QueryIOSurf → NV12 system-memory surfaces (suggested + 4) → Init → DecodeFrameAsync /
 * SyncOperation → NV12 copied to an I420 AVFrame right away (surfaces never stay locked by us). */
#include "msdk.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <libavcodec/bsf.h>
#include <libavutil/imgutils.h>

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-const-variable"
#pragma GCC diagnostic ignored "-Wunused-variable"
#include "mfxvideo.h"
#include "mfxplugin.h"
#pragma GCC diagnostic pop

#include "log.h"

/* Intel Media SDK API values not in the copied subset (public API constants). */
#define CD_MFX_CODEC_HEVC MFX_MAKEFOURCC('H', 'E', 'V', 'C')
#define CD_MFX_TS_UNKNOWN ((mfxU64)-1)
/* MFX_PLUGINID_HEVCD_HW from Intel's mfxplugin.h: 33a61c0b-4c27-454c-a8d8-5dde757c6f8e */
static const mfxPluginUID HEVCD_HW = { { 0x33, 0xa6, 0x1c, 0x0b, 0x4c, 0x27, 0x45, 0x4c,
                                         0xa8, 0xd8, 0x5d, 0xde, 0x75, 0x7c, 0x6f, 0x8e } };
static const char HEVCD_HW_HEX[] = "33a61c0b4c27454ca8d85dde757c6f8e";

#define MAX_OUT 8
#define SURF_EXTRA 4
#define SURF_MEM_MAX (96 * 1024 * 1024)
#define BS_MAX (8 * 1024 * 1024)

typedef void *cd_va_display;
typedef int cd_va_status; /* VA_STATUS_SUCCESS = 0 */

static struct {
    pthread_mutex_t mu;
    int tried, ok;
    char reason[64];
    void *hmfx, *hva, *hvadrm, *hplugin;
    cd_va_display (*vaGetDisplayDRM)(int fd);
    cd_va_status (*vaInitialize)(cd_va_display dpy, int *major, int *minor);
    cd_va_status (*vaTerminate)(cd_va_display dpy);
    mfxStatus (*InitEx)(mfxInitParam par, mfxSession *s);
    mfxStatus (*Close)(mfxSession s);
    mfxStatus (*QueryVersion)(mfxSession s, mfxVersion *v);
    mfxStatus (*SetHandle)(mfxSession s, mfxHandleType t, mfxHDL h);
    mfxStatus (*Sync)(mfxSession s, mfxSyncPoint sp, mfxU32 wait);
    mfxStatus (*DecHeader)(mfxSession s, mfxBitstream *bs, mfxVideoParam *par);
    mfxStatus (*DecQuery)(mfxSession s, mfxVideoParam *in, mfxVideoParam *out);
    mfxStatus (*DecQueryIOSurf)(mfxSession s, mfxVideoParam *par, mfxFrameAllocRequest *req);
    mfxStatus (*DecInit)(mfxSession s, mfxVideoParam *par);
    mfxStatus (*DecReset)(mfxSession s, mfxVideoParam *par);
    mfxStatus (*DecClose)(mfxSession s);
    mfxStatus (*DecFrameAsync)(mfxSession s, mfxBitstream *bs, mfxFrameSurface1 *work, mfxFrameSurface1 **out, mfxSyncPoint *sp);
    mfxStatus (*UserRegister)(mfxSession s, mfxU32 type, const mfxPlugin *par);
    mfxStatus (*UserUnregister)(mfxSession s, mfxU32 type);
    mfxCreatePluginFn CreatePlugin;
} L = { PTHREAD_MUTEX_INITIALIZER, 0, 0, "", NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
        NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL };

static void *open_lib(const char *name, const char *alt)
{
    void *h = dlopen(name, RTLD_NOW | RTLD_LOCAL);
    if (!h && alt) h = dlopen(alt, RTLD_NOW | RTLD_LOCAL);
    return h;
}

#define SYM(h, field, name) (*(void **)(&L.field) = dlsym((h), (name)))

/* Reads the HEVC hardware plugin path from plugins.cfg: the section whose header or GUID line holds
 * the plugin UID, key "Path" (a .so) or "Path" + "FileName64". INFERRED file format; falls back to
 * the conventional /usr/lib/mediasdk/libmfx_hevcd_hw64.so when it exists. */
static int hevc_plugin_path(const char *cfg_path, char *out, size_t cap)
{
    FILE *f = fopen(cfg_path, "re");
    char line[512], dir[256] = "", file[128] = "";
    int in = 0, found = 0;
    struct stat st;
    out[0] = '\0';
    if (f) {
        while (fgets(line, sizeof line, f)) {
            char *k = line, *v, *e;
            line[strcspn(line, "\r\n")] = '\0';
            while (*k == ' ' || *k == '\t') k++;
            if (*k == '[') {
                if (found) break;
                in = strcasestr(k, HEVCD_HW_HEX) != NULL;
                continue;
            }
            if (!(v = strchr(k, '='))) continue;
            *v++ = '\0';
            for (e = v + strlen(v); e > k && (e[-1] == ' ' || e[-1] == '\t'); e--) {}
            while (*v == ' ' || *v == '\t' || *v == '"') v++;
            e = v + strlen(v);
            while (e > v && (e[-1] == ' ' || e[-1] == '\t' || e[-1] == '"')) *--e = '\0';
            for (e = k + strlen(k); e > k && (e[-1] == ' ' || e[-1] == '\t'); ) *--e = '\0';
            if (strcasecmp(k, "GUID") == 0 && strcasestr(v, HEVCD_HW_HEX)) in = 1;
            if (!in) continue;
            if (strcasecmp(k, "Path") == 0 && strlen(v) < sizeof dir) { snprintf(dir, sizeof dir, "%s", v); found = 1; }
            if (strcasecmp(k, "FileName64") == 0 && strlen(v) < sizeof file) { snprintf(file, sizeof file, "%s", v); found = 1; }
        }
        fclose(f);
    }
    if (dir[0] && file[0]) snprintf(out, cap, "%s/%s", dir, file);
    else if (dir[0]) snprintf(out, cap, "%s", dir);
    if (out[0] && out[0] == '/' && stat(out, &st) == 0 && S_ISREG(st.st_mode)) return 0;
    snprintf(out, cap, "%s", "/usr/lib/mediasdk/libmfx_hevcd_hw64.so");
    return (stat(out, &st) == 0 && S_ISREG(st.st_mode)) ? 0 : -1;
}

/* Loads everything once. 0 or -1 with L.reason. */
static int load_libs(const cd_vdec_cfg *cfg)
{
    int r;
    pthread_mutex_lock(&L.mu);
    if (!L.tried) {
        L.tried = 1;
        snprintf(L.reason, sizeof L.reason, "ok");
        L.hva = open_lib(cfg->va_lib, NULL);
        L.hvadrm = L.hva ? open_lib(cfg->va_drm_lib, NULL) : NULL;
        L.hmfx = L.hvadrm ? open_lib(cfg->mfx_lib, NULL) : NULL;
        if (!L.hva || !L.hvadrm || !L.hmfx) {
            snprintf(L.reason, sizeof L.reason, "no_library");
        } else {
            SYM(L.hvadrm, vaGetDisplayDRM, "vaGetDisplayDRM");
            SYM(L.hva, vaInitialize, "vaInitialize");
            SYM(L.hva, vaTerminate, "vaTerminate");
            SYM(L.hmfx, InitEx, "MFXInitEx");
            SYM(L.hmfx, Close, "MFXClose");
            SYM(L.hmfx, QueryVersion, "MFXQueryVersion");
            SYM(L.hmfx, SetHandle, "MFXVideoCORE_SetHandle");
            SYM(L.hmfx, Sync, "MFXVideoCORE_SyncOperation");
            SYM(L.hmfx, DecHeader, "MFXVideoDECODE_DecodeHeader");
            SYM(L.hmfx, DecQuery, "MFXVideoDECODE_Query");
            SYM(L.hmfx, DecQueryIOSurf, "MFXVideoDECODE_QueryIOSurf");
            SYM(L.hmfx, DecInit, "MFXVideoDECODE_Init");
            SYM(L.hmfx, DecReset, "MFXVideoDECODE_Reset");
            SYM(L.hmfx, DecClose, "MFXVideoDECODE_Close");
            SYM(L.hmfx, DecFrameAsync, "MFXVideoDECODE_DecodeFrameAsync");
            SYM(L.hmfx, UserRegister, "MFXVideoUSER_Register");
            SYM(L.hmfx, UserUnregister, "MFXVideoUSER_Unregister");
            if (!L.vaGetDisplayDRM || !L.vaInitialize || !L.vaTerminate || !L.InitEx || !L.Close || !L.QueryVersion
                || !L.SetHandle || !L.Sync || !L.DecHeader || !L.DecQuery || !L.DecQueryIOSurf || !L.DecInit
                || !L.DecReset || !L.DecClose || !L.DecFrameAsync) {
                snprintf(L.reason, sizeof L.reason, "missing_symbol");
            } else {
                char pp[512];
                L.ok = 1;
                if (L.UserRegister && L.UserUnregister && hevc_plugin_path(cfg->plugins_cfg, pp, sizeof pp) == 0) {
                    L.hplugin = dlopen(pp, RTLD_NOW | RTLD_LOCAL);
                    if (L.hplugin) *(void **)(&L.CreatePlugin) = dlsym(L.hplugin, "CreatePlugin");
                }
            }
        }
        if (!L.ok) cd_log("msdk: not available (%s)", L.reason);
    }
    r = L.ok ? 0 : -1;
    pthread_mutex_unlock(&L.mu);
    return r;
}

typedef struct {
    int fd;
    cd_va_display dpy;
    mfxSession s;
    int plugin;      /* HEVC plugin registered */
    mfxVersion ver;
} hwctx;

static void hw_close(hwctx *h)
{
    if (h->s) {
        if (h->plugin) L.UserUnregister(h->s, MFX_PLUGINTYPE_VIDEO_DECODE);
        L.Close(h->s);
    }
    if (h->dpy) L.vaTerminate(h->dpy);
    if (h->fd >= 0) close(h->fd);
    memset(h, 0, sizeof *h);
    h->fd = -1;
}

static int hw_open(const cd_vdec_cfg *cfg, hwctx *h, int want_hevc, const char **why)
{
    mfxInitParam ip;
    int maj = 0, min = 0;
    memset(h, 0, sizeof *h);
    h->fd = -1;
    if (load_libs(cfg) < 0) { *why = L.reason; return -1; }
    h->fd = open(cfg->dri_node, O_RDWR | O_CLOEXEC);
    if (h->fd < 0) { *why = "no_device"; return -1; }
    h->dpy = L.vaGetDisplayDRM(h->fd);
    if (!h->dpy) { *why = "va_display"; hw_close(h); return -1; }
    if (L.vaInitialize(h->dpy, &maj, &min) != 0) { h->dpy = NULL; *why = "va_init"; hw_close(h); return -1; }
    memset(&ip, 0, sizeof ip);
    ip.Implementation = MFX_IMPL_HARDWARE | MFX_IMPL_VIA_VAAPI;
    ip.Version.Major = 1;
    ip.Version.Minor = 19;            /* we need ≤ 1.19 features; the unit reports 1.24 */
    ip.GPUCopy = MFX_GPUCOPY_ON;      /* RideTube measured 65 % vs ~17 % of a core without/with it */
    if (L.InitEx(ip, &h->s) < 0 || !h->s) { h->s = NULL; *why = "mfx_init"; hw_close(h); return -1; }
    if (L.SetHandle(h->s, MFX_HANDLE_VA_DISPLAY, (mfxHDL)h->dpy) < 0) { *why = "set_handle"; hw_close(h); return -1; }
    if (L.QueryVersion(h->s, &h->ver) < 0) memset(&h->ver, 0, sizeof h->ver);
    if (want_hevc) {
        mfxPlugin pl;
        memset(&pl, 0, sizeof pl);
        if (!L.CreatePlugin || L.CreatePlugin(HEVCD_HW, &pl) < 0
            || L.UserRegister(h->s, MFX_PLUGINTYPE_VIDEO_DECODE, &pl) < 0) {
            *why = "hevc_plugin";
            hw_close(h);
            return -1;
        }
        h->plugin = 1;
    }
    return 0;
}

/* Asks the library whether it decodes `codec` in hardware (MFX_WRN_PARTIAL_ACCELERATION = no). */
static int hw_query(hwctx *h, mfxU32 codec)
{
    mfxVideoParam in, out;
    mfxStatus st;
    memset(&in, 0, sizeof in);
    in.IOPattern = MFX_IOPATTERN_OUT_SYSTEM_MEMORY;
    in.mfx.CodecId = codec;
    in.mfx.FrameInfo.FourCC = MFX_FOURCC_NV12;
    in.mfx.FrameInfo.ChromaFormat = MFX_CHROMAFORMAT_YUV420;
    in.mfx.FrameInfo.PicStruct = MFX_PICSTRUCT_PROGRESSIVE;
    in.mfx.FrameInfo.Width = 1920;
    in.mfx.FrameInfo.Height = 1088;
    in.mfx.FrameInfo.CropW = 1920;
    in.mfx.FrameInfo.CropH = 1080;
    out = in;
    st = L.DecQuery(h->s, &in, &out);
    return st >= 0 && st != MFX_WRN_PARTIAL_ACCELERATION;
}

void cd_msdk_probe(const cd_vdec_cfg *cfg, cd_caps *caps)
{
    hwctx h;
    const char *why = "ok";
    caps->hw_ok = 0;
    if (hw_open(cfg, &h, 0, &why) < 0) {
        snprintf(caps->hw_reason, sizeof caps->hw_reason, "%s", why);
        return;
    }
    caps->hw_ok = 1;
    caps->api_major = h.ver.Major;
    caps->api_minor = h.ver.Minor;
    snprintf(caps->hw_reason, sizeof caps->hw_reason, "ok");
    if (hw_query(&h, MFX_CODEC_AVC)) caps->h264 = CD_DEC_HW;
    hw_close(&h);
    if (hw_open(cfg, &h, 1, &why) == 0) {
        if (hw_query(&h, CD_MFX_CODEC_HEVC)) caps->hevc = CD_DEC_HW;
        hw_close(&h);
    }
    cd_log("msdk: api %d.%d, h264 %s, hevc %s", caps->api_major, caps->api_minor,
           caps->h264 == CD_DEC_HW ? "hw" : "no", caps->hevc == CD_DEC_HW ? "hw" : "no");
}

/* ------------------------------------------------------------------------------------------ */

struct cd_msdk {
    hwctx hw;
    mfxVideoParam par;
    int inited, hevc, eof, draining;
    AVBSFContext *bsf;
    AVPacket *tmp;
    mfxBitstream bs;
    mfxFrameSurface1 *surf;
    int nsurf;
    uint8_t *surfmem;
    AVFrame *out[MAX_OUT];
    int nout, outhead;
    enum AVColorSpace cs;
    enum AVColorRange cr;
    enum AVColorPrimaries cp;
    enum AVColorTransferCharacteristic trc;
};

cd_msdk *cd_msdk_open(const cd_vdec_cfg *cfg, const AVCodecParameters *par, AVRational tb, const char **why)
{
    cd_msdk *m;
    int need_bsf = par->extradata_size > 0 && par->extradata && par->extradata[0] == 1; /* avcC / hvcC */
    if (par->codec_id != AV_CODEC_ID_H264 && par->codec_id != AV_CODEC_ID_HEVC) { *why = "codec"; return NULL; }
    m = calloc(1, sizeof *m);
    if (!m) { *why = "oom"; return NULL; }
    m->hw.fd = -1;
    m->hevc = par->codec_id == AV_CODEC_ID_HEVC;
    m->cs = par->color_space;
    m->cr = par->color_range;
    m->cp = par->color_primaries;
    m->trc = par->color_trc;
    if (hw_open(cfg, &m->hw, m->hevc, why) < 0) { free(m); return NULL; }
    if (need_bsf) {
        const AVBitStreamFilter *f = av_bsf_get_by_name(m->hevc ? "hevc_mp4toannexb" : "h264_mp4toannexb");
        if (!f || av_bsf_alloc(f, &m->bsf) < 0 || avcodec_parameters_copy(m->bsf->par_in, par) < 0) {
            *why = "bsf";
            cd_msdk_free(m);
            return NULL;
        }
        m->bsf->time_base_in = tb;
        if (av_bsf_init(m->bsf) < 0) { *why = "bsf"; cd_msdk_free(m); return NULL; }
    }
    m->tmp = av_packet_alloc();
    m->bs.MaxLength = 1024 * 1024;
    m->bs.Data = malloc(m->bs.MaxLength);
    if (!m->tmp || !m->bs.Data) { *why = "oom"; cd_msdk_free(m); return NULL; }
    m->par.IOPattern = MFX_IOPATTERN_OUT_SYSTEM_MEMORY;
    m->par.AsyncDepth = 1;
    m->par.mfx.CodecId = m->hevc ? CD_MFX_CODEC_HEVC : MFX_CODEC_AVC;
    return m;
}

static int bs_append(cd_msdk *m, const uint8_t *d, size_t n)
{
    if (m->bs.DataOffset) {
        memmove(m->bs.Data, m->bs.Data + m->bs.DataOffset, m->bs.DataLength);
        m->bs.DataOffset = 0;
    }
    if ((size_t)m->bs.DataLength + n > m->bs.MaxLength) {
        size_t want = ((size_t)m->bs.DataLength + n) * 2;
        uint8_t *g;
        if (want > BS_MAX) return -1;
        g = realloc(m->bs.Data, want);
        if (!g) return -1;
        m->bs.Data = g;
        m->bs.MaxLength = (mfxU32)want;
    }
    memcpy(m->bs.Data + m->bs.DataLength, d, n);
    m->bs.DataLength += (mfxU32)n;
    return 0;
}

static int alloc_surfaces(cd_msdk *m)
{
    mfxFrameAllocRequest req;
    mfxFrameInfo *fi = &m->par.mfx.FrameInfo;
    size_t w, h, pitch, fsz, total;
    int i;
    memset(&req, 0, sizeof req);
    if (L.DecQueryIOSurf(m->hw.s, &m->par, &req) < 0) return -1;
    m->nsurf = req.NumFrameSuggested + SURF_EXTRA;
    w = ((size_t)fi->Width + 15) & ~(size_t)15;
    h = ((size_t)fi->Height + 31) & ~(size_t)31;
    pitch = (w + 31) & ~(size_t)31;
    if (pitch > 65535 || !w || !h) return -1;
    fsz = pitch * h * 3 / 2;
    total = fsz * (size_t)m->nsurf;
    if (total > SURF_MEM_MAX) return -1;
    m->surfmem = av_malloc(total);
    m->surf = calloc((size_t)m->nsurf, sizeof *m->surf);
    if (!m->surfmem || !m->surf) return -1;
    for (i = 0; i < m->nsurf; i++) {
        mfxFrameSurface1 *s = &m->surf[i];
        uint8_t *y = m->surfmem + fsz * (size_t)i;
        s->Info = *fi;
        s->Data.Pitch = (mfxU16)pitch;
        s->Data.Y = y;
        s->Data.UV = y + pitch * h;
        s->Data.V = s->Data.UV + 1;
    }
    return 0;
}

static mfxFrameSurface1 *free_surface(cd_msdk *m)
{
    int i;
    for (i = 0; i < m->nsurf; i++)
        if (!m->surf[i].Data.Locked) return &m->surf[i];
    return NULL;
}

/* NV12 surface → new I420 AVFrame in the FIFO. */
static int push_frame(cd_msdk *m, const mfxFrameSurface1 *s)
{
    AVFrame *f;
    int x, y, cw, ch, cx = s->Info.CropX, cy = s->Info.CropY;
    int w = s->Info.CropW ? s->Info.CropW : s->Info.Width, h = s->Info.CropH ? s->Info.CropH : s->Info.Height;
    w &= ~1;
    h &= ~1;
    if (m->nout >= MAX_OUT) return -1;
    if (!(f = av_frame_alloc())) return -1;
    f->format = AV_PIX_FMT_YUV420P;
    f->width = w;
    f->height = h;
    if (av_frame_get_buffer(f, 32) < 0) { av_frame_free(&f); return -1; }
    for (y = 0; y < h; y++)
        memcpy(f->data[0] + (size_t)y * f->linesize[0], s->Data.Y + (size_t)(y + cy) * s->Data.Pitch + cx, (size_t)w);
    cw = w / 2;
    ch = h / 2;
    for (y = 0; y < ch; y++) {
        const uint8_t *uv = s->Data.UV + (size_t)(y + cy / 2) * s->Data.Pitch + (cx & ~1);
        uint8_t *u = f->data[1] + (size_t)y * f->linesize[1], *v = f->data[2] + (size_t)y * f->linesize[2];
        for (x = 0; x < cw; x++) { u[x] = uv[2 * x]; v[x] = uv[2 * x + 1]; }
    }
    f->pts = s->Data.TimeStamp == CD_MFX_TS_UNKNOWN ? AV_NOPTS_VALUE : (int64_t)s->Data.TimeStamp;
    f->best_effort_timestamp = f->pts;
    f->colorspace = m->cs;
    f->color_range = m->cr;
    f->color_primaries = m->cp;
    f->color_trc = m->trc;
    m->out[(m->outhead + m->nout) % MAX_OUT] = f;
    m->nout++;
    return 0;
}

static int is_fatal(mfxStatus st)
{
    return st == MFX_ERR_DEVICE_LOST || st == MFX_ERR_DEVICE_FAILED || st == MFX_ERR_GPU_HANG
        || st == MFX_ERR_INCOMPATIBLE_VIDEO_PARAM || st == MFX_ERR_MEMORY_ALLOC || st == MFX_ERR_NOT_INITIALIZED
        || st == MFX_ERR_UNKNOWN || st == MFX_ERR_NULL_PTR || st == MFX_ERR_INVALID_HANDLE
        || st == MFX_ERR_REALLOC_SURFACE || st == MFX_ERR_UNSUPPORTED;
}

/* Runs DecodeFrameAsync until it wants more data, or until the output FIFO is full (the rest comes
 * on later calls: at end of stream MSDK may hold a whole DPB, up to 16 frames, more than MAX_OUT).
 * Draining first decodes what is still buffered, then passes NULL until MFX_ERR_MORE_DATA (= eof).
 * 0, AVERROR_INVALIDDATA on corrupt data, or AVERROR_EXTERNAL on a hardware failure. */
static int decode_loop(cd_msdk *m, int drain)
{
    int busy = 0;
    for (;;) {
        mfxFrameSurface1 *work, *outs = NULL;
        mfxSyncPoint sp = NULL;
        mfxStatus st;
        int use_bs = m->bs.DataLength > 0;
        if (m->nout >= MAX_OUT) return 0;
        if (!drain && !use_bs) return 0;
        if (!(work = free_surface(m))) { cd_log("msdk: no free surface"); return AVERROR_EXTERNAL; }
        st = L.DecFrameAsync(m->hw.s, use_bs ? &m->bs : NULL, work, &outs, &sp);
        if (st == MFX_WRN_DEVICE_BUSY) {
            struct timespec ts = { 0, 1000000L };
            if (++busy > 2000) { cd_log("msdk: device busy for 2 s"); return AVERROR_EXTERNAL; }
            nanosleep(&ts, NULL);
            continue;
        }
        busy = 0;
        if (st == MFX_ERR_MORE_SURFACE || st == MFX_WRN_VIDEO_PARAM_CHANGED) continue;
        if (st == MFX_ERR_MORE_DATA) {
            if (!drain) return 0;
            if (use_bs) { m->bs.DataLength = 0; m->bs.DataOffset = 0; continue; } /* partial rest: now flush */
            m->eof = 1;
            return 0;
        }
        if (st < 0) {
            if (is_fatal(st)) { cd_log("msdk: decode failed (%d)", (int)st); return AVERROR_EXTERNAL; }
            /* Corrupt data (e.g. MFX_ERR_UNDEFINED_BEHAVIOR on a broken slice): drop what is buffered.
             * While draining nothing more will come: end of stream. */
            m->bs.DataLength = 0;
            m->bs.DataOffset = 0;
            if (drain) m->eof = 1;
            return AVERROR_INVALIDDATA;
        }
        if (sp) {
            mfxStatus ss = L.Sync(m->hw.s, sp, 2000);
            if (ss < 0) { cd_log("msdk: sync failed (%d)", (int)ss); return AVERROR_EXTERNAL; }
            if (outs && push_frame(m, outs) < 0) return AVERROR(ENOMEM);
        }
    }
}

static int feed(cd_msdk *m, const AVPacket *pkt)
{
    if (bs_append(m, pkt->data, (size_t)pkt->size) < 0) return AVERROR(ENOMEM);
    m->bs.TimeStamp = pkt->pts != AV_NOPTS_VALUE ? (mfxU64)pkt->pts : CD_MFX_TS_UNKNOWN;
    m->bs.DataFlag = MFX_BITSTREAM_COMPLETE_FRAME; /* demuxers hand over whole access units */
    if (!m->inited) {
        mfxStatus st = L.DecHeader(m->hw.s, &m->bs, &m->par);
        if (st == MFX_ERR_MORE_DATA) {
            if (m->bs.DataLength > BS_MAX / 2) { m->bs.DataLength = 0; m->bs.DataOffset = 0; } /* no SPS yet: bounded */
            return 0;
        }
        if (st < 0) { cd_log("msdk: header refused (%d)", (int)st); return AVERROR_EXTERNAL; }
        m->par.IOPattern = MFX_IOPATTERN_OUT_SYSTEM_MEMORY;
        m->par.AsyncDepth = 1;
        if (m->par.mfx.FrameInfo.FourCC != MFX_FOURCC_NV12 || alloc_surfaces(m) < 0) return AVERROR_EXTERNAL;
        st = L.DecInit(m->hw.s, &m->par);
        if (st < 0) { cd_log("msdk: init failed (%d)", (int)st); return AVERROR_EXTERNAL; }
        m->inited = 1;
    }
    return decode_loop(m, 0);
}

int cd_msdk_send(cd_msdk *m, const AVPacket *pkt)
{
    int r;
    if (!pkt) {
        m->draining = 1;
        if (!m->inited) { m->eof = 1; return 0; }
        if (m->nout) return 0; /* cd_msdk_receive drains once the FIFO is empty */
        return decode_loop(m, 1);
    }
    if (m->nout >= 2) return AVERROR(EAGAIN);
    if (!m->bsf) return feed(m, pkt);
    if ((r = av_packet_ref(m->tmp, pkt)) < 0) return r;
    if ((r = av_bsf_send_packet(m->bsf, m->tmp)) < 0) { av_packet_unref(m->tmp); return r; }
    while ((r = av_bsf_receive_packet(m->bsf, m->tmp)) == 0) {
        int fr = feed(m, m->tmp);
        av_packet_unref(m->tmp);
        if (fr == AVERROR_EXTERNAL || fr == AVERROR(ENOMEM)) return fr;
    }
    return 0;
}

int cd_msdk_receive(cd_msdk *m, AVFrame *fr)
{
    if (!m->nout && m->draining && !m->eof && m->inited) {
        /* Incremental drain: fetch the next batch of frames MSDK still holds. */
        int r = decode_loop(m, 1);
        if (r == AVERROR_EXTERNAL) return r;
    }
    if (m->nout) {
        AVFrame *f = m->out[m->outhead];
        m->outhead = (m->outhead + 1) % MAX_OUT;
        m->nout--;
        av_frame_move_ref(fr, f);
        av_frame_free(&f);
        return 0;
    }
    return m->eof ? AVERROR_EOF : AVERROR(EAGAIN);
}

static void drop_out(cd_msdk *m)
{
    while (m->nout) {
        av_frame_free(&m->out[m->outhead]);
        m->outhead = (m->outhead + 1) % MAX_OUT;
        m->nout--;
    }
}

void cd_msdk_flush(cd_msdk *m)
{
    drop_out(m);
    m->bs.DataLength = 0;
    m->bs.DataOffset = 0;
    m->eof = m->draining = 0;
    if (m->bsf) av_bsf_flush(m->bsf);
    if (m->inited && L.DecReset(m->hw.s, &m->par) < 0) {
        /* Reset refused: start over from the next keyframe's headers. */
        L.DecClose(m->hw.s);
        m->inited = 0;
        av_freep(&m->surfmem);
        free(m->surf);
        m->surf = NULL;
        m->nsurf = 0;
    }
}

void cd_msdk_free(cd_msdk *m)
{
    if (!m) return;
    drop_out(m);
    if (m->inited) L.DecClose(m->hw.s);
    hw_close(&m->hw);
    av_bsf_free(&m->bsf);
    av_packet_free(&m->tmp);
    free(m->bs.Data);
    av_freep(&m->surfmem);
    free(m->surf);
    free(m);
}
