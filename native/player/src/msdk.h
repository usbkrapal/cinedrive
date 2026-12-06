/* SPDX-License-Identifier: MIT */
/* Intel Media SDK 1.x hardware decode (ADR-0003), our own loop over the unit's libmfxhw64.so,
 * libva.so.1 and libva-drm.so.1, all loaded with dlopen (nothing linked, nothing shipped).
 * UNVERIFIED ON CAR: written to the documented platform facts (MGU_COMPATIBILITY §1,
 * PLAYER_RESEARCH §1-2.1) and tested in Docker only against test/fake_msdk.c. */
#ifndef CD_MSDK_H
#define CD_MSDK_H

#include "vdec.h"

/* Loads the libraries, opens a hardware session, asks which codecs decode in hardware and closes
 * it again. Sets caps->hw_ok, hw_reason, api_*; upgrades caps->h264 / hevc to CD_DEC_HW. */
void cd_msdk_probe(const cd_vdec_cfg *cfg, cd_caps *caps);

typedef struct cd_msdk cd_msdk;
cd_msdk *cd_msdk_open(const cd_vdec_cfg *cfg, const AVCodecParameters *par, AVRational tb, const char **why);
int cd_msdk_send(cd_msdk *m, const AVPacket *pkt);   /* same codes as cd_vdec_send */
int cd_msdk_receive(cd_msdk *m, AVFrame *fr);         /* same codes as cd_vdec_receive */
void cd_msdk_flush(cd_msdk *m);
void cd_msdk_free(cd_msdk *m);

#endif
