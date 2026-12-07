/* SPDX-License-Identifier: MIT */
#include "adts.h"

typedef struct { const uint8_t *p; size_t len, bit; } bits;

static int getb(bits *b, int n, unsigned *out)
{
    unsigned v = 0;
    while (n--) {
        if (b->bit >= b->len * 8) return -1;
        v = (v << 1) | ((b->p[b->bit >> 3] >> (7 - (b->bit & 7))) & 1u);
        b->bit++;
    }
    *out = v;
    return 0;
}

static int obj_type(bits *b, unsigned *ot)
{
    if (getb(b, 5, ot)) return -1;
    if (*ot == 31) {
        unsigned ext;
        if (getb(b, 6, &ext)) return -1;
        *ot = 32 + ext;
    }
    return 0;
}

int cd_aac_parse_asc(const uint8_t *asc, size_t len, cd_aac_cfg *out, const char **why)
{
    bits b;
    unsigned ot, sfi, ch, ext_sfi;
    b.p = asc; b.len = len; b.bit = 0;
    *why = "aac_config_missing";
    if (!asc || len < 2) return -1;
    *why = "aac_config_bad";
    if (obj_type(&b, &ot) || getb(&b, 4, &sfi)) return -1;
    if (sfi == 15) { *why = "aac_explicit_rate"; return -1; }
    if (getb(&b, 4, &ch)) return -1;
    if (ot == 5 || ot == 29) { /* explicit SBR/PS: extension rate, then the core object type */
        if (getb(&b, 4, &ext_sfi)) return -1;
        if (ext_sfi == 15) { *why = "aac_explicit_rate"; return -1; }
        if (obj_type(&b, &ot)) return -1;
    }
    if (ot < 1 || ot > 4) { *why = "aac_object_type"; return -1; }
    if (sfi > 12) return -1;
    if (ch < 1 || ch > 7) { *why = "aac_channel_config"; return -1; }
    out->object_type = (int)ot;
    out->sf_index = (int)sfi;
    out->channel_config = (int)ch;
    *why = 0;
    return 0;
}

int cd_adts_is_framed(const uint8_t *buf, size_t len)
{
    return len >= CD_ADTS_HDR && buf[0] == 0xFF && (buf[1] & 0xF6) == 0xF0;
}

int64_t cd_aac_packet_us(const cd_aac_cfg *c, int framed, const uint8_t *buf, size_t len)
{
    static const int rates[13] = { 96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350 };
    int64_t us = 0;
    if (!framed) return c->sf_index >= 0 && c->sf_index < 13 ? INT64_C(1024000000) / rates[c->sf_index] : 0;
    while (cd_adts_is_framed(buf, len)) {
        size_t fl = (size_t)(buf[3] & 3) << 11 | (size_t)buf[4] << 3 | buf[5] >> 5;
        int sfi = buf[2] >> 2 & 15;
        if (fl < CD_ADTS_HDR || sfi > 12) break;
        us += INT64_C(1024000000) * ((buf[6] & 3) + 1) / rates[sfi];
        if (fl >= len) break;
        buf += fl;
        len -= fl;
    }
    return us;
}

int cd_adts_header(uint8_t o[CD_ADTS_HDR], const cd_aac_cfg *c, size_t payload_len)
{
    size_t fl = payload_len + CD_ADTS_HDR;
    if (payload_len > CD_ADTS_MAX_PAYLOAD || c->object_type < 1 || c->object_type > 4
        || c->sf_index < 0 || c->sf_index > 12 || c->channel_config < 1 || c->channel_config > 7) return -1;
    o[0] = 0xFF;
    o[1] = 0xF1; /* MPEG-4, layer 0, no CRC */
    o[2] = (uint8_t)(((c->object_type - 1) & 3) << 6 | (c->sf_index & 0xF) << 2 | ((c->channel_config >> 2) & 1));
    o[3] = (uint8_t)(((c->channel_config & 3) << 6) | ((fl >> 11) & 3));
    o[4] = (uint8_t)((fl >> 3) & 0xFF);
    o[5] = (uint8_t)(((fl & 7) << 5) | 0x1F);
    o[6] = 0xFC;
    return 0;
}
