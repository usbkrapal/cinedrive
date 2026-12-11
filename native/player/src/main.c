/* SPDX-License-Identifier: MIT */
/* cinedrive-playerd: two control sockets (JSON lines) + one playback session (player.c).
 *   player.sock      UI (app uid):  hello, open {session}, play, pause, seek, video, clock, audioOut, carCard, ...
 *   player-ctl.sock  Core (its uid): hello, session.open {session, url, auth?}, session.revoke, status
 * The stream URL and the TorrServer credentials arrive only on player-ctl.sock and live in memory
 * (ARCHITECTURE §5.3, docs/PLAYER_CLIENT.md, ADR-0023). See docs/PLAYER.md. */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <libavutil/log.h>

#include "atrans.h"
#include "dns.h"
#include "http.h"
#include "id3tag.h"
#include "json.h"
#include "log.h"
#include "pcm.h"
#include "player.h"
#include "vdec.h"

#ifndef CD_VERSION
#define CD_VERSION "0.1.0-dev"
#endif
#define CD_PROTO 1
#define RING 256
#define OUT_MAX (1024 * 1024)
#define MAX_SESSIONS 64
#define SESSION_TTL_DEFAULT 60000
#define MAX_ABANDONED 2      /* abandoned players still stuck: then the process restarts */
#define EXIT_ABANDONED 3     /* exit code of that restart (supervisor log) */

typedef struct {
    pthread_mutex_t mu;
    char *ev[RING];
    int coal[RING];
    int head, n;
    unsigned long dropped;
    int wake[2];
} ring_t;

static ring_t g_ring;
static volatile sig_atomic_t g_quit;

static void on_signal(int sig) { (void)sig; g_quit = 1; }

static void ring_drop_at(ring_t *r, int k) /* k: logical index */
{
    int i;
    free(r->ev[(r->head + k) % RING]);
    for (i = k; i < r->n - 1; i++) {
        r->ev[(r->head + i) % RING] = r->ev[(r->head + i + 1) % RING];
        r->coal[(r->head + i) % RING] = r->coal[(r->head + i + 1) % RING];
    }
    r->n--;
    r->dropped++;
}

/* Player event sink (any thread). Bounded: 256 events. Coalescable events (`time`, `progress`: the
 * value is the kind) are coalesced, newest wins (ARCHITECTURE §4.1): a new one replaces any queued
 * one of the same kind. When full, a non-coalescable event pushes out a queued coalescable one
 * first, else the oldest event. */
static void emit_cb(void *ud, const char *line, int coalescable)
{
    ring_t *r = ud;
    char *copy;
    int k;
    pthread_mutex_lock(&r->mu);
    if (coalescable) {
        for (k = 0; k < r->n; k++)
            if (r->coal[(r->head + k) % RING] == coalescable) { ring_drop_at(r, k); k--; }
    }
    if (r->n == RING) {
        if (coalescable) { r->dropped++; pthread_mutex_unlock(&r->mu); return; } /* only important events queued */
        for (k = 0; k < r->n && !r->coal[(r->head + k) % RING]; k++) {}
        ring_drop_at(r, k < r->n ? k : 0);
    }
    copy = strdup(line);
    if (copy) {
        int at = (r->head + r->n) % RING;
        r->ev[at] = copy;
        r->coal[at] = coalescable;
        r->n++;
    }
    pthread_mutex_unlock(&r->mu);
    if (write(r->wake[1], "x", 1) < 0) { /* pipe full: the loop is already awake */ }
}

/* ------------------------------------------------------------------------------------------ */
/* connections                                                                                  */

enum { K_UI = 0, K_CTL = 1 };

typedef struct {
    int kind;
    int lfd, cfd;
    uid_t peer_uid;
    int hello;
    int closing;              /* 1 close after flushing, 2 drop now */
    char in[CD_JSON_MAX_LINE + 2];
    size_t inlen;
    char *out;
    size_t outlen;
    unsigned long long seq;
} conn_t;

typedef struct {
    int live, used;
    char tok[33];
    char url[2049];
    char user[129], pass[257];
    int has_auth;
    int64_t expires;
    uint8_t *tag;             /* audioTag, checked (id3tag.h); NULL none */
    size_t taglen;
} sess_t;

typedef struct {
    conn_t ui, ctl;
    int card_ok;              /* cap car_card: the silent AAC frame can be made */
    int64_t orphan_since;
    long orphan_ms;
    int allow_local;
    cd_player *p;
    cd_config cfg;            /* for a fresh player after a wedged stop */
    cd_caps caps;
    sess_t sess[MAX_SESSIONS];
} app_t;

static app_t g_app; /* large (sessions, line buffers): static */

/* A stop whose session threads did not end in time leaves a wedged player (player.h): it already
 * told the UI "Idle"; swap in a fresh one so commands and sessions keep working. Every abandoned
 * player that never ends keeps threads, fds and decoder memory, so at MAX_ABANDONED the process exits
 * and the supervisor starts a clean one. _exit: exit handlers could wait for the stuck threads. */
static void replace_if_wedged(app_t *a)
{
    cd_player *np;
    if (!cd_player_wedged(a->p)) return;
    if (cd_player_abandoned() >= MAX_ABANDONED) {
        cd_log("player: %d abandoned sessions still stuck: exiting for a clean restart", cd_player_abandoned());
        _exit(EXIT_ABANDONED);
    }
    np = cd_player_new(&a->cfg, emit_cb, &g_ring);
    if (!np) { cd_log("player: cannot create a fresh player (out of memory)"); return; }
    cd_player_release(a->p);
    a->p = np;
    cd_log("player: fresh player in place of the abandoned one");
}

static void out_append(conn_t *c, const char *line)
{
    size_t n = strlen(line);
    char *with_seq;
    if (c->cfd < 0) return;
    /* Insert "seq" right after the opening brace. */
    with_seq = malloc(n + 32);
    if (!with_seq) return;
    {
        int k = snprintf(with_seq, 32, "{\"seq\":%llu%s", ++c->seq, line[1] == '}' ? "" : ",");
        memcpy(with_seq + k, line + 1, n); /* includes the NUL */
        n = strlen(with_seq);
    }
    if (c->outlen + n > OUT_MAX) {
        cd_log("ctl: client too slow, closing");
        free(with_seq);
        c->closing = 2; /* drop now */
        return;
    }
    {
        char *grown = realloc(c->out, c->outlen + n);
        if (!grown) {
            cd_log("ctl: out of memory, closing client");
            free(with_seq);
            c->closing = 2;
            return;
        }
        c->out = grown;
    }
    memcpy(c->out + c->outlen, with_seq, n);
    c->outlen += n;
    free(with_seq);
}

static void reply(conn_t *c, const cd_jmember *id, const char *err, const char *detail, const char *data)
{
    char buf[12288];
    cd_jw w;
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "reply");
    if (id) cd_jw_int(&w, "id", id->i); else cd_jw_null(&w, "id");
    cd_jw_bool(&w, "ok", err == NULL);
    if (err) cd_jw_str(&w, "err", err);
    if (detail) cd_jw_str(&w, "detail", detail);
    if (data) cd_jw_raw(&w, "data", data);
    if (cd_jw_end(&w) > 0) out_append(c, buf);
}

static void close_conn(app_t *a, conn_t *c, const char *why)
{
    if (c->cfd < 0) return;
    cd_log("%s: client closed (%s)", c->kind == K_UI ? "ui" : "ctl", why);
    close(c->cfd);
    c->cfd = -1;
    c->hello = 0;
    c->closing = 0;
    cd_wipe(c->in, c->inlen); /* may hold a URL or credentials (ctl) */
    c->inlen = 0;
    c->outlen = 0;
    if (c->kind == K_UI) {
        /* Fail-safe (ARCHITECTURE §7.7): video off, pause, keep the session for a while. */
        char d[96];
        const char *det;
        cd_player_video(a->p, 0);
        cd_player_pause(a->p);
        cd_player_audio_out(a->p, 0, NULL, d, sizeof d, &det); /* 0.1.7: PCM gate off (a no-op outside a pcm session) */
        a->orphan_since = cd_now_ms();
    }
}

/* --- field validation helpers ------------------------------------------------------------ */

static int want_int(const cd_jobj *o, const char *k, long long lo, long long hi, int required, long long *out)
{
    const cd_jmember *m = cd_json_get(o, k);
    if (!m) return required ? -1 : 0;
    if (m->type != CD_J_NUM || !m->is_int || m->i < lo || m->i > hi) return -1;
    *out = m->i;
    return 1;
}

static int want_bool(const cd_jobj *o, const char *k, int required, int *out)
{
    const cd_jmember *m = cd_json_get(o, k);
    if (!m) return required ? -1 : 0;
    if (m->type != CD_J_BOOL) return -1;
    *out = m->b;
    return 1;
}

/* String of minlen..maxlen bytes. */
static int want_strn(const cd_jobj *o, const char *k, size_t minlen, size_t maxlen, int required, const char **out)
{
    const cd_jmember *m = cd_json_get(o, k);
    if (!m) return required ? -1 : 0;
    if (m->type != CD_J_STR || m->slen < minlen || m->slen > maxlen) return -1;
    *out = m->str;
    return 1;
}

static int want_str(const cd_jobj *o, const char *k, size_t maxlen, int required, const char **out)
{
    return want_strn(o, k, 1, maxlen, required, out);
}

static int is_token(const char *s)
{
    int i;
    for (i = 0; i < 32; i++)
        if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return 0;
    return s[32] == '\0';
}

#define MAX_MS 864000000LL /* 10 days */

static cd_jobj g_obj; /* large: keep off the stack */
static cd_jobj g_sub; /* nested object (session.open auth) */

/* --- sessions (control thread only) --------------------------------------------------------- */

static void sess_clear(sess_t *s)
{
    free(s->tag);
    cd_wipe(s, sizeof *s);
}

static void sess_purge(app_t *a)
{
    int i;
    int64_t now = cd_now_ms();
    for (i = 0; i < MAX_SESSIONS; i++)
        if (a->sess[i].live && (a->sess[i].used || a->sess[i].expires <= now)) sess_clear(&a->sess[i]);
}

static int sess_count(app_t *a)
{
    int i, n = 0;
    sess_purge(a);
    for (i = 0; i < MAX_SESSIONS; i++) n += a->sess[i].live;
    return n;
}

static sess_t *sess_find(app_t *a, const char *tok)
{
    int i;
    sess_purge(a);
    for (i = 0; i < MAX_SESSIONS; i++)
        if (a->sess[i].live && strcmp(a->sess[i].tok, tok) == 0) return &a->sess[i];
    return NULL;
}

/* --- hello / caps -------------------------------------------------------------------------- */

static void caps_json(const app_t *a, char *buf, size_t cap)
{
    cd_caps now;
    const cd_caps *k = &now;
    int hw;
    cd_vdec_caps_now(&a->caps, &now); /* software only once hardware was disabled */
    hw = k->hw_ok && (k->h264 == CD_DEC_HW || k->hevc == CD_DEC_HW);
    /* hw.openTimeouts: hardware probes/opens that hit the 10 s watchdog in this process (> 0: software only) */
    snprintf(buf, cap,
             "\"caps\":[\"sw\",\"mp_audio\",\"sessions\",\"audio_cut\",\"audio_langs\",\"audio_tag\"%s%s%s%s%s%s],"
             "\"codecs\":{\"h264\":\"%s\",\"hevc\":\"%s\"},"
             "\"hw\":{\"ok\":%s,\"reason\":\"%s\",\"api\":\"%d.%d\",\"openTimeouts\":%d}",
             cd_at_codec_ok(AV_CODEC_ID_AC3) ? ",\"audio_transcode\"" : "", /* §4.3a: info.audio[].playable says which */
             cd_player_quiet_ok() ? ",\"audio_quiet\"" : "",                  /* §4.3: audioCut quietFromMs/quietToMs/holeMs */
             cd_pcm_usable(NULL) ? ",\"pcm_out\"" : "",                         /* 0.1.7 §4.3b: libasound loaded, PCM not off */
             a->card_ok ? ",\"car_card\"" : "",                                 /* 0.1.7: carCard */
             hw ? ",\"msdk\"" : "", k->hevc != CD_DEC_NONE ? ",\"hevc\"" : "",
             cd_dec_kind_name(k->h264), cd_dec_kind_name(k->hevc), k->hw_ok ? "true" : "false",
             k->hw_reason, k->api_major, k->api_minor, cd_vdec_hw_timeouts());
}

/* hello's `pcm` member (PLAYER_CLIENT.md §2.0). */
static void pcm_json(const app_t *a, char *buf, size_t cap)
{
    const char *why = NULL;
    int ok = cd_pcm_usable(&why);
    char gid[24];
    if (a->cfg.smartx_gid >= 0) snprintf(gid, sizeof gid, "%ld", a->cfg.smartx_gid);
    else snprintf(gid, sizeof gid, "null");
    snprintf(buf, cap, "\"pcm\":{\"ok\":%s,\"reason\":%s%s%s,\"routes\":[\"media_sink\",\"carlife\"],\"smartxGid\":%s}",
             ok ? "true" : "false", ok ? "" : "\"", ok ? "null" : why, ok ? "" : "\"", gid);
}

static int handle_hello(app_t *a, conn_t *c, const cd_jobj *o, const cd_jmember *id)
{
    long long proto = 0;
    char buf[1280], caps[600], pcm[200];
    if (want_int(o, "proto", 0, 1000, 1, &proto) < 0) { reply(c, id, "bad_request", "proto", NULL); return 0; }
    if (proto != CD_PROTO) {
        out_append(c, "{\"ev\":\"error\",\"code\":\"proto\",\"retriable\":false}\n");
        c->closing = 1;
        return 0;
    }
    c->hello = 1;
    if (c->kind == K_UI) a->orphan_since = 0;
    caps_json(a, caps, sizeof caps);
    pcm_json(a, pcm, sizeof pcm);
    snprintf(buf, sizeof buf, "{\"ev\":\"hello\",\"proto\":%d,\"version\":\"%s\",%s,%s}\n", CD_PROTO, CD_VERSION, caps, pcm);
    out_append(c, buf);
    reply(c, id, NULL, NULL, NULL);
    return 1;
}

/* --- player-ctl.sock (Core) ---------------------------------------------------------------- */

static void ctl_session_open(app_t *a, conn_t *c, const cd_jobj *o, const cd_jmember *id)
{
    const char *tok = NULL, *url = NULL, *s = NULL, *why = NULL, *user = NULL, *pass = NULL;
    const cd_jmember *au;
    long long ttl = SESSION_TTL_DEFAULT;
    sess_t *e;
    int i, taglen = 0;
    uint8_t *tag = NULL;
    static cd_http probe; /* URL check only (large buffer: static) */
    if (want_strn(o, "session", 32, 32, 1, &tok) < 0 || !is_token(tok)) { reply(c, id, "bad_request", "session", NULL); return; }
    if (want_str(o, "url", 2048, 1, &url) < 0) { reply(c, id, "bad_request", "url", NULL); return; }
    if (want_str(o, "title", 512, 0, &s) < 0) { reply(c, id, "bad_request", "title", NULL); return; }
    if (want_int(o, "ttlMs", 1000, 600000, 0, &ttl) < 0) { reply(c, id, "bad_request", "ttlMs", NULL); return; }
    s = NULL;
    if (want_str(o, "audioTag", CD_ID3_B64_MAX, 0, &s) < 0
        || (s && (!(tag = malloc(CD_ID3_MAX)) || (taglen = cd_id3_from_b64(s, strlen(s), tag, CD_ID3_MAX)) < 0))) {
        free(tag);
        reply(c, id, "bad_request", "audioTag", NULL);
        return;
    }
    au = cd_json_get(o, "auth");
    if (au) {
        const char *perr = NULL;
        if (au->type != CD_J_OBJ || cd_json_parse_object(au->raw, au->rawlen, &g_sub, &perr) < 0
            || want_strn(&g_sub, "user", 0, 128, 1, &user) < 0 || want_strn(&g_sub, "password", 0, 256, 1, &pass) < 0
            || strchr(user, ':')) {
            free(tag);
            cd_wipe(&g_sub, sizeof g_sub);
            reply(c, id, "bad_request", "auth", NULL);
            return;
        }
    }
    if (url[0] == '/') {
        if (!a->allow_local) { free(tag); cd_wipe(&g_sub, sizeof g_sub); reply(c, id, "bad_url", "scheme", NULL); return; }
    } else {
        cd_http_init(&probe, NULL);
        if (cd_http_parse_url(&probe, url, &why) != CD_HTTP_OK) {
            cd_wipe(&probe.path, sizeof probe.path);
            cd_wipe(&g_sub, sizeof g_sub);
            free(tag);
            reply(c, id, "bad_url", why ? why : "bad_url", NULL);
            return;
        }
        cd_wipe(&probe.path, sizeof probe.path);
    }
    e = sess_find(a, tok);
    if (!e) {
        for (i = 0; i < MAX_SESSIONS && a->sess[i].live; i++) {}
        if (i == MAX_SESSIONS) { free(tag); cd_wipe(&g_sub, sizeof g_sub); reply(c, id, "bad_state", "sessions_full", NULL); return; }
        e = &a->sess[i];
    }
    sess_clear(e);
    e->live = 1;
    memcpy(e->tok, tok, 33);
    snprintf(e->url, sizeof e->url, "%s", url);
    if (user) {
        e->has_auth = 1;
        snprintf(e->user, sizeof e->user, "%s", user);
        snprintf(e->pass, sizeof e->pass, "%s", pass);
    }
    e->expires = cd_now_ms() + ttl;
    e->tag = tag;
    e->taglen = tag ? (size_t)taglen : 0;
    cd_wipe(&g_sub, sizeof g_sub);
    {
        char data[64];
        snprintf(data, sizeof data, "{\"expiresInMs\":%lld}", ttl);
        reply(c, id, NULL, NULL, data);
    }
}

static void handle_ctl(app_t *a, conn_t *c, const cd_jobj *o, const cd_jmember *id, const char *cmd)
{
    if (strcmp(cmd, "session.open") == 0) { ctl_session_open(a, c, o, id); return; }
    if (strcmp(cmd, "session.revoke") == 0) {
        const char *tok = NULL;
        sess_t *e;
        if (want_strn(o, "session", 32, 32, 1, &tok) < 0 || !is_token(tok)) { reply(c, id, "bad_request", "session", NULL); return; }
        e = sess_find(a, tok);
        if (e) sess_clear(e);
        reply(c, id, NULL, NULL, e ? "{\"revoked\":true}" : "{\"revoked\":false}");
        return;
    }
    if (strcmp(cmd, "status") == 0) {
        char data[1280], caps[600];
        cd_dec_kind kind;
        int degraded;
        const char *dreason;
        caps_json(a, caps, sizeof caps);
        cd_player_decoder(a->p, &kind, &degraded, &dreason);
        snprintf(data, sizeof data,
                 "{\"state\":\"%s\",\"sessions\":%d,\"version\":\"%s\",\"decoder\":\"%s\",\"degraded\":%s,"
                 "\"degradedReason\":%s%s%s,%s}",
                 cd_state_name(cd_player_state(a->p)), sess_count(a), CD_VERSION, cd_dec_kind_name(kind),
                 degraded ? "true" : "false", dreason ? "\"" : "", dreason ? dreason : "null", dreason ? "\"" : "", caps);
        reply(c, id, NULL, NULL, data);
        return;
    }
    reply(c, id, "unknown_cmd", NULL, NULL);
}

/* --- player.sock (UI) ---------------------------------------------------------------------- */

static void ui_open(app_t *a, conn_t *c, const cd_jobj *o, const cd_jmember *id)
{
    cd_open_args oa;
    long long start = 0, track = -1;
    int autoplay = 1, r;
    const char *tok = NULL, *s = NULL;
    const cd_jmember *at = cd_json_get(o, "audioTrack"), *al = cd_json_get(o, "audioLangs");
    sess_t *e;
    /* No URL on this socket: the UI never sees it (ADR-0023, ADR-0017 §3 completed). */
    if (cd_json_get(o, "url")) { reply(c, id, "bad_request", "url", NULL); return; }
    if (want_strn(o, "session", 32, 32, 1, &tok) < 0 || !is_token(tok)) { reply(c, id, "bad_request", "session", NULL); return; }
    if (want_int(o, "startMs", 0, MAX_MS, 0, &start) < 0) { reply(c, id, "bad_request", "startMs", NULL); return; }
    if (want_bool(o, "autoplay", 0, &autoplay) < 0) { reply(c, id, "bad_request", "autoplay", NULL); return; }
    if (at && !(at->type == CD_J_STR && strcmp(at->str, "auto") == 0)) {
        if (want_int(o, "audioTrack", 0, 63, 1, &track) < 0) { reply(c, id, "bad_request", "audioTrack", NULL); return; }
    }
    memset(&oa, 0, sizeof oa);
    oa.nlangs = -1;
    if (al && (al->type != CD_J_ARR || (oa.nlangs = cd_langs_parse(al->raw, al->rawlen, oa.langs)) < 0)) {
        reply(c, id, "bad_request", "audioLangs", NULL);
        return;
    }
    if (want_str(o, "title", 512, 0, &s) < 0) { reply(c, id, "bad_request", "title", NULL); return; }
    s = NULL;
    r = want_str(o, "audioRoute", 16, 0, &s);
    if (r < 0 || (r > 0 && strcmp(s, "mediaplayer") != 0 && strcmp(s, "pcm") != 0)) {
        reply(c, id, "bad_request", "audioRoute", NULL);
        return;
    }
    oa.audio_pcm = r > 0 && strcmp(s, "pcm") == 0; /* 0.1.7: accepted even without libasound (audioOut says why) */
    e = sess_find(a, tok);
    if (!e) { reply(c, id, "bad_session", NULL, NULL); return; }
    e->used = 1; /* single use, whatever happens next */
    oa.url = e->url;
    oa.user = e->has_auth ? e->user : NULL;
    oa.pass = e->has_auth ? e->pass : NULL;
    oa.start_ms = start;
    oa.autoplay = autoplay;
    oa.audio_track = (int)track;
    oa.audio_tag = e->tag;
    oa.audio_tag_len = e->taglen;
    {
        const char *err = cd_player_open(a->p, &oa);
        if (cd_player_wedged(a->p)) { /* the previous session would not stop: a fresh player opens it */
            replace_if_wedged(a);
            err = cd_player_open(a->p, &oa);
        }
        reply(c, id, err, NULL, NULL);
    }
    sess_clear(e); /* the session copied what it needs */
}

static void handle_ui(app_t *a, conn_t *c, const cd_jobj *o, const cd_jmember *id, const char *cmd)
{
    cd_player *p = a->p;
    if (strcmp(cmd, "open") == 0) { ui_open(a, c, o, id); return; }
    if (strcmp(cmd, "play") == 0) { reply(c, id, cd_player_play(p), NULL, NULL); return; }
    if (strcmp(cmd, "pause") == 0) { reply(c, id, cd_player_pause(p), NULL, NULL); return; }
    if (strcmp(cmd, "stop") == 0) { reply(c, id, cd_player_stop(p, "stop"), NULL, NULL); return; }
    if (strcmp(cmd, "suspend") == 0) { reply(c, id, cd_player_suspend(p), NULL, NULL); return; }
    if (strcmp(cmd, "resume") == 0) { reply(c, id, cd_player_resume(p), NULL, NULL); return; }
    if (strcmp(cmd, "seek") == 0) {
        long long ms = 0, delta = 0;
        int x = want_int(o, "ms", 0, MAX_MS, 0, &ms), y = want_int(o, "deltaMs", -MAX_MS, MAX_MS, 0, &delta);
        if (x < 0 || y < 0 || (x > 0) == (y > 0)) { reply(c, id, "bad_request", "ms|deltaMs", NULL); return; }
        reply(c, id, x > 0 ? cd_player_seek(p, ms, 0) : cd_player_seek(p, delta, 1), NULL, NULL);
        return;
    }
    if (strcmp(cmd, "video") == 0) {
        int on;
        if (want_bool(o, "on", 1, &on) < 0) { reply(c, id, "bad_request", "on", NULL); return; }
        cd_player_video(p, on);
        reply(c, id, NULL, NULL, NULL);
        return;
    }
    if (strcmp(cmd, "clock") == 0) {
        long long el = 0, mono = 0, fid = -1;
        cd_clock_res res;
        char data[96], drift[40] = "";
        if (want_int(o, "elapsedMs", 0, MAX_MS, 1, &el) < 0 || want_int(o, "monoMs", 0, 9007199254740991LL, 1, &mono) < 0) {
            reply(c, id, "bad_request", "elapsedMs|monoMs", NULL);
            return;
        }
        if (want_int(o, "fileId", 0, 4294967295LL, 0, &fid) < 0) { reply(c, id, "bad_request", "fileId", NULL); return; }
        cd_player_clock(p, el, mono, fid, &res);
        if (res.has_drift) snprintf(drift, sizeof drift, ",\"driftMs\":%lld", (long long)res.drift_ms);
        if (res.applied) snprintf(data, sizeof data, "{\"applied\":true%s}", drift);
        else snprintf(data, sizeof data, "{\"applied\":false,\"why\":\"%s\"%s}", res.why, drift);
        reply(c, id, NULL, NULL, data);
        return;
    }
    if (strcmp(cmd, "audioCut") == 0) {
        long long ahead = 200, min = 3000, qf = 0, qt = 0, hole = 0;
        const char *err, *detail = NULL;
        cd_cut cut;
        cd_quiet_args qa;
        char data[4096 + 512]; /* path <= 639 bytes, each at most 6 when escaped */
        cd_jw w;
        int q1, q2, q3, nq;
        if (want_int(o, "aheadMs", 0, 5000, 0, &ahead) < 0) { reply(c, id, "bad_request", "aheadMs", NULL); return; }
        if (want_int(o, "minMs", 0, 60000, 0, &min) < 0) { reply(c, id, "bad_request", "minMs", NULL); return; }
        /* quiet switch (§4.3): all three or none; holeMs is clamped to 50..3000 by the player */
        q1 = want_int(o, "quietFromMs", 0, MAX_MS, 0, &qf);
        q2 = want_int(o, "quietToMs", 0, MAX_MS, 0, &qt);
        q3 = want_int(o, "holeMs", 0, 60000, 0, &hole);
        nq = q1 + q2 + q3;
        if (q1 < 0 || q2 < 0 || q3 < 0 || (nq != 0 && nq != 3) || qt < qf) {
            reply(c, id, "bad_request", "quietFromMs|quietToMs|holeMs", NULL);
            return;
        }
        qa.from_ms = qf;
        qa.to_ms = qt;
        qa.hole_ms = (int)hole;
        err = cd_player_audio_cut(p, (int)ahead, (int)min, nq ? &qa : NULL, &cut, &detail);
        if (err) { reply(c, id, err, detail, NULL); return; }
        cd_jw_begin(&w, data, sizeof data);
        cd_jw_int(&w, "fileId", cut.id);
        cd_jw_str(&w, "path", cut.path);
        cd_jw_int(&w, "startMs", cut.start_ms);
        cd_jw_int(&w, "untilMs", cut.until_ms);
        cd_jw_int(&w, "dueMonoMs", cut.due_mono_ms);
        cd_jw_int(&w, "posMs", cut.pos_ms);
        cd_jw_int(&w, "bytes", (long long)cut.bytes);
        if (cut.tag_bytes) cd_jw_int(&w, "tagBytes", (long long)cut.tag_bytes);
        cd_jw_bool(&w, "final", cut.final);
        if (cut.capped) cd_jw_bool(&w, "capped", 1);
        if (cut.quiet) {
            cd_jw_int(&w, "switchMs", cut.switch_ms);
            cd_jw_int(&w, "switchDueMonoMs", cut.switch_due_mono_ms);
            cd_jw_int(&w, "quietDb", cut.quiet_db);
        } else if (nq && cut.quiet_why) {
            cd_jw_str(&w, "quietWhy", cut.quiet_why);
        }
        if (cd_jw_end(&w) < 0) { reply(c, id, "internal", "audio_file", NULL); return; }
        data[w.len - 1] = '\0'; /* the newline */
        reply(c, id, NULL, NULL, data);
        return;
    }
    if (strcmp(cmd, "rebuffer") == 0) {
        int applied;
        const char *det = NULL, *err = cd_player_rebuffer(p, &applied, &det);
        reply(c, id, err, det, err ? NULL : applied ? "{\"applied\":true}" : "{\"applied\":false}");
        return;
    }
    if (strcmp(cmd, "audioOut") == 0) {
        /* 0.1.7 PCM gate (PLAYER_CLIENT.md §2.0): route only from the fixed enum, never a device string */
        int on = 0, rr;
        const char *route = NULL, *err, *det = NULL;
        char data[160];
        if (want_bool(o, "on", 1, &on) < 0) { reply(c, id, "bad_request", "on", NULL); return; }
        rr = want_str(o, "route", 16, 0, &route);
        if (rr < 0 || (on && (rr == 0 || !cd_pcm_route(route)))) { reply(c, id, "bad_request", "route", NULL); return; }
        err = cd_player_audio_out(p, on, route, data, sizeof data, &det);
        reply(c, id, err, det, err ? NULL : data);
        return;
    }
    if (strcmp(cmd, "carCard") == 0) {
        long long from = 0;
        const char *err, *det = NULL;
        cd_card_res card;
        char data[1024];
        cd_jw w;
        if (want_int(o, "fromMs", 0, MAX_MS, 1, &from) < 0) { reply(c, id, "bad_request", "fromMs", NULL); return; }
        err = cd_player_car_card(p, from, &card, &det);
        if (err) { reply(c, id, err, det, NULL); return; }
        cd_jw_begin(&w, data, sizeof data);
        cd_jw_str(&w, "path", card.path);
        cd_jw_int(&w, "lenMs", card.len_ms);
        cd_jw_int(&w, "bytes", (long long)card.bytes);
        cd_jw_int(&w, "tagBytes", (long long)card.tag_bytes);
        cd_jw_bool(&w, "capped", card.capped);
        if (cd_jw_end(&w) < 0) { reply(c, id, "internal", "audio_file", NULL); return; }
        data[w.len - 1] = '\0'; /* the newline */
        reply(c, id, NULL, NULL, data);
        return;
    }
    if (strcmp(cmd, "audioPlayer") == 0) {
        const char *st = NULL;
        if (want_str(o, "state", 16, 1, &st) < 0
            || (strcmp(st, "playing") && strcmp(st, "paused") && strcmp(st, "stopped") && strcmp(st, "error"))) {
            reply(c, id, "bad_request", "state", NULL);
            return;
        }
        cd_player_audio_player(p, st);
        reply(c, id, NULL, NULL, NULL);
        return;
    }
    if (strcmp(cmd, "offset") == 0) {
        long long ms = 0;
        if (want_int(o, "ms", -500, 500, 1, &ms) < 0) { reply(c, id, "bad_request", "ms", NULL); return; }
        cd_player_offset(p, (int)ms);
        reply(c, id, NULL, NULL, NULL);
        return;
    }
    if (strcmp(cmd, "status") == 0) {
        char buf[8192], caps[600], *end;
        cd_player_status(p, buf, sizeof buf - sizeof caps - 40);
        caps_json(a, caps, sizeof caps);
        end = strrchr(buf, '}');
        if (end) snprintf(end, sizeof buf - (size_t)(end - buf), ",\"version\":\"%s\",%s}", CD_VERSION, caps);
        reply(c, id, NULL, NULL, buf);
        return;
    }
    if (strcmp(cmd, "quit") == 0) { reply(c, id, NULL, NULL, NULL); g_quit = 1; return; }
    if (strcmp(cmd, "selectAudio") == 0 || strcmp(cmd, "stats") == 0) {
        reply(c, id, "not_implemented", NULL, NULL);
        return;
    }
    reply(c, id, "unknown_cmd", NULL, NULL);
}

static void handle_line(app_t *a, conn_t *c, char *line, size_t len)
{
    const char *err = NULL, *cmd = NULL;
    const cd_jmember *id;
    cd_jobj *o = &g_obj;
    while (len && (line[len - 1] == '\r')) len--;
    if (!len) return;
    if (cd_json_parse_object(line, len, o, &err) < 0) { reply(c, NULL, "bad_json", err, NULL); return; }
    id = cd_json_get(o, "id");
    if (id && (id->type != CD_J_NUM || !id->is_int || id->i < 0 || id->i > 4294967295LL)) {
        reply(c, NULL, "bad_request", "id", NULL);
        return;
    }
    if (want_str(o, "cmd", 32, 1, &cmd) < 0) { reply(c, id, "bad_request", "cmd", NULL); return; }
    if (strcmp(cmd, "hello") == 0) { handle_hello(a, c, o, id); return; }
    if (!c->hello) {
        if (c->kind == K_CTL) {
            /* Core's socket is strict: anything before hello closes it (ADR-0012 style). */
            out_append(c, "{\"ev\":\"error\",\"code\":\"proto\",\"retriable\":false}\n");
            c->closing = 1;
        } else {
            reply(c, id, "hello_required", NULL, NULL);
        }
        return;
    }
    if (c->kind == K_CTL) handle_ctl(a, c, o, id, cmd);
    else handle_ui(a, c, o, id, cmd);
    replace_if_wedged(a);
}

static int listen_on(const char *path, unsigned mode)
{
    struct sockaddr_un sa;
    struct stat st;
    int fd;
    if (strlen(path) >= sizeof sa.sun_path) { cd_log("socket path too long"); return -1; }
    if (lstat(path, &st) == 0) {
        if (!S_ISSOCK(st.st_mode)) { cd_log("refusing to replace a non-socket at the socket path"); return -1; }
        unlink(path);
    }
    fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    memset(&sa, 0, sizeof sa);
    sa.sun_family = AF_UNIX;
    strcpy(sa.sun_path, path);
    {
        mode_t old = umask(0177);
        int r = bind(fd, (struct sockaddr *)&sa, sizeof sa);
        umask(old);
        if (r < 0) { cd_log("bind failed (%s)", strerror(errno)); close(fd); return -1; }
    }
    chmod(path, mode); /* 0600 default; production 0660 with group = peer (ARCHITECTURE §3) */
    if (listen(fd, 2) < 0) { close(fd); return -1; }
    return fd;
}

static void accept_on(conn_t *c)
{
    int fd = accept4(c->lfd, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
    struct ucred cr;
    socklen_t cl = sizeof cr;
    if (fd < 0) return;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cr, &cl) < 0 || cr.uid != c->peer_uid) {
        cd_log("%s: peer uid refused", c->kind == K_UI ? "ui" : "ctl");
        close(fd);
    } else if (c->cfd >= 0) {
        cd_log("%s: second client refused", c->kind == K_UI ? "ui" : "ctl");
        close(fd);
    } else {
        c->cfd = fd;
        c->seq = 0;
    }
}

static void conn_io(app_t *a, conn_t *c, short revents)
{
    if (c->cfd >= 0 && (revents & (POLLIN | POLLHUP | POLLERR))) {
        ssize_t r = read(c->cfd, c->in + c->inlen, sizeof c->in - 1 - c->inlen);
        if (r == 0 || (r < 0 && errno != EAGAIN && errno != EINTR)) close_conn(a, c, "eof");
        else if (r > 0) {
            char *nl;
            size_t had;
            c->inlen += (size_t)r;
            had = c->inlen;
            while (c->cfd >= 0 && !c->closing && (nl = memchr(c->in, '\n', c->inlen))) {
                size_t ll = (size_t)(nl - c->in);
                *nl = '\0';
                handle_line(a, c, c->in, ll);
                cd_wipe(&g_obj, sizeof g_obj); /* parsed strings may hold a URL or credentials */
                memmove(c->in, nl + 1, c->inlen - ll - 1);
                c->inlen -= ll + 1;
            }
            if (had > c->inlen) cd_wipe(c->in + c->inlen, had - c->inlen); /* consumed lines */
            if (c->inlen > CD_JSON_MAX_LINE) close_conn(a, c, "line_too_long");
        }
    }
    if (c->cfd >= 0 && c->closing == 2) close_conn(a, c, "slow");
    if (c->cfd >= 0 && c->outlen) {
        ssize_t w = send(c->cfd, c->out, c->outlen, MSG_NOSIGNAL);
        if (w > 0) { memmove(c->out, c->out + w, c->outlen - (size_t)w); c->outlen -= (size_t)w; }
        else if (w < 0 && errno != EAGAIN && errno != EINTR) close_conn(a, c, "write");
    }
    if (c->cfd >= 0 && c->closing == 1 && !c->outlen) close_conn(a, c, "proto");
}

/* Strict number parsing for options: the whole value, in range, else exit 2 (no atol: "abc" -> 0
 * would turn --peer-uid into root). */
static int parse_num(const char *v, long lo, long hi, long *out)
{
    char *end;
    long x;
    if (!v || !*v) return -1;
    errno = 0;
    x = strtol(v, &end, 10);
    if (errno || *end || x < lo || x > hi) return -1;
    *out = x;
    return 0;
}

static int parse_mode(const char *v, unsigned *out)
{
    char *end;
    unsigned m;
    if (!v) return -1;
    m = (unsigned)strtoul(v, &end, 8);
    if (*end || (m != 0600 && m != 0660)) return -1;
    *out = m;
    return 0;
}

static void usage(void)
{
    fprintf(stderr,
            "cinedrive-playerd " CD_VERSION " (see docs/PLAYER.md)\n"
            "  --socket PATH          UI control socket (default /run/cinedrive/player.sock)\n"
            "  --ctl-socket PATH      Core socket for sessions (default /run/cinedrive/player-ctl.sock)\n"
            "  --peer-uid N           only this uid may use the UI socket (default: our own euid)\n"
            "  --ctl-peer-uid N       only this uid may use the Core socket (default: our own euid)\n"
            "  --socket-mode 0600|0660 --ctl-socket-mode 0600|0660   socket file modes (default 0600)\n"
            "  --mgvf PATH            frame file (default /dev/shm/mgu-video-cinedrive)\n"
            "  --no-create-mgvf       open an existing frame file only (production layout)\n"
            "  --media-dir DIR        ADTS audio files (default /run/cinedrive-media)\n"
            "  --max-size WxH         output cap (default 1280x720)\n"
            "  --hw auto|off          MSDK hardware decode (default auto: probe, fall back to software)\n"
            "  --sw-hevc              allow software HEVC (owner's measurement only, ADR-0003)\n"
            "  --mfx-lib P --va-lib P --va-drm-lib P --dri-node P --msdk-plugins-cfg P   MSDK paths\n"
            "  --allow-local-files    sessions may name an absolute file path (tests, emulator)\n"
            "  --dns-lease PATH       mgu-uplink lease whose dns[] servers resolve host names\n"
            "                         (default " CD_DNS_DEFAULT_LEASE "; \"\" = system resolver only)\n"
            "  --vq-max-ms N --vq-max-bytes N --buffer-ms N --audio-max-bytes N\n"
            "  --buffer-soft-wait-ms N --buffer-soft-ms N   after N ms of Buffering less picture is enough (8000, 5000)\n"
            "  --mid-mem-mb N         MemAvailable below N MB: 64 MiB video queue (default 1500, 0 = no middle step)\n"
            "  --low-mem-mb N         MemAvailable below N MB: 16 MiB video queue (default 600, 0 = off: always\n"
            "                         --vq-max-bytes, default 192 MiB)\n"
            "  --cut-max-bytes N      sound in one audio file (default 24 MiB; the media tmpfs holds two)\n"
            "  --meminfo PATH         tests only (default /proc/meminfo)\n"
            "  --net-retry-ms N --suspend-timeout-ms N --orphan-ms N --threads N --idle-close-ms N\n"
            "  --open-timeout-ms N    Resolving + Connecting cap (default 120000)\n"
            "  --http-connect-ms N --http-header-ms N --http-idle-ms N   HTTP timeouts (5000, 60000, 15000)\n"
            "  --hw-open-timeout-ms N watchdog around the hardware probe / open (default 10000)\n"
            "  --stop-timeout-ms N    bounded join of the session threads on stop (default 3000)\n"
            "  --progress-ms N        minimum interval between progress events (default 500)\n"
            "  0.1.7 PCM film sound into SmartX (docs/PLAYER.md §4.3b; libasound.so.2 loaded with dlopen):\n"
            "  --smartx-gid N         the mgu_alsa gid the launcher gave us (SmartX lock files; default none)\n"
            "  --pcm-ring-ms N        decoded sound kept ahead (default 3000, 500..10000)\n"
            "  --pcm-latency-ms N     device buffer asked for (default 160, 40..500)\n"
            "  --pcm-start-hold-ms N  Buffering waits this long for an open in progress (default 1500, 0..5000)\n"
            "  --pcm-open-timeout-ms N --pcm-stall-ms N   open watchdog (5000), heard position still (2000)\n"
            "  --pcm-rawq-max-bytes N compressed sound queued for the decoder (default 32 MiB)\n"
            "  --pcm-test             tests only: allows --pcm-lib PATH (a FAKE libasound), --pcm-test-device NAME,\n"
            "                         the lock directory from FAKE_ASOUND_LOCKDIR, and keeps the ALSA_* environment\n");
}

int main(int argc, char **argv)
{
    cd_config cfg;
    app_t *a = &g_app;
    const char *sock_path = "/run/cinedrive/player.sock", *ctl_path = "/run/cinedrive/player-ctl.sock";
    long peer_uid = -1, ctl_peer_uid = -1, suspend_timeout = 600000, num = 0, pcm_latency_ms = 160;
    unsigned sock_mode = 0600, ctl_mode = 0600;
    int i, pcm_test = 0;
    const char *pcm_lib = NULL, *pcm_test_device = NULL;
    struct rlimit rl = { 0, 0 };

    cd_config_defaults(&cfg);
    a->orphan_ms = 30000;
    for (i = 1; i < argc; i++) {
        const char *o = argv[i], *v = i + 1 < argc ? argv[i + 1] : NULL;
#define NUMARG(name, dst, lo, hi) \
        else if (strcmp(o, name) == 0) { \
            if (parse_num(v, lo, hi, &num) < 0) { fprintf(stderr, "bad value for %s\n", name); usage(); return 2; } \
            dst = num; i++; }
#define STRARG(name, dst) else if (strcmp(o, name) == 0 && v) { dst = v; i++; }
        if (strcmp(o, "--help") == 0) { usage(); return 0; }
        else if (strcmp(o, "--version") == 0) { printf("%s\n", CD_VERSION); return 0; }
        STRARG("--socket", sock_path)
        STRARG("--ctl-socket", ctl_path)
        STRARG("--mgvf", cfg.mgvf_path)
        STRARG("--media-dir", cfg.media_dir)
        STRARG("--meminfo", cfg.meminfo_path)
        STRARG("--mfx-lib", cfg.vdec.mfx_lib)
        STRARG("--va-lib", cfg.vdec.va_lib)
        STRARG("--va-drm-lib", cfg.vdec.va_drm_lib)
        STRARG("--dri-node", cfg.vdec.dri_node)
        STRARG("--msdk-plugins-cfg", cfg.vdec.plugins_cfg)
        else if (strcmp(o, "--dns-lease") == 0 && v) {
            if (strlen(v) >= 512) { usage(); return 2; }
            cd_dns_set_lease_path(v);
            i++;
        }
        else if (strcmp(o, "--socket-mode") == 0) { if (parse_mode(v, &sock_mode) < 0) { usage(); return 2; } i++; }
        else if (strcmp(o, "--ctl-socket-mode") == 0) { if (parse_mode(v, &ctl_mode) < 0) { usage(); return 2; } i++; }
        else if (strcmp(o, "--no-create-mgvf") == 0) cfg.mgvf_create = 0;
        else if (strcmp(o, "--allow-local-files") == 0) a->allow_local = 1;
        else if (strcmp(o, "--sw-hevc") == 0) cfg.vdec.sw_hevc = 1;
        else if (strcmp(o, "--pcm-test") == 0) pcm_test = 1;
        STRARG("--pcm-lib", pcm_lib)
        STRARG("--pcm-test-device", pcm_test_device)
        else if (strcmp(o, "--hw") == 0 && v && (strcmp(v, "auto") == 0 || strcmp(v, "off") == 0)) {
            cfg.vdec.hw_mode = strcmp(v, "auto") == 0;
            i++;
        }
        else if (strcmp(o, "--max-size") == 0 && v) {
            char tail;
            if (sscanf(v, "%dx%d%c", &cfg.max_w, &cfg.max_h, &tail) != 2) { usage(); return 2; }
            i++;
        }
        NUMARG("--peer-uid", peer_uid, 0, 2147483646L)
        NUMARG("--ctl-peer-uid", ctl_peer_uid, 0, 2147483646L)
        NUMARG("--vq-max-ms", cfg.vq_max_ms, 500, 600000)
        NUMARG("--vq-max-bytes", cfg.vq_max_bytes, 65536, 256L * 1024 * 1024)
        NUMARG("--buffer-ms", cfg.start_ms, 0, 60000)
        NUMARG("--buffer-soft-wait-ms", cfg.start_soft_wait_ms, 0, 600000)
        NUMARG("--buffer-soft-ms", cfg.start_soft_ms, 0, 60000)
        NUMARG("--low-mem-mb", cfg.low_mem_mb, 0, 65536)
        NUMARG("--mid-mem-mb", cfg.mid_mem_mb, 0, 65536)
        NUMARG("--cut-max-bytes", cfg.cut_max_bytes, 65536, 256L * 1024 * 1024)
        NUMARG("--audio-max-bytes", cfg.audio_max_bytes, 65536, 512L * 1024 * 1024)
        NUMARG("--net-retry-ms", cfg.net_retry_ms, 0, 3600000)
        NUMARG("--suspend-timeout-ms", suspend_timeout, 0, 86400000L)
        NUMARG("--orphan-ms", a->orphan_ms, 0, 86400000L)
        NUMARG("--threads", cfg.dec_threads, 1, 8)
        NUMARG("--idle-close-ms", cfg.idle_close_ms, 1000, 86400000L)
        NUMARG("--open-timeout-ms", cfg.open_timeout_ms, 1000, 3600000L)
        NUMARG("--http-connect-ms", cfg.http_connect_ms, 100, 600000L)
        NUMARG("--http-header-ms", cfg.http_header_ms, 100, 600000L)
        NUMARG("--http-idle-ms", cfg.http_idle_ms, 100, 600000L)
        NUMARG("--hw-open-timeout-ms", cfg.vdec.hw_open_timeout_ms, 100, 600000L)
        NUMARG("--stop-timeout-ms", cfg.stop_timeout_ms, 100, 600000L)
        NUMARG("--progress-ms", cfg.progress_ms, 100, 60000L)
        NUMARG("--smartx-gid", cfg.smartx_gid, 0, 2147483646L)
        NUMARG("--pcm-ring-ms", cfg.pcm_ring_ms, 500, 10000L)
        NUMARG("--pcm-latency-ms", pcm_latency_ms, 40, 500L)
        NUMARG("--pcm-start-hold-ms", cfg.pcm_start_hold_ms, 0, 5000L)
        NUMARG("--pcm-open-timeout-ms", cfg.pcm_open_timeout_ms, 100, 600000L)
        NUMARG("--pcm-stall-ms", cfg.pcm_stall_ms, 100, 600000L)
        NUMARG("--pcm-rawq-max-bytes", cfg.pcm_rawq_max_bytes, 65536, 512L * 1024 * 1024)
        else { usage(); return 2; }
#undef NUMARG
#undef STRARG
    }
    if (cfg.max_w < 16 || cfg.max_h < 16 || cfg.max_w > 2048 || cfg.max_h > 2048 || cfg.vq_max_ms < 500
        || cfg.vq_max_bytes < 65536 || cfg.start_ms < 0 || cfg.net_retry_ms < 0
        || cfg.dec_threads < 1 || cfg.dec_threads > 8 || strcmp(sock_path, ctl_path) == 0) {
        usage();
        return 2;
    }
    cfg.vdec.threads = cfg.dec_threads;
    cfg.pcm_latency_us = (int)pcm_latency_ms * 1000;
    /* Test-only options need --pcm-test; a test device name follows mgu-lampa's character rule. */
    if (!pcm_test && (pcm_lib || pcm_test_device)) { fprintf(stderr, "--pcm-lib and --pcm-test-device need --pcm-test\n"); return 2; }
    if (pcm_test_device && !cd_pcm_device_name_ok(pcm_test_device)) { fprintf(stderr, "bad --pcm-test-device\n"); return 2; }
    /* libasound (§4.3b), before any thread starts: a clean ALSA environment; a changed loader environment means
     * the library could come from somewhere else, so PCM stays off (reason env). */
    if (!pcm_test) {
        unsetenv("ALSA_CONFIG_PATH");
        unsetenv("ALSA_PLUGIN_DIR");
        unsetenv("ALSA_CONFIG_DIR");
        if (getenv("LD_PRELOAD") || getenv("LD_LIBRARY_PATH")) cd_pcm_disable("env");
    } else {
        cd_pcm_set_test(pcm_test_device, getenv("FAKE_ASOUND_LOCKDIR") && *getenv("FAKE_ASOUND_LOCKDIR") ? getenv("FAKE_ASOUND_LOCKDIR") : NULL);
    }
    {
        const char *why = NULL;
        if (cd_pcm_load(pcm_lib, &why) == 0) cd_log("pcm: libasound loaded%s", pcm_test ? " (test)" : "");
        else cd_log("pcm: off (%s)", why ? why : "?");
    }

    /* Crash hygiene: no core dumps (they could hold a URL or credentials). */
    prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
    setrlimit(RLIMIT_CORE, &rl);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    av_log_set_level(AV_LOG_ERROR);

    pthread_mutex_init(&g_ring.mu, NULL);
    if (pipe2(g_ring.wake, O_CLOEXEC | O_NONBLOCK) < 0) return 1;

    /* What can we decode here? Once, before any client: hello and status report it. */
    cd_vdec_probe(&cfg.vdec, &a->caps);
    cfg.caps = &a->caps;
    cd_log("decoders: h264 %s, hevc %s, hw %s", cd_dec_kind_name(a->caps.h264), cd_dec_kind_name(a->caps.hevc),
           a->caps.hw_reason);
    a->card_ok = cd_player_card_ok();

    a->ui.kind = K_UI;
    a->ctl.kind = K_CTL;
    a->ui.cfd = a->ctl.cfd = -1;
    a->ui.peer_uid = peer_uid >= 0 ? (uid_t)peer_uid : geteuid();
    a->ctl.peer_uid = ctl_peer_uid >= 0 ? (uid_t)ctl_peer_uid : geteuid();
    cfg.mgvf_owner = peer_uid; /* production: the supervisor pre-creates the frame file owned by the app uid */
    a->ui.lfd = listen_on(sock_path, sock_mode);
    if (a->ui.lfd < 0) return 1;
    a->ctl.lfd = listen_on(ctl_path, ctl_mode);
    if (a->ctl.lfd < 0) { close(a->ui.lfd); unlink(sock_path); return 1; }
    a->cfg = cfg;
    a->p = cd_player_new(&cfg, emit_cb, &g_ring);
    if (!a->p) return 1;
    cd_log("ready " CD_VERSION);

    while (!g_quit) {
        struct pollfd pf[5];
        int np = 0, iu = -1, ic = -1;
        pf[np].fd = a->ui.lfd; pf[np].events = POLLIN; np++;
        pf[np].fd = a->ctl.lfd; pf[np].events = POLLIN; np++;
        pf[np].fd = g_ring.wake[0]; pf[np].events = POLLIN; np++;
        if (a->ui.cfd >= 0) { iu = np; pf[np].fd = a->ui.cfd; pf[np].events = (short)(POLLIN | (a->ui.outlen ? POLLOUT : 0)); np++; }
        if (a->ctl.cfd >= 0) { ic = np; pf[np].fd = a->ctl.cfd; pf[np].events = (short)(POLLIN | (a->ctl.outlen ? POLLOUT : 0)); np++; }
        if (poll(pf, (nfds_t)np, 100) < 0 && errno != EINTR) break;

        /* events from the session go to the UI only */
        {
            char drain[256];
            while (read(g_ring.wake[0], drain, sizeof drain) > 0) {}
            pthread_mutex_lock(&g_ring.mu);
            while (g_ring.n) {
                char *e = g_ring.ev[g_ring.head];
                g_ring.head = (g_ring.head + 1) % RING;
                g_ring.n--;
                if (a->ui.cfd >= 0 && a->ui.hello) out_append(&a->ui, e);
                free(e);
            }
            pthread_mutex_unlock(&g_ring.mu);
        }
        if (pf[0].revents & POLLIN) accept_on(&a->ui);
        if (pf[1].revents & POLLIN) accept_on(&a->ctl);
        conn_io(a, &a->ui, iu >= 0 ? pf[iu].revents : 0);
        conn_io(a, &a->ctl, ic >= 0 ? pf[ic].revents : 0);

        cd_player_tick(a->p, (int)suspend_timeout);
        replace_if_wedged(a);
        if (a->orphan_since && a->ui.cfd < 0 && cd_now_ms() - a->orphan_since >= a->orphan_ms) {
            a->orphan_since = 0;
            if (cd_player_state(a->p) != CD_ST_IDLE) { cd_log("ui: no client, stopping session"); cd_player_stop(a->p, "orphaned"); }
            replace_if_wedged(a);
        }
    }
    cd_log("quit");
    if (a->ui.cfd >= 0) close(a->ui.cfd);
    if (a->ctl.cfd >= 0) close(a->ctl.cfd);
    cd_player_free(a->p);
    close(a->ui.lfd);
    close(a->ctl.lfd);
    unlink(sock_path);
    unlink(ctl_path);
    free(a->ui.out);
    free(a->ctl.out);
    for (i = 0; i < MAX_SESSIONS; i++) sess_clear(&a->sess[i]);
    /* A thread stuck in the driver (maybe inside dlopen) can block exit handlers for ever. */
    if (cd_player_abandoned() || cd_vdec_hw_busy() || cd_pcm_busy()) _exit(0);
    return 0;
}
