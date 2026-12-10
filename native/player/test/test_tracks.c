/* SPDX-License-Identifier: MIT */
#include "check.h"
#include "json.h"
#include "tracks.h"

static char buf[512];

static const char *clean(const char *s) { cd_title_clean(buf, CD_TITLE_MAX + 1, s); return buf; }
static const char *lang(const char *s) { static cd_lang l; l = cd_lang_code(s); return l.c; }

static int valid(const char *s)
{
    const unsigned char *p = (const unsigned char *)s, *end = p + strlen(s);
    while (p < end) { size_t k = cd_utf8_len(p, end); if (!k) return 0; p += k; }
    return 1;
}

static int langs(const char *raw, cd_lang *out) { return cd_langs_parse(raw, strlen(raw), out); }

static cd_track tk(const char *l, const char *title, int playable)
{
    cd_track t;
    t.lang = cd_lang_code(l); t.kind = cd_title_kind(title); t.playable = playable;
    return t;
}

int main(void)
{
    char big[1024], small[8];
    cd_lang w[CD_LANGS_MAX];
    int i, cut;

    /* cleaning */
    CHECK_EQ_STR(clean("Дубляж"), "Дубляж");
    CHECK_EQ_STR(clean(NULL), "");
    CHECK_EQ_STR(clean(" \t\r\n "), "");
    CHECK_EQ_STR(clean("  MVO \t\n LostFilm\xc2\xa0 5.1  "), "MVO LostFilm 5.1");
    CHECK_EQ_STR(clean("a\x01" "b\x7f" "c\x1b[31m"), "abc[31m");
    CHECK_EQ_STR(clean("a\xc2\x80\xc2\x9f" "b"), "ab");                         /* C1 */
    CHECK_EQ_STR(clean("\xef\xbb\xbf" "a\xe2\x80\xae" "b\xe2\x80\x8b" "c\xe2\x81\xa6"), "abc");  /* BOM, RLO, ZWSP, LRI */
    CHECK_EQ_STR(clean("a\xe2\x80\xa8" "b"), "a b");                            /* line separator */
    CHECK_EQ_STR(clean("\xc4\xf3\xe1\xeb\xff\xe6 (LostFilm)"), "(LostFilm)");   /* CP1251 */
    CHECK_EQ_STR(clean("x\xed\xa0\x80y\xc0\xafz\xd0"), "xyz");                   /* surrogate, overlong, cut short */
    CHECK_EQ_STR(clean("\"q\" \\ \xf0\x9f\x98\x80"), "\"q\" \\ \xf0\x9f\x98\x80");

    /* at most 120 bytes, cut between characters of every length, from every offset */
    for (cut = 0; cut < 4; cut++) {
        static const char *const ch[] = { "x", "Ж", "€", "\xf0\x9f\x98\x80" };
        int k;
        for (k = 0; k < 4; k++) {
            size_t n;
            big[0] = '\0';
            for (i = 0; i < cut; i++) strcat(big, "a");
            for (i = 0; i < 200; i++) strcat(big, ch[k]);
            n = cd_title_clean(buf, CD_TITLE_MAX + 1, big);
            CHECK(n == strlen(buf) && n <= CD_TITLE_MAX && n + strlen(ch[k]) > CD_TITLE_MAX);
            CHECK(valid(buf) && strncmp(buf, big, n) == 0);
        }
    }
    CHECK_EQ_INT(cd_title_clean(small, sizeof small, "abcdef ghi"), 6);          /* no space at the cut */
    CHECK_EQ_STR(small, "abcdef");
    CHECK_EQ_INT(cd_title_clean(small, 1, "abc"), 0);

    /* handler names */
    CHECK(!cd_handler_is_title(""));
    CHECK(!cd_handler_is_title("SoundHandler"));
    CHECK(!cd_handler_is_title("Apple Sound Media Handler"));
    CHECK(!cd_handler_is_title("#Mainconcept MP4 Sound Media Handler"));
    CHECK(!cd_handler_is_title("GPAC ISO Audio Handler"));
    CHECK(!cd_handler_is_title("film.aac#trackID=2:lang=rus@GPAC0.5.1"));
    CHECK(!cd_handler_is_title("Core Media Audio"));
    CHECK(!cd_handler_is_title("ISO Media file produced by Google Inc."));
    CHECK(!cd_handler_is_title("Stereo"));
    CHECK(cd_handler_is_title("Дубляж"));
    CHECK(cd_handler_is_title("Stereo, LostFilm"));

    /* kinds */
    CHECK_EQ_INT(cd_title_kind(""), CD_TK_PLAIN);
    CHECK_EQ_INT(cd_title_kind("MVO LostFilm"), CD_TK_PLAIN);
    CHECK_EQ_INT(cd_title_kind("ДУБЛЯЖ, Мосфильм"), CD_TK_DUB);
    CHECK_EQ_INT(cd_title_kind("Профессиональный (дублированный)"), CD_TK_DUB);
    CHECK_EQ_INT(cd_title_kind("Rus Dub (BD)"), CD_TK_DUB);
    CHECK_EQ_INT(cd_title_kind("Undubbed"), CD_TK_PLAIN);
    CHECK_EQ_INT(cd_title_kind("Комментарии режиссёра"), CD_TK_EXTRA);
    CHECK_EQ_INT(cd_title_kind("КОММЕНТАРИИ (дубляж)"), CD_TK_EXTRA);
    CHECK_EQ_INT(cd_title_kind("Коментар режисера"), CD_TK_EXTRA);
    CHECK_EQ_INT(cd_title_kind("Director's Commentary"), CD_TK_EXTRA);
    CHECK_EQ_INT(cd_title_kind("Тифлокомментарии"), CD_TK_EXTRA);
    CHECK_EQ_INT(cd_title_kind("English Audio Description"), CD_TK_EXTRA);
    CHECK_EQ_INT(cd_title_kind("Комментатор Фамилия"), CD_TK_PLAIN);             /* sport */
    memset(big, 'a', sizeof big - 1); big[sizeof big - 1] = '\0';
    CHECK_EQ_INT(cd_title_kind(big), CD_TK_PLAIN);
    for (i = 0; i < 1022; i += 2) memcpy(big + i, "Ж", 2);
    CHECK_EQ_INT(cd_title_kind(big), CD_TK_PLAIN);                               /* longer than the fold buffer */
    CHECK_EQ_INT(cd_title_kind(big + 1), CD_TK_PLAIN);

    /* languages */
    CHECK_EQ_STR(lang("rus"), "ru");
    CHECK_EQ_STR(lang("RU"), "ru");
    CHECK_EQ_STR(lang("ru-RU"), "ru");
    CHECK_EQ_STR(lang("Russian"), "ru");
    CHECK_EQ_STR(lang("deu"), "de");
    CHECK_EQ_STR(lang("ger"), "de");
    CHECK_EQ_STR(lang("ua"), "uk");
    CHECK_EQ_STR(lang("swe"), "swe");
    CHECK_EQ_STR(lang("und"), "");
    CHECK_EQ_STR(lang(""), "");
    CHECK_EQ_STR(lang(NULL), "");
    CHECK_EQ_STR(lang("r"), "");
    CHECK_EQ_STR(lang("russ"), "");
    CHECK_EQ_STR(lang("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), "");

    /* open.audioLangs */
    CHECK_EQ_INT(langs("[]", w), 0);
    CHECK_EQ_INT(langs("[ \"rus\" , \"en-US\" ]", w), 2);
    CHECK_EQ_STR(w[0].c, "ru"); CHECK_EQ_STR(w[1].c, "en");
    CHECK_EQ_INT(langs("[\"a1\",\"a2\",\"a3\",\"a4\",\"a5\",\"a6\",\"a7\",\"a8\"]", w), 8);
    CHECK_EQ_INT(langs("[\"a1\",\"a2\",\"a3\",\"a4\",\"a5\",\"a6\",\"a7\",\"a8\",\"a9\"]", w), -1);
    CHECK_EQ_INT(langs("[\"\"]", w), -1);
    CHECK_EQ_INT(langs("[\"r\"]", w), -1);
    CHECK_EQ_INT(langs("[\"abcdefghijklmnopq\"]", w), -1);
    CHECK_EQ_INT(langs("[\"r\\u0075\"]", w), -1);
    CHECK_EQ_INT(langs("[1]", w), -1);
    CHECK_EQ_INT(langs("[\"ru\",null]", w), -1);
    CHECK_EQ_INT(langs("[[\"ru\"]]", w), -1);
    CHECK_EQ_INT(langs("[[\"ru\"],{\"a\":1}]", w), -1);

    /* the pick */
    {
        cd_lang ru[2], none[1];
        cd_track a[4], b[3], c[2], d[2], e[2], f[1], g[4], h[2];
        ru[0] = cd_lang_code("ru"); ru[1] = cd_lang_code("en");
        none[0] = cd_lang_code("und");
        a[0] = tk("eng", "", 3); a[1] = tk("rus", "Дубляж", 0); a[2] = tk("rus", "MVO", 3); a[3] = tk("rus", "Дубляж 2.0", 3);
        CHECK_EQ_INT(cd_track_pick(a, 4, ru, 1), 3);             /* the dubbing it can play */
        CHECK_EQ_INT(cd_track_pick(a, 3, ru, 1), 2);             /* the first one it can play */
        CHECK_EQ_INT(cd_track_pick(a, 4, ru + 1, 1), 0);
        CHECK_EQ_INT(cd_track_pick(a, 2, ru, 1), 0);             /* no playable Russian: the first playable */
        CHECK_EQ_INT(cd_track_pick(a, 4, ru, 0), 0);
        b[0] = tk("rus", "Комментарии", 3); b[1] = tk("ukr", "", 3); b[2] = tk("eng", "", 3);
        CHECK_EQ_INT(cd_track_pick(b, 3, ru, 1), 1);             /* never the commentary */
        CHECK_EQ_INT(cd_track_pick(b, 3, ru, 2), 2);             /* the second language before any */
        c[0] = tk("eng", "", 0); c[1] = tk("eng", "Commentary", 3);
        CHECK_EQ_INT(cd_track_pick(c, 2, ru, 2), -1);            /* not even when nothing else plays */
        CHECK_EQ_INT(cd_track_pick(c + 1, 1, ru, 2), 0);         /* the file has nothing else */
        d[0] = tk("und", "", 3); d[1] = tk("", "Дубляж", 3);
        CHECK_EQ_INT(cd_track_pick(d, 2, ru, 1), 0);             /* no tags: no guess */
        CHECK_EQ_INT(cd_track_pick(d, 2, none, 1), 0);
        e[0] = tk("rus", "", 1); e[1] = tk("eng", "", 3);
        CHECK_EQ_INT(cd_track_pick(e, 2, ru, 1), 1);             /* a configuration the player refuses */
        CHECK_EQ_INT(cd_track_pick(e, 1, ru, 1), 0);
        f[0] = tk("rus", "", 0);
        CHECK_EQ_INT(cd_track_pick(f, 1, ru, 1), -1);
        CHECK_EQ_INT(cd_track_pick(f, 0, ru, 1), -1);
        /* 0.1.6: tracks turned into AAC (playable 2) */
        g[0] = tk("eng", "", 3); g[1] = tk("rus", "", 2); g[2] = tk("rus", "", 3); g[3] = tk("rus", "Дубляж", 2);
        CHECK_EQ_INT(cd_track_pick(g, 2, ru, 1), 1);             /* a Russian AC-3 beats an English AAC */
        CHECK_EQ_INT(cd_track_pick(g, 3, ru, 1), 2);             /* AAC first within the same language and kind */
        CHECK_EQ_INT(cd_track_pick(g, 4, ru, 1), 3);             /* a dubbing first, whatever its codec */
        CHECK_EQ_INT(cd_track_pick(g, 4, ru + 1, 1), 0);
        CHECK_EQ_INT(cd_track_pick(g + 1, 3, ru + 1, 1), 1);      /* no English: the first AAC of any language */
        g[2] = tk("rus", "Дубляж", 3);
        CHECK_EQ_INT(cd_track_pick(g, 4, ru, 1), 2);             /* two dubbings: the AAC one */
        h[0] = tk("eng", "", 2); h[1] = tk("ger", "", 2);
        CHECK_EQ_INT(cd_track_pick(h, 2, ru, 1), 0);             /* nothing in AAC: the first one turned into AAC */
        CHECK_EQ_INT(cd_track_pick(h, 2, ru, 0), 0);
        h[0] = tk("eng", "", 1);
        CHECK_EQ_INT(cd_track_pick(h, 2, ru, 1), 1);             /* a refused AAC configuration comes last */
    }
    DONE("test_tracks");
}
