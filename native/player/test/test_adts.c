/* SPDX-License-Identifier: MIT */
#include "adts.h"
#include "check.h"

int main(void)
{
    cd_aac_cfg c;
    const char *why = NULL;
    uint8_t h[CD_ADTS_HDR];
    static const uint8_t lc_48k_stereo[] = { 0x11, 0x90 };       /* AOT 2, sfi 3, ch 2 */
    static const uint8_t lc_44k_mono[] = { 0x12, 0x08 };         /* AOT 2, sfi 4, ch 1 */
    static const uint8_t he_explicit[] = { 0x2B, 0x92, 0x08, 0x00 }; /* AOT 5, sfi 7, ch 2, ext sfi 4, AOT 2 */
    static const uint8_t pce[] = { 0x11, 0x80 };                 /* ch 0 */
    static const uint8_t explicit_rate[] = { 0x17, 0x80, 0x00, 0x00, 0x00 };

    CHECK_EQ_INT(cd_aac_parse_asc(lc_48k_stereo, 2, &c, &why), 0);
    CHECK_EQ_INT(c.object_type, 2); CHECK_EQ_INT(c.sf_index, 3); CHECK_EQ_INT(c.channel_config, 2);
    CHECK_EQ_INT(cd_aac_parse_asc(lc_44k_mono, 2, &c, &why), 0);
    CHECK_EQ_INT(c.sf_index, 4); CHECK_EQ_INT(c.channel_config, 1);
    CHECK_EQ_INT(cd_aac_parse_asc(he_explicit, 4, &c, &why), 0);
    CHECK_EQ_INT(c.object_type, 2); CHECK_EQ_INT(c.sf_index, 7); CHECK_EQ_INT(c.channel_config, 2);
    CHECK_EQ_INT(cd_aac_parse_asc(pce, 2, &c, &why), -1); CHECK_EQ_STR(why, "aac_channel_config");
    CHECK_EQ_INT(cd_aac_parse_asc(explicit_rate, 5, &c, &why), -1); CHECK_EQ_STR(why, "aac_explicit_rate");
    CHECK_EQ_INT(cd_aac_parse_asc(NULL, 0, &c, &why), -1); CHECK_EQ_STR(why, "aac_config_missing");

    /* ADTS header for LC 48 kHz stereo, 371-byte payload: frame length 378 = 0x17A */
    CHECK_EQ_INT(cd_aac_parse_asc(lc_48k_stereo, 2, &c, &why), 0);
    CHECK_EQ_INT(cd_adts_header(h, &c, 371), 0);
    CHECK_EQ_INT(h[0], 0xFF); CHECK_EQ_INT(h[1], 0xF1);
    CHECK_EQ_INT(h[2], 0x4C);                  /* profile 1 (LC), sfi 3, ch bit2 0 */
    CHECK_EQ_INT(h[3], 0x80);                  /* ch 2 -> 10, len bits 12-11 = 0 */
    CHECK_EQ_INT(((h[3] & 3) << 11) | (h[4] << 3) | (h[5] >> 5), 378);
    CHECK_EQ_INT(h[5] & 0x1F, 0x1F); CHECK_EQ_INT(h[6], 0xFC);
    CHECK(cd_adts_is_framed(h, sizeof h));
    CHECK_EQ_INT(cd_adts_header(h, &c, CD_ADTS_MAX_PAYLOAD + 1), -1);
    CHECK(!cd_adts_is_framed(lc_48k_stereo, 2));

    /* packet length from the core rate, never from FFmpeg (the release build has no AAC decoder) */
    CHECK_EQ_INT(cd_aac_packet_us(&c, 0, h, sizeof h), 21333);
    CHECK_EQ_INT(cd_aac_parse_asc(he_explicit, 4, &c, &why), 0);
    CHECK_EQ_INT(cd_aac_packet_us(&c, 0, h, sizeof h), 46439); /* HE-AAC, core 22.05 kHz */
    {
        uint8_t two[2 * CD_ADTS_HDR];
        c.sf_index = 6; /* 24 kHz */
        CHECK_EQ_INT(cd_adts_header(two, &c, 0), 0);
        CHECK_EQ_INT(cd_adts_header(two + CD_ADTS_HDR, &c, 0), 0);
        CHECK_EQ_INT(cd_aac_packet_us(&c, 1, two, CD_ADTS_HDR), 42666);
        CHECK_EQ_INT(cd_aac_packet_us(&c, 1, two, sizeof two), 85332);     /* two frames in a packet */
        two[6] |= 1;
        CHECK_EQ_INT(cd_aac_packet_us(&c, 1, two, CD_ADTS_HDR), 85333);    /* two raw data blocks */
        two[2] |= 15 << 2;
        CHECK_EQ_INT(cd_aac_packet_us(&c, 1, two, CD_ADTS_HDR), 0);
    }
    DONE("test_adts");
}
