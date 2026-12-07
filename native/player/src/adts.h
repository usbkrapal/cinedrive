/* SPDX-License-Identifier: MIT */
/* AAC remux helpers: AudioSpecificConfig -> ADTS header (ADR-0004: AAC is remuxed, never
 * re-encoded). Pure functions, unit-tested in test/test_adts.c. */
#ifndef CD_ADTS_H
#define CD_ADTS_H

#include <stddef.h>
#include <stdint.h>

#define CD_ADTS_HDR 7
#define CD_ADTS_MAX_PAYLOAD (8191 - CD_ADTS_HDR)

typedef struct {
    int object_type;   /* 1 Main, 2 LC, 3 SSR, 4 LTP (ADTS can carry only these) */
    int sf_index;      /* 0..12 */
    int channel_config;/* 1..7 (0 = program config element: not supported) */
} cd_aac_cfg;

/* Parses an MPEG-4 AudioSpecificConfig (codec extradata). HE-AAC (5/29) maps to its core object
 * type and core sampling index (implicit SBR in ADTS). Returns 0, or -1 with *why set. */
int cd_aac_parse_asc(const uint8_t *asc, size_t len, cd_aac_cfg *out, const char **why);
/* True when buf starts with an ADTS sync word (packets already framed, e.g. some MKV muxers). */
int cd_adts_is_framed(const uint8_t *buf, size_t len);
/* Length of one AAC packet in microseconds: 1024 samples per raw data block at the CORE rate (so it is
 * right for HE-AAC too). `framed`: the packet is ADTS, its headers say the rate and the blocks; otherwise
 * one raw frame of cfg. 0 when unknown. */
int64_t cd_aac_packet_us(const cd_aac_cfg *cfg, int framed, const uint8_t *buf, size_t len);
/* Writes the 7-byte ADTS header (no CRC) for one raw AAC frame of payload_len bytes. */
int cd_adts_header(uint8_t out[CD_ADTS_HDR], const cd_aac_cfg *cfg, size_t payload_len);

#endif
