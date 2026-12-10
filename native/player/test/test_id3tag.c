/* SPDX-License-Identifier: MIT */
#include "id3tag.h"
#include "check.h"

#include <stdint.h>

/* "ID3" 3.0 with one TIT2 frame "Film" (ISO-8859-1), then `pad` zero bytes. */
static size_t make_tag(uint8_t *t, size_t pad)
{
    static const uint8_t frame[] = { 'T', 'I', 'T', '2', 0, 0, 0, 5, 0, 0, 0, 'F', 'i', 'l', 'm' };
    size_t n = 10 + sizeof frame + pad, s = n - 10;
    memcpy(t, "ID3\3\0\0", 6);
    t[6] = (uint8_t)(s >> 21 & 0x7f); t[7] = (uint8_t)(s >> 14 & 0x7f); t[8] = (uint8_t)(s >> 7 & 0x7f); t[9] = (uint8_t)(s & 0x7f);
    memcpy(t + 10, frame, sizeof frame);
    memset(t + 10 + sizeof frame, 0, pad);
    return n;
}

static size_t b64(const uint8_t *in, size_t n, char *out)
{
    static const char A[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t i, o = 0;
    for (i = 0; i < n; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < n ? (uint32_t)in[i + 1] << 8 : 0) | (i + 2 < n ? in[i + 2] : 0);
        out[o++] = A[v >> 18 & 63]; out[o++] = A[v >> 12 & 63];
        out[o++] = i + 1 < n ? A[v >> 6 & 63] : '=';
        out[o++] = i + 2 < n ? A[v & 63] : '=';
    }
    out[o] = '\0';
    return o;
}

int main(void)
{
    static uint8_t t[CD_ID3_MAX + 16], d[CD_ID3_MAX + 16], o[CD_ID3_MAX + CD_ID3_TIME_MAX];
    static char s[CD_ID3_B64_MAX + 64];
    size_t n, k, m;

    /* a good tag goes through base64 unchanged, with and without padding, and with each '=' count */
    for (k = 0; k < 3; k++) {
        n = make_tag(t, k);
        m = b64(t, n, s);
        CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), (long long)n);
        CHECK(memcmp(t, d, n) == 0);
    }
    /* refused: no ID3, version 4, flags, size off, bad base64, a TPE1 of its own, junk after the frames, too big */
    n = make_tag(t, 0);
    t[0] = 'X'; m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1); t[0] = 'I';
    t[3] = 4; m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1); t[3] = 3;
    t[5] = 0x40; m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1); t[5] = 0;
    t[9]++; m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1); t[9]--;
    m = b64(t, n, s); s[3] = '*'; CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1);
    m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m - 1, d, sizeof d), -1);
    memcpy(t + 10, "TPE1", 4); m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1); memcpy(t + 10, "TIT2", 4);
    t[17] = 6; m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1); t[17] = 5;
    n = make_tag(t, 3); t[n - 1] = 1; m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, sizeof d), -1);
    n = make_tag(t, 0); m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, n - 1), -1);
    CHECK_EQ_INT(cd_id3_from_b64(NULL, 0, d, sizeof d), -1);
    n = make_tag(t, CD_ID3_MAX - 25 + 1); m = b64(t, n, s); CHECK_EQ_INT(cd_id3_from_b64(s, m, d, CD_ID3_MAX), -1);
    n = make_tag(t, CD_ID3_MAX - 25); m = b64(t, n, s); CHECK(m <= CD_ID3_B64_MAX);
    CHECK_EQ_INT(cd_id3_from_b64(s, m, d, CD_ID3_MAX), CD_ID3_MAX);

    /* per file: the padding goes, TPE1 "start / length" comes, the size follows */
    n = make_tag(t, 7);
    m = cd_id3_for_cut(t, n, 125000, 7800000, o, sizeof o);   /* 2:05 of 2:10:00 -> H:MM */
    CHECK_EQ_INT(m, 25 + 10 + 1 + 11);
    CHECK(memcmp(o, t, 6) == 0);                              /* same header, new size (below) */
    CHECK(memcmp(o + 10, t + 10, 15) == 0);
    CHECK(memcmp(o + 25, "TPE1\0\0\0\x0c\0\0\0" "0:02 / 2:10", 22) == 0);
    CHECK_EQ_INT(o[9], (uint8_t)(m - 10));
    m = cd_id3_for_cut(t, n, 125000, 1500000, o, sizeof o);   /* 25 min of film -> M:SS */
    CHECK(memcmp(o + 25 + 11, "2:05 / 25:00", 12) == 0);
    m = cd_id3_for_cut(t, n, 9999999, 1500000, o, sizeof o);  /* clamped */
    CHECK(memcmp(o + 25 + 11, "25:00 / 25:00", 13) == 0);
    m = cd_id3_for_cut(t, n, 0, -1, o, sizeof o);             /* length unknown: the tag only */
    CHECK_EQ_INT(m, 25); CHECK_EQ_INT(o[9], 15);
    CHECK_EQ_INT(cd_id3_for_cut(t, n, 0, 1000, o, n), 0);     /* too small */
    CHECK_EQ_INT(cd_id3_for_cut(NULL, 0, 0, 1000, o, sizeof o), 0);
    /* the result is a tag cd_id3_from_b64 would take back, except for the TPE1 it now has */
    m = cd_id3_for_cut(t, n, 0, 1500000, o, sizeof o);
    k = b64(o, m, s); CHECK_EQ_INT(cd_id3_from_b64(s, k, d, sizeof d), -1);
    m = cd_id3_for_cut(t, n, 0, 0, o, sizeof o);
    k = b64(o, m, s); CHECK_EQ_INT(cd_id3_from_b64(s, k, d, sizeof d), (long long)m);
    DONE("id3tag");
}
