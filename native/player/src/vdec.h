/* SPDX-License-Identifier: MIT */
/* Video decoder front (ADR-0003): MSDK hardware first (msdk.c, dlopen of the unit's libmfxhw64),
 * libavcodec software fallback. One API with send/receive semantics like libavcodec's. Output
 * frames are always 8-bit 4:2:0 (yuv420p / yuvj420p / NV12 converted to I420 for MSDK) with pts in
 * the stream time base and the stream's colour description. */
#ifndef CD_VDEC_H
#define CD_VDEC_H

#include <libavcodec/avcodec.h>

typedef enum { CD_DEC_NONE = 0, CD_DEC_SW = 1, CD_DEC_HW = 2 } cd_dec_kind;

typedef struct {
    int hw_mode;              /* 0 off, 1 auto (probe, use MSDK when it reports the codec) */
    int sw_hevc;              /* allow the software HEVC decoder (owner's U-V3 measurement only) */
    int threads;              /* libavcodec frame threads */
    const char *mfx_lib;      /* default "libmfxhw64.so" (the unit has no dispatcher, MGU_COMPATIBILITY §1) */
    const char *va_lib;       /* default "libva.so.1" */
    const char *va_drm_lib;   /* default "libva-drm.so.1" */
    const char *dri_node;     /* default "/dev/dri/renderD128" */
    const char *plugins_cfg;  /* default "/etc/mediasdk/plugins.cfg" (HEVC hardware plugin lookup) */
    int hw_open_timeout_ms;   /* watchdog around the MSDK/VA-API open: 10000; then software (hw_timeout) */
    volatile int *abort;      /* the session's abort flag: the watchdog wait ends early (NULL none) */
} cd_vdec_cfg;

/* What this player can decode on this machine (hello/status `codecs`, for the Source Selection
 * Engine): per codec none / sw / hw. Filled once at start by cd_vdec_probe. */
typedef struct {
    cd_dec_kind h264, hevc;
    int hw_ok;                /* an MSDK hardware session could be opened */
    char hw_reason[64];       /* why not (no_library, no_device, va_init, mfx_init, ...) or "ok" */
    int api_major, api_minor; /* MSDK API version reported by the library (0 if none) */
    cd_dec_kind sw_h264, sw_hevc; /* what is left without hardware (none / sw) */
} cd_caps;

void cd_vdec_cfg_defaults(cd_vdec_cfg *c);
/* The MSDK part runs under the hw_open_timeout_ms watchdog: a driver that hangs at start leaves the
 * software caps with hw_reason "probe_timeout" and hardware disabled for the process. */
void cd_vdec_probe(const cd_vdec_cfg *cfg, cd_caps *caps);
/* The probed caps as they are now: software only once hardware is disabled (hello, status, preflight). */
void cd_vdec_caps_now(const cd_caps *probed, cd_caps *now);
/* Hardware is off for the rest of the process: a driver call (probe, open, or one that kept a session
 * from stopping) never returned and may still hold the device. */
void cd_vdec_hw_disable(void);
/* 1 while a helper thread is still inside a hardware probe / open (at most one exists). */
int cd_vdec_hw_busy(void);
const char *cd_dec_kind_name(cd_dec_kind k); /* "none" | "sw" | "hw" */

typedef struct cd_vdec cd_vdec;

/* Opens a decoder for the stream. Tries hardware when allow_hw and caps say hw for the codec, then
 * software when caps allow it. NULL with *why ("unsupported", "sw_alloc", "sw_open", ...; "aborted":
 * the session is being stopped, nothing was opened). */
cd_vdec *cd_vdec_open(const cd_vdec_cfg *cfg, const cd_caps *caps, const AVCodecParameters *par,
                      AVRational tb, int allow_hw, const char **why);
cd_dec_kind cd_vdec_kind(const cd_vdec *d);
/* Why hardware was not used although allowed and reported: "hw_timeout" (the open did not return
 * within hw_open_timeout_ms, or hardware was disabled before), "hw_open" (it failed), NULL otherwise. */
const char *cd_vdec_hw_fail(const cd_vdec *d);
/* Hardware probes and opens that hit the watchdog in this process. After the first one the process decodes in
 * software only (the stuck call may still hold the device). */
int cd_vdec_hw_timeouts(void);
/* pkt NULL = drain. 0, AVERROR(EAGAIN) (receive first), AVERROR_EXTERNAL (hardware failed: reopen
 * in software), or another negative value (bad data, keep going). */
int cd_vdec_send(cd_vdec *d, const AVPacket *pkt);
/* 0 frame, AVERROR(EAGAIN), AVERROR_EOF (drained), AVERROR_EXTERNAL (hardware failed). */
int cd_vdec_receive(cd_vdec *d, AVFrame *fr);
void cd_vdec_flush(cd_vdec *d);
void cd_vdec_free(cd_vdec **d);

#endif
