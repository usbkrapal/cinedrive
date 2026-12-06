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

/* (Re)opens the HTTP connection at s->pos with the retry schedule. 0, 1 (EOF), or -1. */
static int http_reopen(cd_source *s)
{
    static const int BACKOFF[] = { 1000, 2000, 4000, 8000 };
    int attempt = 0, lost = 0;
    int64_t start = now_ms();
    for (;;) {
        int rc = cd_http_open(&s->http, s->pos);
        if (rc == CD_HTTP_OK) {
            s->http_open = 1;
            if (s->http.size >= 0) s->size = s->http.size;
            if (lost && s->on_net) s->on_net(s->ud, 0);
            if (lost) cd_log("net: link back to %s", s->host);
            return 0;
        }
        if (rc == CD_HTTP_E_EOF) { s->http_open = 0; if (lost && s->on_net) s->on_net(s->ud, 0); return 1; }
        if (rc == CD_HTTP_E_ABORT) return -1;
        if (rc != CD_HTTP_E_NET) {
            s->fatal = code_of(rc);
            cd_log("net: %s from %s (not retried)", s->fatal, s->host);
            return -1;
        }
        if (!lost) { lost = 1; cd_log("net: link to %s lost, retrying", s->host); if (s->on_net) s->on_net(s->ud, 1); }
        if (now_ms() - start >= s->retry_budget_ms) { s->fatal = "network"; cd_log("net: giving up on %s", s->host); return -1; }
        {
            int d = attempt < 4 ? BACKOFF[attempt] : 15000;
            int64_t left = s->retry_budget_ms - (now_ms() - start);
            if (d > left) d = (int)(left > 0 ? left : 0);
            attempt++;
            if (sleep_abortable(s, d)) return -1;
        }
    }
}

int cd_source_open(cd_source *s, const char *url, const char *user, const char *pass,
                   volatile int *abort, int retry_budget_ms,
                   cd_net_cb cb, void *ud, const char **code, const char **why)
{
    memset(s, 0, sizeof *s);
    s->fd = -1;
    s->abort = abort;
    s->retry_budget_ms = retry_budget_ms;
    s->on_net = cb;
    s->ud = ud;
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
        if (k > 0) { s->pos += k; return (int)k; }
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
        s->http_open = 0; /* dropped mid-body: reopen at s->pos with backoff */
        cd_http_close(&s->http);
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
