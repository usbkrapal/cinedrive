/* SPDX-License-Identifier: MIT */
/* Names and choice of audio tracks (docs/PLAYER.md §4.3). Pure: container metadata comes in as strings. */
#ifndef CD_TRACKS_H
#define CD_TRACKS_H

#include <stddef.h>

#define CD_TITLE_MAX 120    /* bytes of a track title in `info` */
#define CD_LANGS_MAX 8      /* entries of open.audioLangs */
#define CD_TRACKS_MAX 64    /* audio tracks looked at; also the limit of the UI contract */

/* Copies src as valid UTF-8 of at most cap - 1 bytes, cut between characters: control and invisible
 * formatting characters and invalid bytes are dropped, runs of white space become one space, no space at
 * the ends. Returns the length (0: no title). */
size_t cd_title_clean(char *dst, size_t cap, const char *src);

/* An MP4 handler name (cleaned) that says something about the track, not "SoundHandler" and the like. */
int cd_handler_is_title(const char *name);

typedef enum { CD_TK_PLAIN = 0, CD_TK_DUB, CD_TK_EXTRA } cd_track_kind;
/* By the cleaned title: EXTRA commentary or audio description, DUB a full dubbing, else PLAIN. */
cd_track_kind cd_title_kind(const char *title);

/* One short code per language: "rus", "Russian", "ru-RU" -> "ru". Other two- and three-letter codes stay as
 * they are (lower case); no language ("und", "", ...) -> "". */
typedef struct { char c[4]; } cd_lang;
cd_lang cd_lang_code(const char *tag);

/* The text of a JSON array (already checked by json.c) of at most CD_LANGS_MAX language codes, 2..16 of
 * [A-Za-z0-9_-] each. Returns the number of entries or -1. */
int cd_langs_parse(const char *raw, size_t len, cd_lang out[CD_LANGS_MAX]);

typedef struct {
    cd_lang lang;
    cd_track_kind kind;
    int playable;           /* 0 no, 1 right codec but a configuration that will be refused, 2 yes */
} cd_track;

/* The track to open when the user named none: for each wanted language in turn the first playable dubbing,
 * else the first playable track; without a match the first playable track of any language. EXTRA tracks are
 * never picked, unless the file has nothing else. Returns the place in t, or -1. */
int cd_track_pick(const cd_track *t, int n, const cd_lang *want, int nwant);

#endif
