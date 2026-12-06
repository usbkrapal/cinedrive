/* SPDX-License-Identifier: MIT */
#include "source.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "log.h"

#define CD_AVSEEK_SIZE 0x10000
#define SKIP_MAX (256 * 1024) /* forward seeks up to this many bytes read through instead of reopening */

static int64_t now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int sleep_abortable(cd_source *s, int ms)
{
    while (ms > 0) {
        struct timespec ts = { 0, 100 * 1000000L };
        if (s->abort && *s->abort) return -1;
        nanosleep(&ts, NULL);
        ms -= 100;
    }
    return (s->abort && *s->abort) ? -1 : 0;
}

static const char *code_of(int rc)
{
    switch (rc) {
    case CD_HTTP_E_AUTH: return "auth";
    case CD_HTTP_E_FORBIDDEN: return "source_refused";
    case CD_HTTP_E_GONE: return "source_gone";
    case CD_HTTP_E_URL: return "bad_url";
    case CD_HTTP_E_PROTO: return "network";
    default: return "network";
    }
}

static void st_set(int64_t *f, int64_t v) { __atomic_store_n(f, v, __ATOMIC_RELAXED); }

static const char *where_of(const cd_source *s, int64_t off)
{
    return s->size > 0 && off >= s->size / 2 ? "tail" : "head";
}

void cd_source_net_detail(const cd_source *s, char *buf, size_t cap)
{
    snprintf(buf, cap, "%s %s %lld", s->last_why ? s->last_why : "network", where_of(s, s->last_off),
             (long long)s->last_off);
}

/* The HTTP waits end at the open deadline and, during an outage, at the end of its retry budget. */
static void arm_deadline(cd_source *s)
{
    int64_t d = s->deadline;
    if (s->outage_since && (!d || s->outage_since + s->retry_budget_ms < d)) d = s->outage_since + s->retry_budget_ms;
    s->http.deadline = d;
}

void cd_source_set_deadline(cd_source *s, int64_t deadline_ms)
{
    if (!s->is_http) return;
    s->deadline = deadline_ms;
    arm_deadline(s);
}

/* A failed attempt (connect, headers, or a body read): starts or continues the outage. */
static void note_failure(cd_source *s, int64_t t0)
{
    int64_t now = now_ms();
    s->attempts++;
    if (!s->outage_since) s->outage_since = t0;
    s->last_why = s->http.why ? s->http.why : "network";
    s->last_status = s->http.status;
    s->last_off = s->pos;
    cd_log("net: attempt %d to %s at %lld (%s) failed: %s, http %d, %lld ms (outage %lld ms)", s->attempts, s->host,
           (long long)s->pos, where_of(s, s->pos), s->last_why, s->last_status, (long long)(now - t0),
           (long long)(now - s->outage_since));
    if (s->stats) {
        st_set(&s->stats->attempt, s->attempts);
        st_set(&s->stats->wait_since, s->outage_since);
    }
}

static int budget_spent(const cd_source *s)
{
    int64_t now = now_ms();
    if (s->deadline && now >= s->deadline) return 1;
    return s->outage_since && now - s->outage_since >= s->retry_budget_ms;
}

static int give_up(cd_source *s)
{
    s->fatal = "network";
    s->gave_up = 1;
    cd_log("net: giving up on %s after %d attempts, %lld ms: %s %s %lld", s->host, s->attempts,
           (long long)(now_ms() - s->outage_since), s->last_why, where_of(s, s->last_off), (long long)s->last_off);
    return -1;
}

static void link_lost(cd_source *s)
{
    if (s->lost_flag) return;
    s->lost_flag = 1;
    cd_log("net: link to %s lost, retrying", s->host);
    if (s->on_net) s->on_net(s->ud, 1);
}

/* Body bytes arrived (or the server confirmed the end of the file): the outage and its budget are
 * over. Response headers alone are not enough: a server may answer 206 and close, again and again. */
static void outage_over(cd_source *s)
{
    if (s->lost_flag) {
        s->lost_flag = 0;
        cd_log("net: link back to %s (attempt %d)", s->host, s->attempts + 1);
        if (s->on_net) s->on_net(s->ud, 0);
    }
    if (!s->outage_since) return;
    s->outage_since = 0;
    s->attempts = 0;
    s->waits = 0;
    arm_deadline(s);
    if (s->stats) { st_set(&s->stats->attempt, 0); st_set(&s->stats->wait_since, 0); }
}

/* Waits the next step of the outage's schedule (1, 2, 4, 8 s, then 15 s), clipped to the budget and the open
 * deadline. 0: try again; -1: aborted or gave up (no attempt without time left). */
static int backoff(cd_source *s)
{
    static const int BACKOFF[] = { 1000, 2000, 4000, 8000 };
    int d = s->waits < 4 ? BACKOFF[s->waits] : 15000;
    int64_t now = now_ms(), left = s->retry_budget_ms - (now - s->outage_since);
    if (s->deadline && s->deadline - now < left) left = s->deadline - now;
    s->waits++;
    if (d > left) d = (int)(left > 0 ? left : 0);
    if (sleep_abortable(s, d)) return -1;
    return budget_spent(s) ? give_up(s) : 0;
}

/* (Re)opens the HTTP connection at s->pos with the retry schedule. 0, 1 (EOF), or -1.
 * The budget belongs to the outage, not to this call: FFmpeg may read again after a failed read
 * (another offset, another probe step), and every such read continues the same outage. Once it is
 * spent (or the open deadline passed) the source gives up for good and every read fails at once. */
static int http_reopen(cd_source *s)
{
    if (s->gave_up) return -1;
    for (;;) {
        int64_t t0 = now_ms();
        int rc;
        if (s->stats) {
            st_set(&s->stats->attempt, s->attempts + 1);
            if (!__atomic_load_n(&s->stats->wait_since, __ATOMIC_RELAXED))
                st_set(&s->stats->wait_since, s->outage_since ? s->outage_since : t0);
        }
        arm_deadline(s);
        rc = cd_http_open(&s->http, s->pos);
        if (rc == CD_HTTP_OK) {
            s->http_open = 1;
            if (s->http.size >= 0) s->size = s->http.size;
            if (s->stats && !s->outage_since) st_set(&s->stats->wait_since, 0);
            return 0;
        }
        if (rc == CD_HTTP_E_EOF) {
            s->http_open = 0;
            outage_over(s);
            if (s->stats) st_set(&s->stats->wait_since, 0);
            return 1;
        }
        if (rc == CD_HTTP_E_ABORT) return -1;
        if (rc != CD_HTTP_E_NET) {
            s->fatal = code_of(rc);
            cd_log("net: %s from %s (http %d, not retried)", s->fatal, s->host, s->http.status);
            return -1;
        }
        note_failure(s, t0);
        link_lost(s);
        if (budget_spent(s)) return give_up(s);
        if (backoff(s) < 0) return -1;
    }
}

int cd_source_open(cd_source *s, const char *url, const char *user, const char *pass,
                   volatile int *abort, const cd_source_opts *o, const char **code, const char **why)
{
    memset(s, 0, sizeof *s);
    s->fd = -1;
    s->abort = abort;
    s->retry_budget_ms = o->retry_budget_ms;
    s->on_net = o->on_net;
    s->ud = o->ud;
    s->stats = o->stats;
    s->size = -1;
    *code = "bad_url";
    *why = NULL;
    if (url[0] == '/') {
        struct stat st;
        s->fd = open(url, O_RDONLY | O_CLOEXEC);
        strcpy(s->host, "(file)");
        if (s->fd < 0) { *code = "source_gone"; *why = "open_failed"; return -1; }
        if (fstat(s->fd, &st) < 0 || !S_ISREG(st.st_mode)) { close(s->fd); s->fd = -1; *why = "not_a_file"; return -1; }
        s->size = st.st_size;
        return 0;
    }
    cd_http_init(&s->http, abort);
    if (o->connect_timeout_ms > 0) s->http.connect_timeout_ms = o->connect_timeout_ms;
    if (o->header_timeout_ms > 0) s->http.header_timeout_ms = o->header_timeout_ms;
    if (o->idle_timeout_ms > 0) s->http.idle_timeout_ms = o->idle_timeout_ms;
    s->deadline = o->deadline_ms;
    if (cd_http_parse_url(&s->http, url, why) != CD_HTTP_OK) return -1;
    if (user && cd_http_set_basic(&s->http, user, pass ? pass : "") < 0) { *why = "auth_fields"; return -1; }
    s->is_http = 1;
    snprintf(s->host, sizeof s->host, "%s", s->http.host);
    if (http_reopen(s) < 0) {
        *code = s->fatal ? s->fatal : "network";
        *why = "open";
        cd_http_close(&s->http);
        return -1;
    }
    return 0;
}

int cd_source_read(cd_source *s, uint8_t *buf, int n)
{
    if (s->abort && *s->abort) return -1;
    if (s->gave_up) return -1; /* budget spent: fail fast, FFmpeg's re-reads must not wait again */
    if (!s->is_http) {
        ssize_t k;
        do k = pread(s->fd, buf, (size_t)n, s->pos); while (k < 0 && errno == EINTR);
        if (k < 0) { s->fatal = "internal"; return -1; }
        s->pos += k;
        return (int)k;
    }
    if (s->size >= 0 && s->pos >= s->size) return 0;
    for (;;) {
        long k;
        if (!s->http_open || s->http.pos != s->pos) {
            if (s->http_open && s->pos > s->http.pos && s->pos - s->http.pos <= SKIP_MAX) {
                uint8_t tmp[16384];
                while (s->http.pos < s->pos) {
                    int64_t want = s->pos - s->http.pos;
                    k = cd_http_read(&s->http, tmp, want > (int64_t)sizeof tmp ? sizeof tmp : (size_t)want);
                    if (k <= 0) { s->http_open = 0; break; }
                }
                if (s->http_open) continue;
            }
            {
                int r = http_reopen(s);
                if (r < 0) return -1;
                if (r > 0) return 0;
            }
        }
        k = cd_http_read(&s->http, buf, (size_t)n);
        if (k > 0) {
            s->pos += k;
            outage_over(s);
            if (s->stats) __atomic_add_fetch(&s->stats->bytes, k, __ATOMIC_RELAXED);
            return (int)k;
        }
        if (k == 0) {
            /* End of this response. A 206 may legally cover less than the open-ended range we
             * asked for: if the resource goes on (size known and not reached, or unknown), ask
             * again from here. A 416 then means the real end. A 200 body is the whole resource. */
            if (s->http.ranged && (s->size < 0 || s->pos < s->size)) {
                s->http_open = 0;
                cd_http_close(&s->http);
                continue;
            }
            return 0;
        }
        if (k == CD_HTTP_E_ABORT) return -1;
        s->http_open = 0; /* dropped mid-body: reopen at s->pos */
        cd_http_close(&s->http);
        note_failure(s, now_ms());
        link_lost(s);
        if (budget_spent(s)) return give_up(s);
        /* one immediate retry after real data; a response that brought no byte waits its turn */
        if (s->attempts >= 2 && backoff(s) < 0) return -1;
    }
}

int64_t cd_source_seek(cd_source *s, int64_t off, int whence)
{
    int64_t np;
    if (whence == CD_AVSEEK_SIZE) return s->size;
    if (whence == SEEK_SET) np = off;
    else if (whence == SEEK_CUR) np = s->pos + off;
    else if (whence == SEEK_END && s->size >= 0) np = s->size + off;
    else return -1;
    if (np < 0) return -1;
    s->pos = np;
    return np;
}

void cd_source_close(cd_source *s)
{
    if (s->fd >= 0) close(s->fd);
    s->fd = -1;
    if (s->is_http) {
        cd_http_close(&s->http);
        cd_wipe(s->http.auth, sizeof s->http.auth); /* credentials do not outlive the session */
        cd_wipe(s->http.path, sizeof s->http.path); /* path + query may carry a token */
    }
    s->http_open = 0;
}
