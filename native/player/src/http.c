/* SPDX-License-Identifier: MIT */
#include "http.h"
#include "dns.h"
#include "log.h"

#include <arpa/inet.h>

#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define SLICE_MS 200

static int64_t now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int64_t cd_http_now_ms(void) { return now_ms(); }

/* timeout_ms clipped to the session deadline (h->deadline, 0 none). */
static int clip_ms(const cd_http *h, int timeout_ms)
{
    int64_t left;
    if (!h->deadline) return timeout_ms;
    left = h->deadline - now_ms();
    if (left < 0) left = 0;
    return left < timeout_ms ? (int)left : timeout_ms;
}

void cd_http_init(cd_http *h, volatile int *abort)
{
    memset(h, 0, sizeof *h);
    h->fd = -1;
    h->size = -1;
    h->body_end = -1;
    h->connect_timeout_ms = 5000;
    h->header_timeout_ms = 60000;
    h->idle_timeout_ms = 15000;
    h->dns_timeout_ms = 10000;
    h->abort = abort;
}

static void b64(const unsigned char *in, size_t n, char *out)
{
    static const char T[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t i, o = 0;
    for (i = 0; i + 2 < n; i += 3) {
        out[o++] = T[in[i] >> 2];
        out[o++] = T[((in[i] & 3) << 4) | (in[i + 1] >> 4)];
        out[o++] = T[((in[i + 1] & 15) << 2) | (in[i + 2] >> 6)];
        out[o++] = T[in[i + 2] & 63];
    }
    if (n - i == 1) {
        out[o++] = T[in[i] >> 2];
        out[o++] = T[(in[i] & 3) << 4];
        out[o++] = '=';
        out[o++] = '=';
    } else if (n - i == 2) {
        out[o++] = T[in[i] >> 2];
        out[o++] = T[((in[i] & 3) << 4) | (in[i + 1] >> 4)];
        out[o++] = T[(in[i + 1] & 15) << 2];
        out[o++] = '=';
    }
    out[o] = '\0';
}

int cd_http_set_basic(cd_http *h, const char *user, const char *pass)
{
    char ui[400];
    size_t ul = strlen(user), pl = strlen(pass);
    h->auth[0] = '\0';
    if (strchr(user, ':') || ul + pl + 1 >= sizeof ui || (ul + pl + 1) * 4 / 3 + 4 >= sizeof h->auth) return -1;
    memcpy(ui, user, ul);
    ui[ul] = ':';
    memcpy(ui + ul + 1, pass, pl);
    b64((const unsigned char *)ui, ul + pl + 1, h->auth);
    cd_wipe(ui, sizeof ui);
    return 0;
}

int cd_http_parse_url(cd_http *h, const char *url, const char **why)
{
    const char *p, *auth_end, *hp, *host_end, *path;
    size_t i, n = strlen(url);
    int v6;
    *why = "bad_url";
    for (i = 0; i < n; i++) {
        unsigned char c = (unsigned char)url[i];
        if (c <= 0x20 || c >= 0x7F) return CD_HTTP_E_URL; /* spaces, controls, raw non-ASCII */
    }
    if (strncasecmp(url, "https://", 8) == 0) { *why = "https_unsupported"; return CD_HTTP_E_URL; }
    if (strncasecmp(url, "http://", 7) != 0) { *why = "scheme"; return CD_HTTP_E_URL; }
    p = url + 7;
    path = p + strcspn(p, "/?#");
    auth_end = memchr(p, '@', (size_t)(path - p));
    /* Credentials never travel in the URL (ARCHITECTURE §9.4, ADR-0023): Core passes them as
     * separate fields on player-ctl.sock (cd_http_set_basic). */
    if (auth_end) { *why = "userinfo"; return CD_HTTP_E_URL; }
    hp = p;
    v6 = *hp == '[';
    if (v6) {
        host_end = memchr(hp, ']', (size_t)(path - hp));
        if (!host_end || host_end == hp + 1 || (size_t)(host_end - hp - 1) >= sizeof h->host) return CD_HTTP_E_URL;
        memcpy(h->host, hp + 1, (size_t)(host_end - hp - 1));
        h->host[host_end - hp - 1] = '\0';
        host_end++;
    } else {
        host_end = hp;
        while (host_end < path && *host_end != ':') host_end++;
        if (host_end == hp || (size_t)(host_end - hp) >= sizeof h->host) return CD_HTTP_E_URL;
        memcpy(h->host, hp, (size_t)(host_end - hp));
        h->host[host_end - hp] = '\0';
        for (i = 0; h->host[i]; i++) {
            char c = h->host[i];
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '.'))
                return CD_HTTP_E_URL;
        }
    }
    if (host_end < path && *host_end == ':') {
        const char *q = host_end + 1;
        long port = 0;
        if (q == path || path - q > 5) return CD_HTTP_E_URL;
        for (; q < path; q++) {
            if (*q < '0' || *q > '9') return CD_HTTP_E_URL;
            port = port * 10 + (*q - '0');
        }
        if (port < 1 || port > 65535) return CD_HTTP_E_URL;
        snprintf(h->port, sizeof h->port, "%u", (unsigned)port & 0xFFFFu); /* 1..65535 checked above */
    } else if (host_end == path) {
        strcpy(h->port, "80");
    } else {
        return CD_HTTP_E_URL;
    }
    if (v6) snprintf(h->hosthdr, sizeof h->hosthdr, "[%s]:%s", h->host, h->port);
    else snprintf(h->hosthdr, sizeof h->hosthdr, "%s:%s", h->host, h->port);
    /* Path + query, fragment dropped. */
    {
        size_t plen = strcspn(path, "#");
        if (plen + 2 > sizeof h->path) return CD_HTTP_E_URL;
        if (*path != '/') { h->path[0] = '/'; memcpy(h->path + 1, path, plen); h->path[plen + 1] = '\0'; }
        else { memcpy(h->path, path, plen); h->path[plen] = '\0'; }
    }
    *why = NULL;
    return CD_HTTP_OK;
}

void cd_http_close(cd_http *h)
{
    if (h->fd >= 0) close(h->fd);
    h->fd = -1;
    h->blen = h->boff = 0;
}

/* Waits for `events` on fd in slices, honouring abort. Returns 1 ready, 0 timeout, <0 error. */
static int wait_fd(cd_http *h, short events, int timeout_ms)
{
    int64_t deadline = now_ms() + clip_ms(h, timeout_ms);
    for (;;) {
        struct pollfd pfd;
        int64_t left = deadline - now_ms();
        int r;
        if (h->abort && *h->abort) return CD_HTTP_E_ABORT;
        if (left <= 0) return 0;
        pfd.fd = h->fd;
        pfd.events = events;
        pfd.revents = 0;
        r = poll(&pfd, 1, left < SLICE_MS ? (int)left : SLICE_MS);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) return CD_HTTP_E_NET;
        if (r > 0) return 1;
    }
}

/* --- DNS with a timeout ---------------------------------------------------------------------
 * getaddrinfo has no timeout and cannot be interrupted. It runs in a detached helper thread; the
 * caller waits in short slices, honouring abort and the deadline, and walks away if it must. The
 * job is reference-counted so whichever side finishes last frees it. Abandoned lookups are capped
 * so a dead resolver cannot pile up threads. */

#define DNS_MAX_INFLIGHT 4

typedef struct {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int refs, done, rc;
    struct addrinfo *res;
    char host[256], port[8];
} dns_job;

static pthread_mutex_t g_dns_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_dns_inflight;

static void dns_unref(dns_job *j)
{
    int last;
    pthread_mutex_lock(&j->mu);
    last = --j->refs == 0;
    pthread_mutex_unlock(&j->mu);
    if (!last) return;
    if (j->res) freeaddrinfo(j->res);
    pthread_mutex_destroy(&j->mu);
    pthread_cond_destroy(&j->cv);
    free(j);
}

static void *dns_main(void *arg)
{
    dns_job *j = arg;
    struct addrinfo hints, *res = NULL;
    int rc;
    memset(&hints, 0, sizeof hints);
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    rc = getaddrinfo(j->host, j->port, &hints, &res);
    pthread_mutex_lock(&j->mu);
    j->rc = rc;
    j->res = rc == 0 ? res : NULL;
    j->done = 1;
    pthread_cond_broadcast(&j->cv);
    pthread_mutex_unlock(&j->mu);
    pthread_mutex_lock(&g_dns_mu);
    g_dns_inflight--;
    pthread_mutex_unlock(&g_dns_mu);
    dns_unref(j);
    return NULL;
}

int cd_http_resolve(const char *host, const char *port, int timeout_ms, volatile int *abort, struct addrinfo **res)
{
    dns_job *j;
    pthread_t th;
    pthread_attr_t at;
    pthread_condattr_t ca;
    int64_t deadline = now_ms() + timeout_ms;
    int rc = CD_HTTP_E_NET, started;
    *res = NULL;
    pthread_mutex_lock(&g_dns_mu);
    if (g_dns_inflight >= DNS_MAX_INFLIGHT) { pthread_mutex_unlock(&g_dns_mu); return CD_HTTP_E_NET; }
    g_dns_inflight++;
    pthread_mutex_unlock(&g_dns_mu);
    j = calloc(1, sizeof *j);
    if (!j) goto fail_count;
    snprintf(j->host, sizeof j->host, "%s", host);
    snprintf(j->port, sizeof j->port, "%s", port);
    j->refs = 2;
    pthread_mutex_init(&j->mu, NULL);
    pthread_condattr_init(&ca);
    pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
    pthread_cond_init(&j->cv, &ca);
    pthread_condattr_destroy(&ca);
    pthread_attr_init(&at);
    pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
    started = pthread_create(&th, &at, dns_main, j) == 0;
    pthread_attr_destroy(&at);
    if (!started) { j->refs = 1; dns_unref(j); goto fail_count; }
    pthread_mutex_lock(&j->mu);
    for (;;) {
        struct timespec ts;
        int64_t left;
        if (j->done) {
            if (j->rc == 0) { *res = j->res; j->res = NULL; rc = CD_HTTP_OK; }
            break;
        }
        if (abort && *abort) { rc = CD_HTTP_E_ABORT; break; }
        left = deadline - now_ms();
        if (left <= 0) break; /* timeout: retriable network error */
        if (left > 100) left = 100;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        ts.tv_nsec += (long)left * 1000000L;
        ts.tv_sec += ts.tv_nsec / 1000000000L;
        ts.tv_nsec %= 1000000000L;
        pthread_cond_timedwait(&j->cv, &j->mu, &ts);
    }
    pthread_mutex_unlock(&j->mu);
    dns_unref(j);
    return rc;
fail_count:
    pthread_mutex_lock(&g_dns_mu);
    g_dns_inflight--;
    pthread_mutex_unlock(&g_dns_mu);
    return CD_HTTP_E_NET;
}

/* One connect attempt with a timeout. CD_HTTP_OK (h->fd open), CD_HTTP_E_ABORT, or CD_HTTP_E_NET. */
static int connect_one(cd_http *h, int family, int socktype, int proto, const struct sockaddr *sa, socklen_t salen)
{
    int r, err = 0;
    socklen_t el = sizeof err;
    h->fd = socket(family, socktype | SOCK_CLOEXEC | SOCK_NONBLOCK, proto);
    if (h->fd < 0) return CD_HTTP_E_NET;
    r = connect(h->fd, sa, salen);
    if (r < 0 && errno != EINPROGRESS) { cd_http_close(h); return CD_HTTP_E_NET; }
    if (r < 0) {
        r = wait_fd(h, POLLOUT, h->connect_timeout_ms);
        if (r == CD_HTTP_E_ABORT) { cd_http_close(h); return r; }
        if (r <= 0 || getsockopt(h->fd, SOL_SOCKET, SO_ERROR, &err, &el) < 0 || err) { cd_http_close(h); return CD_HTTP_E_NET; }
    }
    return CD_HTTP_OK;
}

/* A name the system resolver must answer: IP literals and localhost need no DNS server at all. */
int cd_http_needs_dns(const char *host)
{
    unsigned char a[16];
    size_t n = strlen(host);
    if (inet_pton(AF_INET, host, a) == 1 || inet_pton(AF_INET6, host, a) == 1) return 0;
    if (strcasecmp(host, "localhost") == 0 || strcasecmp(host, "localhost.") == 0) return 0;
    if (n > 10 && strcasecmp(host + n - 10, ".localhost") == 0) return 0;
    return 1;
}

static int do_connect(cd_http *h)
{
    struct addrinfo *res = NULL, *ai;
    int rc, budget = clip_ms(h, h->dns_timeout_ms);
    h->why = "dns";
    if (cd_http_needs_dns(h->host)) {
        /* On the head unit the system resolver answers no internet names: ask the mgu-uplink
         * lease's DNS servers first (dns.h). No lease: the system resolver, as before. */
        struct in_addr ips[CD_DNS_MAX_ADDRS];
        int64_t t0 = now_ms();
        int n = cd_dns_lease_lookup(h->host, budget * 3 / 4, h->abort, ips, CD_DNS_MAX_ADDRS), i;
        if (n == CD_DNS_E_ABORT) return CD_HTTP_E_ABORT;
        if (n > 0) {
            struct sockaddr_in sa;
            rc = CD_HTTP_E_NET;
            for (i = 0; i < n; i++) {
                memset(&sa, 0, sizeof sa);
                sa.sin_family = AF_INET;
                sa.sin_port = htons((uint16_t)atoi(h->port));
                sa.sin_addr = ips[i];
                h->why = "connect";
                rc = connect_one(h, AF_INET, SOCK_STREAM, 0, (const struct sockaddr *)&sa, sizeof sa);
                if (rc != CD_HTTP_E_NET) break;
            }
            return rc;
        }
        if (n != CD_DNS_NO_LEASE) {
            budget -= (int)(now_ms() - t0);
            cd_log("dns: %s: no address from the uplink lease's DNS (%s), trying the system resolver", h->host,
                   n == CD_DNS_E_NXDOMAIN ? "no such name" : "no answer");
            if (budget < 500) return CD_HTTP_E_NET;
        }
    }
    if (budget <= 0) return CD_HTTP_E_NET;
    rc = cd_http_resolve(h->host, h->port, budget, h->abort, &res);
    if (rc != CD_HTTP_OK) return rc;
    rc = CD_HTTP_E_NET;
    h->why = "connect";
    for (ai = res; ai; ai = ai->ai_next) {
        rc = connect_one(h, ai->ai_family, ai->ai_socktype, ai->ai_protocol, ai->ai_addr, ai->ai_addrlen);
        if (rc != CD_HTTP_E_NET) break;
    }
    freeaddrinfo(res);
    return rc;
}

static int send_all(cd_http *h, const char *s, size_t n)
{
    while (n) {
        ssize_t k = send(h->fd, s, n, MSG_NOSIGNAL);
        if (k < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            int r = wait_fd(h, POLLOUT, h->idle_timeout_ms);
            if (r <= 0) return r == CD_HTTP_E_ABORT ? r : CD_HTTP_E_NET;
            continue;
        }
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return CD_HTTP_E_NET;
        s += k;
        n -= (size_t)k;
    }
    return CD_HTTP_OK;
}

/* Reads more bytes into buf (appending), waiting at most timeout_ms for them. Returns >0, 0 on
 * close, <0 error (CD_HTTP_E_NET with h->why "stalled" on a timeout, "recv" on a socket error). */
static long fill(cd_http *h, int timeout_ms)
{
    for (;;) {
        ssize_t k;
        int r;
        if (h->blen >= sizeof h->buf) return CD_HTTP_E_PROTO;
        k = recv(h->fd, h->buf + h->blen, sizeof h->buf - h->blen, 0);
        if (k > 0) { h->blen += (size_t)k; return k; }
        if (k == 0) return 0;
        if (errno == EINTR) continue;
        if (errno != EAGAIN && errno != EWOULDBLOCK) { h->why = "recv"; return CD_HTTP_E_NET; }
        r = wait_fd(h, POLLIN, timeout_ms);
        if (r == CD_HTTP_E_ABORT) return r;
        if (r <= 0) { h->why = r == 0 ? "stalled" : "recv"; return CD_HTTP_E_NET; } /* read stall */
    }
}

static const char *hdr_value(char *line, const char *name)
{
    size_t n = strlen(name);
    if (strncasecmp(line, name, n) != 0 || line[n] != ':') return NULL;
    line += n + 1;
    while (*line == ' ' || *line == '\t') line++;
    return line;
}

int cd_http_open(cd_http *h, int64_t off)
{
    char req[3072];
    int n, rc, status = 0, chunked = 0;
    int64_t clen = -1, cr_start = -1, cr_end = -1, cr_total = -1;
    char *hend, *line;
    int64_t hdr_deadline;
    cd_http_close(h);
    h->body_end = -1;
    h->ranged = 0;
    h->status = 0;
    if ((rc = do_connect(h)) != CD_HTTP_OK) { if (rc == CD_HTTP_E_ABORT) h->why = "aborted"; return rc; }
    n = snprintf(req, sizeof req,
                 "GET %s HTTP/1.1\r\nHost: %s\r\nRange: bytes=%lld-\r\nUser-Agent: cinedrive-playerd/0\r\n"
                 "Accept-Encoding: identity\r\nConnection: close\r\n%s%s%s\r\n",
                 h->path, h->hosthdr, (long long)off,
                 h->auth[0] ? "Authorization: Basic " : "", h->auth, h->auth[0] ? "\r\n" : "");
    if (n < 0 || (size_t)n >= sizeof req) { cd_http_close(h); h->why = "url"; return CD_HTTP_E_URL; }
    h->why = "send";
    rc = send_all(h, req, (size_t)n);
    cd_wipe(req, sizeof req); /* drop the auth copy (cd_wipe: not optimised away) */
    if (rc != CD_HTTP_OK) { cd_http_close(h); if (rc == CD_HTTP_E_ABORT) h->why = "aborted"; return rc; }
    /* Read the header block (bounded by buf). The first header byte may take long: TorrServer
     * answers a Range request only once the piece is there (header_timeout_ms, 60 s); once the
     * header has started, the idle timeout (15 s) applies between bytes. */
    hdr_deadline = now_ms() + h->header_timeout_ms;
    for (;;) {
        long k;
        int64_t left;
        hend = memmem(h->buf, h->blen, "\r\n\r\n", 4);
        if (hend) break;
        if (h->blen >= 16384) { cd_http_close(h); h->why = "proto"; return CD_HTTP_E_PROTO; }
        left = h->blen ? h->idle_timeout_ms : hdr_deadline - now_ms();
        if (left < 0) left = 0;
        k = fill(h, (int)left);
        if (k == 0) h->why = "closed";
        else if (k < 0 && h->why && strcmp(h->why, "stalled") == 0) h->why = "no_headers";
        if (k <= 0) { cd_http_close(h); if (k == CD_HTTP_E_ABORT) h->why = "aborted"; return k == CD_HTTP_E_ABORT ? (int)k : CD_HTTP_E_NET; }
    }
    *hend = '\0';
    line = (char *)h->buf;
    if (sscanf(line, "HTTP/1.%*d %d", &status) != 1) { cd_http_close(h); h->why = "proto"; return CD_HTTP_E_PROTO; }
    h->status = status;
    h->why = "http_status";
    line = strstr(line, "\r\n");
    while (line) {
        const char *v;
        char *next;
        line += 2;
        next = strstr(line, "\r\n");
        if (next) *next = '\0';
        if ((v = hdr_value(line, "Content-Length"))) clen = strtoll(v, NULL, 10);
        else if ((v = hdr_value(line, "Transfer-Encoding"))) chunked = strcasestr(v, "chunked") != NULL;
        else if ((v = hdr_value(line, "Content-Range"))) {
            long long a, b;
            char tot[32];
            if (sscanf(v, "bytes %lld-%lld/%31s", &a, &b, tot) == 3) {
                cr_start = a; cr_end = b;
                cr_total = strcmp(tot, "*") == 0 ? -1 : strtoll(tot, NULL, 10);
            }
        }
        line = next;
    }
    h->boff = (size_t)(hend + 4 - (char *)h->buf);
    memmove(h->buf, h->buf + h->boff, h->blen - h->boff);
    h->blen -= h->boff;
    h->boff = 0;
    if (status == 401) { cd_http_close(h); return CD_HTTP_E_AUTH; }
    /* TorrServer answers 403 for a file larger than its MaxSize (API_COMPATIBILITY §1.4): the server
     * refuses this file, the credentials are fine (spec-3) */
    if (status == 403) { cd_http_close(h); return CD_HTTP_E_FORBIDDEN; }
    if (status == 404 || status == 410) { cd_http_close(h); return CD_HTTP_E_GONE; }
    if (status == 416) { cd_http_close(h); return CD_HTTP_E_EOF; }
    if (status >= 500) { cd_http_close(h); return CD_HTTP_E_NET; }
    h->why = "proto";
    if (chunked) { cd_http_close(h); return CD_HTTP_E_PROTO; }
    if (status == 206) {
        if (cr_start != off || cr_end < cr_start) { cd_http_close(h); return CD_HTTP_E_PROTO; }
        h->body_end = cr_end + 1;
        h->ranged = 1;
        if (cr_total >= 0) h->size = cr_total;
    } else if (status == 200 && off == 0) {
        h->body_end = clen >= 0 ? clen : -1;
        if (clen >= 0) h->size = clen;
    } else {
        /* 200 for off > 0 means no Range support; 3xx redirects are not followed. */
        cd_http_close(h);
        return CD_HTTP_E_PROTO;
    }
    h->pos = off;
    h->why = NULL;
    return CD_HTTP_OK;
}

long cd_http_read(cd_http *h, uint8_t *dst, size_t n)
{
    size_t avail;
    if (h->fd < 0) { h->why = "closed"; return CD_HTTP_E_NET; }
    if (h->body_end >= 0) {
        if (h->pos >= h->body_end) return 0;
        if ((int64_t)n > h->body_end - h->pos) n = (size_t)(h->body_end - h->pos);
    }
    if (h->blen == h->boff) {
        long k;
        h->blen = h->boff = 0;
        k = fill(h, h->idle_timeout_ms);
        if (k == CD_HTTP_E_ABORT) h->why = "aborted";
        if (k < 0) return k;
        if (k == 0 && h->body_end >= 0) h->why = "closed";
        if (k == 0) return h->body_end >= 0 ? CD_HTTP_E_NET : 0; /* closed early vs. end of body */
    }
    avail = h->blen - h->boff;
    if (n > avail) n = avail;
    memcpy(dst, h->buf + h->boff, n);
    h->boff += n;
    h->pos += (int64_t)n;
    return (long)n;
}
