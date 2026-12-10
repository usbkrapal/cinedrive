/* SPDX-License-Identifier: MIT */
#include "id3tag.h"

#include <stdio.h>
#include <string.h>

static int b64val(unsigned char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }

/* The end of the frames (where padding or the tag ends), or 0 when the frames are not whole. */
static size_t frames_end(const uint8_t *t, size_t n, int *has_tpe1)
{
    size_t at = 10;
    *has_tpe1 = 0;
    while (at + 10 <= n && t[at] != 0) {
        uint32_t len = be32(t + at + 4);
        int i;
        for (i = 0; i < 4; i++)
            if (!((t[at + i] >= 'A' && t[at + i] <= 'Z') || (t[at + i] >= '0' && t[at + i] <= '9'))) return 0;
        if (len == 0 || len > n - at - 10) return 0;
        if (memcmp(t + at, "TPE1", 4) == 0) *has_tpe1 = 1;
        at += 10 + len;
    }
    if (at < n && t[at] != 0) return 0;                  /* a frame cut short */
    for (size_t k = at; k < n; k++)
        if (t[k]) return 0;                              /* padding is zeros only */
    return at;
}

int cd_id3_from_b64(const char *b64, size_t n, uint8_t *out, size_t cap)
{
    size_t i, len = 0, end;
    int tpe1;
    uint32_t size;
    if (!b64 || n == 0 || n % 4) return -1;
    for (i = 0; i < n; i += 4) {
        int v[4], k, pad = 0;
        for (k = 0; k < 4; k++) {
            unsigned char c = (unsigned char)b64[i + k];
            if (c == '=' && i + 4 == n && k >= 2) { v[k] = 0; pad++; continue; }
            if (pad) return -1;                           /* data after '=' */
            v[k] = b64val(c);
            if (v[k] < 0) return -1;
        }
        if (len + 3 - (size_t)pad > cap) return -1;
        out[len++] = (uint8_t)(v[0] << 2 | v[1] >> 4);
        if (pad < 2) out[len++] = (uint8_t)((v[1] & 15) << 4 | v[2] >> 2);
        if (pad < 1) out[len++] = (uint8_t)((v[2] & 3) << 6 | v[3]);
    }
    if (len < 20 || memcmp(out, "ID3", 3) != 0 || out[3] != 3 || out[4] != 0 || out[5] != 0) return -1;
    if ((out[6] | out[7] | out[8] | out[9]) & 0x80) return -1;
    size = (uint32_t)out[6] << 21 | (uint32_t)out[7] << 14 | (uint32_t)out[8] << 7 | out[9];
    if ((size_t)size + 10 != len) return -1;
    end = frames_end(out, len, &tpe1);
    if (end <= 10 || tpe1) return -1;
    return (int)len;
}

/* ms is 0..CD_ID3_TIME_CAP */
static void fmt_time(char *b, size_t cap, int64_t ms, int hours)
{
    int s = (int)(ms / 1000);
    if (hours) snprintf(b, cap, "%d:%02d", s / 3600, s / 60 % 60);
    else snprintf(b, cap, "%d:%02d", s / 60, s % 60);
}

size_t cd_id3_for_cut(const uint8_t *tag, size_t n, int64_t start_ms, int64_t total_ms, uint8_t *out, size_t cap)
{
    char text[80], a[32], b[32];
    size_t end, len, add = 0;
    int tpe1, hours;
    if (!tag || n < 20 || cap < n + CD_ID3_TIME_MAX) return 0;
    end = frames_end(tag, n, &tpe1);
    if (end <= 10) return 0;
    memcpy(out, tag, end);
    len = end;
    if (total_ms > 0 && !tpe1) {
        int k;
        if (start_ms < 0) start_ms = 0;
        if (total_ms > 359999000) total_ms = 359999000;  /* 99:59:59: the text stays short */
        if (start_ms > total_ms) start_ms = total_ms;
        hours = total_ms >= 3600000;
        fmt_time(a, sizeof a, start_ms, hours);
        fmt_time(b, sizeof b, total_ms, hours);
        k = snprintf(text, sizeof text, "%s / %s", a, b);
        if (k > 0 && (size_t)k + 11 <= CD_ID3_TIME_MAX) {
            add = 10 + 1 + (size_t)k;
            memcpy(out + len, "TPE1", 4);
            out[len + 4] = (uint8_t)(((size_t)k + 1) >> 24);
            out[len + 5] = (uint8_t)(((size_t)k + 1) >> 16);
            out[len + 6] = (uint8_t)(((size_t)k + 1) >> 8);
            out[len + 7] = (uint8_t)((size_t)k + 1);
            out[len + 8] = out[len + 9] = 0;
            out[len + 10] = 0;                            /* ISO-8859-1 */
            memcpy(out + len + 11, text, (size_t)k);
            len += add;
        }
    }
    {
        size_t s = len - 10;
        out[6] = (uint8_t)(s >> 21 & 0x7f);
        out[7] = (uint8_t)(s >> 14 & 0x7f);
        out[8] = (uint8_t)(s >> 7 & 0x7f);
        out[9] = (uint8_t)(s & 0x7f);
    }
    return len;
}
