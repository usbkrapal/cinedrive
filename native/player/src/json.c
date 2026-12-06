/* SPDX-License-Identifier: MIT */
#include "json.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    const unsigned char *p, *end;
    const char *err;
} jp;

static void skip_ws(jp *j)
{
    while (j->p < j->end && (*j->p == ' ' || *j->p == '\t' || *j->p == '\r' || *j->p == '\n')) j->p++;
}

static int fail(jp *j, const char *why)
{
    if (!j->err) j->err = why;
    return -1;
}

/* Appends code point cp as UTF-8 to out (if out != NULL). */
static size_t put_utf8(char *out, unsigned cp)
{
    if (cp < 0x80) { if (out) out[0] = (char)cp; return 1; }
    if (cp < 0x800) {
        if (out) { out[0] = (char)(0xC0 | (cp >> 6)); out[1] = (char)(0x80 | (cp & 0x3F)); }
        return 2;
    }
    if (cp < 0x10000) {
        if (out) {
            out[0] = (char)(0xE0 | (cp >> 12)); out[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
            out[2] = (char)(0x80 | (cp & 0x3F));
        }
        return 3;
    }
    if (out) {
        out[0] = (char)(0xF0 | (cp >> 18)); out[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
        out[2] = (char)(0x80 | ((cp >> 6) & 0x3F)); out[3] = (char)(0x80 | (cp & 0x3F));
    }
    return 4;
}

/* Length of one strict UTF-8 sequence at p (no overlongs, no surrogates, <= U+10FFFF), or 0. */
static size_t utf8_len(const unsigned char *p, const unsigned char *end)
{
    unsigned c = p[0];
    if (c < 0x80) return 1;
    if (c >= 0xC2 && c <= 0xDF) {
        if (end - p < 2 || (p[1] & 0xC0) != 0x80) return 0;
        return 2;
    }
    if (c >= 0xE0 && c <= 0xEF) {
        if (end - p < 3 || (p[1] & 0xC0) != 0x80 || (p[2] & 0xC0) != 0x80) return 0;
        if (c == 0xE0 && p[1] < 0xA0) return 0;          /* overlong */
        if (c == 0xED && p[1] >= 0xA0) return 0;         /* surrogate */
        return 3;
    }
    if (c >= 0xF0 && c <= 0xF4) {
        if (end - p < 4 || (p[1] & 0xC0) != 0x80 || (p[2] & 0xC0) != 0x80 || (p[3] & 0xC0) != 0x80) return 0;
        if (c == 0xF0 && p[1] < 0x90) return 0;          /* overlong */
        if (c == 0xF4 && p[1] >= 0x90) return 0;         /* > U+10FFFF */
        return 4;
    }
    return 0;
}

static int hex4(jp *j, unsigned *out)
{
    unsigned v = 0;
    int k;
    if (j->end - j->p < 4) return fail(j, "syntax");
    for (k = 0; k < 4; k++) {
        unsigned c = *j->p++;
        v <<= 4;
        if (c >= '0' && c <= '9') v |= c - '0';
        else if (c >= 'a' && c <= 'f') v |= c - 'a' + 10;
        else if (c >= 'A' && c <= 'F') v |= c - 'A' + 10;
        else return fail(j, "syntax");
    }
    *out = v;
    return 0;
}

/* Parses a string at j->p (opening quote). Writes decoded bytes to out (may be NULL), max outcap
 * bytes (excluding NUL). Returns decoded length or -1. */
static long parse_string(jp *j, char *out, size_t outcap, const char *toolong)
{
    size_t n = 0;
    if (j->p >= j->end || *j->p != '"') return fail(j, "syntax");
    j->p++;
    for (;;) {
        unsigned c;
        size_t add;
        char tmp[4];
        if (j->p >= j->end) return fail(j, "syntax");
        c = *j->p;
        if (c == '"') { j->p++; break; }
        if (c < 0x20) return fail(j, "syntax");
        if (c == '\\') {
            unsigned cp;
            j->p++;
            if (j->p >= j->end) return fail(j, "syntax");
            c = *j->p++;
            switch (c) {
            case '"': cp = '"'; break;
            case '\\': cp = '\\'; break;
            case '/': cp = '/'; break;
            case 'b': cp = '\b'; break;
            case 'f': cp = '\f'; break;
            case 'n': cp = '\n'; break;
            case 'r': cp = '\r'; break;
            case 't': cp = '\t'; break;
            case 'u':
                if (hex4(j, &cp)) return -1;
                if (cp >= 0xD800 && cp <= 0xDBFF) {
                    unsigned lo;
                    if (j->end - j->p < 6 || j->p[0] != '\\' || j->p[1] != 'u') return fail(j, "utf8");
                    j->p += 2;
                    if (hex4(j, &lo)) return -1;
                    if (lo < 0xDC00 || lo > 0xDFFF) return fail(j, "utf8");
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
                    return fail(j, "utf8");
                }
                if (cp == 0) return fail(j, "nul_in_string");
                break;
            default:
                return fail(j, "syntax");
            }
            add = put_utf8(tmp, cp);
        } else {
            add = utf8_len(j->p, j->end);
            if (!add) return fail(j, "utf8");
            memcpy(tmp, j->p, add);
            j->p += add;
        }
        if (n + add > outcap) return fail(j, toolong);
        if (out) memcpy(out + n, tmp, add);
        n += add;
    }
    if (out) out[n] = '\0';
    return (long)n;
}

static int parse_number(jp *j, cd_jmember *m)
{
    const unsigned char *s = j->p;
    char tmp[64];
    size_t len;
    int frac = 0;
    if (j->p < j->end && *j->p == '-') j->p++;
    if (j->p >= j->end) return fail(j, "syntax");
    if (*j->p == '0') j->p++;
    else if (*j->p >= '1' && *j->p <= '9') { while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++; }
    else return fail(j, "syntax");
    if (j->p < j->end && *j->p == '.') {
        frac = 1; j->p++;
        if (j->p >= j->end || *j->p < '0' || *j->p > '9') return fail(j, "syntax");
        while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++;
    }
    if (j->p < j->end && (*j->p == 'e' || *j->p == 'E')) {
        frac = 1; j->p++;
        if (j->p < j->end && (*j->p == '+' || *j->p == '-')) j->p++;
        if (j->p >= j->end || *j->p < '0' || *j->p > '9') return fail(j, "syntax");
        while (j->p < j->end && *j->p >= '0' && *j->p <= '9') j->p++;
    }
    len = (size_t)(j->p - s);
    if (len >= sizeof tmp) return fail(j, "syntax");
    memcpy(tmp, s, len);
    tmp[len] = '\0';
    if (m) {
        m->type = CD_J_NUM;
        m->num = strtod(tmp, NULL);
        m->is_int = !frac && isfinite(m->num) && fabs(m->num) <= 9007199254740992.0;
        m->i = m->is_int ? strtoll(tmp, NULL, 10) : 0;
    }
    return 0;
}

static int match_lit(jp *j, const char *lit)
{
    size_t n = strlen(lit);
    if ((size_t)(j->end - j->p) < n || memcmp(j->p, lit, n) != 0) return fail(j, "syntax");
    j->p += n;
    return 0;
}

static int parse_value(jp *j, int depth, cd_jmember *m, cd_jobj *o);

static int parse_container(jp *j, int depth, int is_obj)
{
    char close = is_obj ? '}' : ']';
    if (depth > CD_JSON_MAX_DEPTH) return fail(j, "depth");
    j->p++;
    skip_ws(j);
    if (j->p < j->end && *j->p == close) { j->p++; return 0; }
    for (;;) {
        skip_ws(j);
        if (is_obj) {
            if (parse_string(j, NULL, CD_JSON_MAX_LINE, "too_long") < 0) return -1;
            skip_ws(j);
            if (j->p >= j->end || *j->p != ':') return fail(j, "syntax");
            j->p++;
            skip_ws(j);
        }
        if (parse_value(j, depth, NULL, NULL)) return -1;
        skip_ws(j);
        if (j->p >= j->end) return fail(j, "syntax");
        if (*j->p == ',') { j->p++; continue; }
        if (*j->p == close) { j->p++; return 0; }
        return fail(j, "syntax");
    }
}

static int parse_value(jp *j, int depth, cd_jmember *m, cd_jobj *o)
{
    if (j->p >= j->end) return fail(j, "syntax");
    switch (*j->p) {
    case '{':
    case '[': {
        const unsigned char *start = j->p;
        int is_obj = *j->p == '{', r;
        if (m) m->type = is_obj ? CD_J_OBJ : CD_J_ARR;
        r = parse_container(j, depth + 1, is_obj);
        if (m && r == 0) { m->raw = (const char *)start; m->rawlen = (size_t)(j->p - start); }
        return r;
    }
    case '"': {
        long n;
        if (!m) return parse_string(j, NULL, CD_JSON_MAX_LINE, "too_long") < 0 ? -1 : 0;
        n = parse_string(j, o->strbuf + o->sused, sizeof o->strbuf - o->sused - 1, "too_long");
        if (n < 0) return -1;
        m->type = CD_J_STR;
        m->str = o->strbuf + o->sused;
        m->slen = (size_t)n;
        o->sused += (size_t)n + 1;
        return 0;
    }
    case 't':
        if (m) { m->type = CD_J_BOOL; m->b = 1; }
        return match_lit(j, "true");
    case 'f':
        if (m) { m->type = CD_J_BOOL; m->b = 0; }
        return match_lit(j, "false");
    case 'n':
        if (m) m->type = CD_J_NULL;
        return match_lit(j, "null");
    default:
        return parse_number(j, m);
    }
}

int cd_json_parse_object(const char *s, size_t len, cd_jobj *o, const char **err)
{
    jp j;
    o->n = 0;
    o->sused = 0;
    j.p = (const unsigned char *)s;
    j.end = j.p + len;
    j.err = NULL;
    if (len > CD_JSON_MAX_LINE) { *err = "too_long"; return -1; }
    skip_ws(&j);
    if (j.p >= j.end || *j.p != '{') { *err = "syntax"; return -1; }
    j.p++;
    skip_ws(&j);
    if (j.p < j.end && *j.p == '}') {
        j.p++;
    } else {
        for (;;) {
            cd_jmember *m;
            char key[CD_JSON_MAX_KEY + 1];
            int k;
            skip_ws(&j);
            if (parse_string(&j, key, CD_JSON_MAX_KEY, "key_too_long") < 0) goto bad;
            for (k = 0; k < o->n; k++)
                if (strcmp(o->m[k].key, key) == 0) { fail(&j, "duplicate_key"); goto bad; }
            if (o->n >= CD_JSON_MAX_MEMBERS) { fail(&j, "too_many_members"); goto bad; }
            m = &o->m[o->n];
            memset(m, 0, sizeof *m);
            memcpy(m->key, key, strlen(key) + 1);
            skip_ws(&j);
            if (j.p >= j.end || *j.p != ':') { fail(&j, "syntax"); goto bad; }
            j.p++;
            skip_ws(&j);
            if (parse_value(&j, 1, m, o)) goto bad;
            o->n++;
            skip_ws(&j);
            if (j.p >= j.end) { fail(&j, "syntax"); goto bad; }
            if (*j.p == ',') { j.p++; continue; }
            if (*j.p == '}') { j.p++; break; }
            fail(&j, "syntax");
            goto bad;
        }
    }
    skip_ws(&j);
    if (j.p != j.end) { *err = "syntax"; return -1; }
    return 0;
bad:
    *err = j.err ? j.err : "syntax";
    return -1;
}

const cd_jmember *cd_json_get(const cd_jobj *o, const char *key)
{
    int k;
    for (k = 0; k < o->n; k++)
        if (strcmp(o->m[k].key, key) == 0) return &o->m[k];
    return NULL;
}

/* ---------------------------------------------------------------------------------------------- */

void cd_jw_append(cd_jw *w, const char *raw)
{
    size_t n = strlen(raw);
    if (w->overflow || w->len + n + 1 > w->cap) { w->overflow = 1; return; }
    memcpy(w->buf + w->len, raw, n);
    w->len += n;
    w->buf[w->len] = '\0';
}

void cd_jw_append_quoted(cd_jw *w, const char *val)
{
    const unsigned char *p = (const unsigned char *)(val ? val : "");
    const unsigned char *end = p + strlen((const char *)p);
    cd_jw_append(w, "\"");
    while (p < end && !w->overflow) {
        char tmp[8];
        unsigned c = *p;
        if (c == '"') { cd_jw_append(w, "\\\""); p++; }
        else if (c == '\\') { cd_jw_append(w, "\\\\"); p++; }
        else if (c < 0x20 || c == 0x7F) { snprintf(tmp, sizeof tmp, "\\u%04x", c); cd_jw_append(w, tmp); p++; }
        else {
            size_t n = utf8_len(p, end);
            if (!n) { cd_jw_append(w, "?"); p++; continue; }
            memcpy(tmp, p, n);
            tmp[n] = '\0';
            cd_jw_append(w, tmp);
            p += n;
        }
    }
    cd_jw_append(w, "\"");
}

void cd_jw_begin(cd_jw *w, char *buf, size_t cap)
{
    w->buf = buf;
    w->cap = cap;
    w->len = 0;
    w->first = 1;
    w->overflow = 0;
    cd_jw_append(w, "{");
}

static void key(cd_jw *w, const char *k)
{
    if (!w->first) cd_jw_append(w, ",");
    w->first = 0;
    cd_jw_append_quoted(w, k);
    cd_jw_append(w, ":");
}

void cd_jw_str(cd_jw *w, const char *k, const char *val) { key(w, k); cd_jw_append_quoted(w, val); }

void cd_jw_int(cd_jw *w, const char *k, long long val)
{
    char tmp[32];
    snprintf(tmp, sizeof tmp, "%lld", val);
    key(w, k);
    cd_jw_append(w, tmp);
}

void cd_jw_num(cd_jw *w, const char *k, double val)
{
    char tmp[64];
    if (!isfinite(val)) val = 0;
    snprintf(tmp, sizeof tmp, "%.3f", val);
    key(w, k);
    cd_jw_append(w, tmp);
}

void cd_jw_bool(cd_jw *w, const char *k, int val) { key(w, k); cd_jw_append(w, val ? "true" : "false"); }
void cd_jw_null(cd_jw *w, const char *k) { key(w, k); cd_jw_append(w, "null"); }
void cd_jw_raw(cd_jw *w, const char *k, const char *json) { key(w, k); cd_jw_append(w, json); }

long cd_jw_end(cd_jw *w)
{
    cd_jw_append(w, "}\n");
    return w->overflow ? -1 : (long)w->len;
}
