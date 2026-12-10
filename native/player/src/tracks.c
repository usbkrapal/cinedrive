/* SPDX-License-Identifier: MIT */
#include "tracks.h"

#include <ctype.h>
#include <string.h>
#include "json.h"

static unsigned code_point(const unsigned char *p, size_t n)
{
    if (n == 1) return p[0];
    if (n == 2) return (p[0] & 0x1Fu) << 6 | (p[1] & 0x3Fu);
    if (n == 3) return (p[0] & 0x0Fu) << 12 | (p[1] & 0x3Fu) << 6 | (p[2] & 0x3Fu);
    return (p[0] & 0x07u) << 18 | (p[1] & 0x3Fu) << 12 | (p[2] & 0x3Fu) << 6 | (p[3] & 0x3Fu);
}

static int is_space(unsigned c)
{
    return c == ' ' || (c >= 9 && c <= 13) || c == 0x85 || c == 0xA0 || c == 0x2028 || c == 0x2029;
}

/* C0, DEL, C1; soft hyphen; zero-width, direction and other invisible formatting; BOM, U+FFFD, non-characters */
static int is_dropped(unsigned c)
{
    return c < 0x20 || (c >= 0x7F && c <= 0x9F) || c == 0xAD || c == 0x61C || (c >= 0x200B && c <= 0x200F)
        || (c >= 0x202A && c <= 0x202E) || (c >= 0x2060 && c <= 0x206F) || c == 0xFEFF
        || (c >= 0xFFF9 && c <= 0xFFFD) || (c & 0xFFFE) == 0xFFFE;
}

size_t cd_title_clean(char *dst, size_t cap, const char *src)
{
    const unsigned char *p = (const unsigned char *)(src ? src : ""), *end = p + strlen((const char *)p);
    size_t n = 0;
    int gap = 0;
    while (p < end) {
        size_t k = cd_utf8_len(p, end);
        unsigned c;
        if (!k) { p++; continue; }
        c = code_point(p, k);
        if (is_space(c)) {
            gap = n > 0;
        } else if (!is_dropped(c)) {
            if (n + (size_t)gap + k >= cap) break;
            if (gap) dst[n++] = ' ';
            gap = 0;
            memcpy(dst + n, p, k);
            n += k;
        }
        p += k;
    }
    dst[n] = '\0';
    return n;
}

/* Lower case for ASCII and Russian letters, ё as е; same length. */
static void fold(char *dst, size_t cap, const char *src)
{
    size_t i;
    for (i = 0; src[i] && i + 1 < cap; i++) {
        unsigned char c = (unsigned char)src[i], d = (unsigned char)src[i + 1];
        dst[i] = (char)tolower(c);
        if ((c != 0xD0 && c != 0xD1) || !d || i + 2 >= cap) continue;
        if (c == 0xD0 && d >= 0x90 && d <= 0x9F) d += 0x20;
        else if (c == 0xD0 && d >= 0xA0 && d <= 0xAF) { c = 0xD1; d -= 0x20; }
        else if ((c == 0xD0 && d == 0x81) || (c == 0xD1 && d == 0x91)) { c = 0xD0; d = 0xB5; }
        dst[i++] = (char)c;
        dst[i] = (char)d;
    }
    dst[i] = '\0';
}

static int has_any(const char *s, const char *const *words)
{
    for (; *words; words++)
        if (strstr(s, *words)) return 1;
    return 0;
}

int cd_handler_is_title(const char *name)
{
    /* what muxers write by themselves */
    static const char *const part[] = { "handler", "core media", "iso media", "gpac", "mainconcept", "l-smash", "trackid", NULL };
    static const char *const whole[] = { "", "audio", "sound", "soun", "mono", "stereo", "surround", NULL };
    char s[512];
    int i;
    fold(s, sizeof s, name);
    for (i = 0; whole[i]; i++)
        if (strcmp(s, whole[i]) == 0) return 0;
    return !has_any(s, part);
}

cd_track_kind cd_title_kind(const char *title)
{
    static const char *const extra[] = { "комментар", "коментар", "commentary", "comments", "тифло", "аудиодескрип",
                                         "audio descri", "audiodescri", NULL };
    char s[512];
    const char *p;
    fold(s, sizeof s, title);
    if (has_any(s, extra)) return CD_TK_EXTRA;
    if (strstr(s, "дубл")) return CD_TK_DUB;
    for (p = s; (p = strstr(p, "dub")) != NULL; p++)
        if (p == s || !isalpha((unsigned char)p[-1])) return CD_TK_DUB;
    return CD_TK_PLAIN;
}

/* The same table as packages/providers/common/lang_codes.js (packages/player_client/test/player_langs.test.js). */
static const char *const LANGS[] = {
    "ru rus russian", "uk ukr ukrainian ua", "en eng english", "be bel belarusian", "kk kaz kazakh",
    "ka geo kat georgian", "de ger deu german", "fr fre fra french", "it ita italian",
    "es spa spanish", "pt por portuguese", "pl pol polish", "tr tur turkish", "ja jpn jap japanese",
    "ko kor korean", "zh chi zho chinese cn", "hi hin hindi", "cs cze ces czech",
    " und unk mis zxx mul", /* no language */
    NULL
};

cd_lang cd_lang_code(const char *tag)
{
    cd_lang r;
    char s[20] = " ";
    size_t n = 1;
    int i;
    memset(&r, 0, sizeof r);
    while (tag && *tag == ' ') tag++;
    for (; tag && *tag && !strchr("-_ ", *tag); tag++) {
        if (!isalpha((unsigned char)*tag) || n + 2 >= sizeof s) return r;
        s[n++] = (char)tolower((unsigned char)*tag);
    }
    if (n < 3) return r;
    for (i = 0; LANGS[i]; i++) {
        char row[64] = " ";
        strncat(row, LANGS[i], sizeof row - 3);
        strcat(row, " ");
        s[n] = ' ';
        s[n + 1] = '\0';
        if (strstr(row, s)) {
            if (LANGS[i][0] != ' ') memcpy(r.c, LANGS[i], 2);
            return r;
        }
    }
    if (n <= 4) memcpy(r.c, s + 1, n - 1);
    return r;
}

int cd_langs_parse(const char *raw, size_t len, cd_lang out[CD_LANGS_MAX])
{
    const char *p = raw, *end = raw + len;
    int n = 0;
    while (p < end) {
        char tag[17];
        size_t k = 0;
        if (*p != '"') {
            if (p == raw ? *p != '[' : !strchr("], \t\r\n", *p)) return -1; /* not a string */
            p++;
            continue;
        }
        for (p++; p < end && *p != '"'; p++) {
            if (!(isalnum((unsigned char)*p) || *p == '-' || *p == '_') || k + 1 >= sizeof tag) return -1;
            tag[k++] = *p;
        }
        p++;
        tag[k] = '\0';
        if (k < 2 || n == CD_LANGS_MAX) return -1;
        out[n++] = cd_lang_code(tag);
    }
    return n;
}

int cd_track_pick(const cd_track *t, int n, const cd_lang *want, int nwant)
{
    int i, w, level, only_extra = 1;
    for (i = 0; i < n; i++)
        if (t[i].kind != CD_TK_EXTRA) only_extra = 0;
#define USABLE(i, min) (t[i].playable >= (min) && (t[i].kind != CD_TK_EXTRA || only_extra))
    for (w = 0; w < nwant; w++) {
        int best = -1, best_score = -1;
        if (!want[w].c[0]) continue;
        for (i = 0; i < n; i++) {
            int score;
            if (!USABLE(i, 2) || strcmp(t[i].lang.c, want[w].c) != 0) continue;
            score = (t[i].kind == CD_TK_DUB) * 2 + (t[i].playable >= 3);
            if (score > best_score) { best = i; best_score = score; }
        }
        if (best >= 0) return best;
    }
    /* level 1: the refusal then names the configuration */
    for (level = 3; level >= 1; level--)
        for (i = 0; i < n; i++)
            if (USABLE(i, level)) return i;
#undef USABLE
    return -1;
}
