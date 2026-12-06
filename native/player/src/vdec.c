/* SPDX-License-Identifier: MIT */
#include "vdec.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "log.h"
#include "msdk.h"

struct cd_vdec {
    cd_dec_kind kind;
    AVCodecContext *av;   /* software */
    cd_msdk *hw;          /* hardware */
};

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
}

const char *cd_dec_kind_name(cd_dec_kind k)
{
    return k == CD_DEC_HW ? "hw" : k == CD_DEC_SW ? "sw" : "none";
}

void cd_vdec_probe(const cd_vdec_cfg *cfg, cd_caps *caps)
{
    memset(caps, 0, sizeof *caps);
    caps->h264 = avcodec_find_decoder(AV_CODEC_ID_H264) ? CD_DEC_SW : CD_DEC_NONE;
    caps->hevc = (cfg->sw_hevc && avcodec_find_decoder(AV_CODEC_ID_HEVC)) ? CD_DEC_SW : CD_DEC_NONE;
    if (!cfg->hw_mode) { snprintf(caps->hw_reason, sizeof caps->hw_reason, "off"); return; }
    cd_msdk_probe(cfg, caps);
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
        d->hw = cd_msdk_open(cfg, par, tb, why);
        if (d->hw) { d->kind = CD_DEC_HW; return d; }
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
