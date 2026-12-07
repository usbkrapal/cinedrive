/* SPDX-License-Identifier: MIT */
/* Small bounded JSON reader/writer for the control socket (ARCHITECTURE §4.2):
 * strict UTF-8, depth <= 8, one top-level object per line, members <= 32, keys <= 63 bytes.
 * Nested objects/arrays are validated; only their type and raw text span are kept. No allocation. */
#ifndef CD_JSON_H
#define CD_JSON_H

#include <stddef.h>

#define CD_JSON_MAX_LINE    65536
#define CD_JSON_MAX_DEPTH   8
#define CD_JSON_MAX_MEMBERS 32
#define CD_JSON_MAX_KEY     63

typedef enum { CD_J_NONE = 0, CD_J_NULL, CD_J_BOOL, CD_J_NUM, CD_J_STR, CD_J_OBJ, CD_J_ARR } cd_jtype;

typedef struct {
    char key[CD_JSON_MAX_KEY + 1];
    cd_jtype type;
    int b;              /* CD_J_BOOL */
    double num;         /* CD_J_NUM */
    int is_int;         /* CD_J_NUM without fraction/exponent and |n| <= 2^53 */
    long long i;        /* valid when is_int */
    const char *str;    /* CD_J_STR: NUL-terminated, valid UTF-8, no NUL inside */
    size_t slen;
    const char *raw;    /* CD_J_OBJ / CD_J_ARR: the value's text inside the parsed input (not
                         * NUL-terminated, valid while the input is); parse it again for members */
    size_t rawlen;
} cd_jmember;

typedef struct {
    cd_jmember m[CD_JSON_MAX_MEMBERS];
    int n;
    char strbuf[CD_JSON_MAX_LINE + CD_JSON_MAX_MEMBERS];
    size_t sused;
} cd_jobj;

/* Length of one strict UTF-8 sequence at p < end (no overlongs, no surrogates, <= U+10FFFF), or 0. */
size_t cd_utf8_len(const unsigned char *p, const unsigned char *end);

/* Parses exactly one JSON object (surrounding whitespace allowed). Returns 0 or -1 with *err set
 * to a static reason ("syntax", "depth", "utf8", "too_many_members", "key_too_long",
 * "duplicate_key", "too_long", "nul_in_string"). */
int cd_json_parse_object(const char *s, size_t len, cd_jobj *out, const char **err);
const cd_jmember *cd_json_get(const cd_jobj *o, const char *key);

/* Writer: builds one object into a caller buffer. On overflow, `overflow` is set and the result
 * must not be sent. */
typedef struct {
    char *buf;
    size_t cap, len;
    int first;
    int overflow;
} cd_jw;

void cd_jw_begin(cd_jw *w, char *buf, size_t cap);
void cd_jw_str(cd_jw *w, const char *key, const char *val);   /* invalid UTF-8 bytes become '?' */
void cd_jw_int(cd_jw *w, const char *key, long long val);
void cd_jw_num(cd_jw *w, const char *key, double val);
void cd_jw_bool(cd_jw *w, const char *key, int val);
void cd_jw_null(cd_jw *w, const char *key);
void cd_jw_raw(cd_jw *w, const char *key, const char *json);  /* json must already be valid */
/* Appends a JSON string literal (with quotes, escaped) to buf; used for nested builders. */
void cd_jw_append_quoted(cd_jw *w, const char *val);
void cd_jw_append(cd_jw *w, const char *raw);
/* Closes the object and appends '\n'. Returns the length, or -1 on overflow. */
long cd_jw_end(cd_jw *w);

#endif
