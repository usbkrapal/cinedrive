/* SPDX-License-Identifier: MIT */
/* HTTP client and source timeouts against a scripted loopback server (FIXTURE, started here):
 * first-header wait vs. idle timeout, header never sent, the session deadline, a mid-body stall,
 * connection refused, the retry budget kept across reads (fail fast once spent), backoff when a
 * server answers 206 and closes without a body byte, and the budget capping a header wait. */
#include "check.h"
#include "http.h"
#include "source.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define TOTAL 1000

typedef struct {
    int hdr_delay_ms;  /* wait before the response header */
    int stall_after;   /* body bytes to send before stalling (-1: send everything) */
    int never;         /* never answer */
    int drop;          /* close instead of stalling after stall_after bytes */
} step;

static step g_script[8];
static int g_nscript, g_conns;
static int g_lfd, g_port;
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;

static int64_t now_ms(void) { return cd_http_now_ms(); }

/* Waits up to ms for the peer to close (1) or until the time is over (0). */
static int wait_close(int fd, int ms)
{
    int64_t end = now_ms() + ms;
    for (;;) {
        struct pollfd p = { fd, POLLIN, 0 };
        char b[512];
        int64_t left = end - now_ms();
        if (left <= 0) return 0;
        if (poll(&p, 1, (int)(left > 100 ? 100 : left)) > 0) {
            ssize_t k = recv(fd, b, sizeof b, 0);
            if (k <= 0) return 1;
        }
    }
}

static void *server_main(void *arg)
{
    (void)arg;
    for (;;) {
        char req[2048];
        size_t n = 0;
        long long start = 0;
        step st;
        const char *r;
        int fd = accept(g_lfd, NULL, NULL);
        if (fd < 0) return NULL;
        pthread_mutex_lock(&g_mu);
        st = g_script[g_conns < g_nscript ? g_conns : g_nscript - 1];
        g_conns++;
        pthread_mutex_unlock(&g_mu);
        while (n < sizeof req - 1 && !memmem(req, n, "\r\n\r\n", 4)) {
            ssize_t k = recv(fd, req + n, sizeof req - 1 - n, 0);
            if (k <= 0) break;
            n += (size_t)k;
        }
        req[n] = '\0';
        if ((r = strstr(req, "Range: bytes="))) start = atoll(r + 13);
        if (st.never) { wait_close(fd, 60000); close(fd); continue; }
        if (st.hdr_delay_ms && wait_close(fd, st.hdr_delay_ms)) { close(fd); continue; }
        {
            char hdr[256], body[TOTAL];
            int i, len = TOTAL - (int)start, send_n;
            for (i = 0; i < TOTAL; i++) body[i] = (char)(i & 0xff);
            snprintf(hdr, sizeof hdr, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes %lld-%d/%d\r\n"
                     "Content-Length: %d\r\nConnection: close\r\n\r\n", start, TOTAL - 1, TOTAL, len);
            send_n = st.stall_after >= 0 && st.stall_after < len ? st.stall_after : len;
            if (send(fd, hdr, strlen(hdr), MSG_NOSIGNAL) < 0) { close(fd); continue; }
            if (send_n > 0 && send(fd, body + start, (size_t)send_n, MSG_NOSIGNAL) < 0) { close(fd); continue; }
            if (send_n < len && !st.drop) wait_close(fd, 60000);
        }
        close(fd);
    }
}

static void script(const step *s, int n)
{
    pthread_mutex_lock(&g_mu);
    memcpy(g_script, s, sizeof *s * (size_t)n);
    g_nscript = n;
    g_conns = 0;
    pthread_mutex_unlock(&g_mu);
}

static cd_http h;

static void http_setup(int header_ms, int idle_ms)
{
    const char *why;
    char url[64];
    snprintf(url, sizeof url, "http://127.0.0.1:%d/fixture", g_port);
    cd_http_init(&h, NULL);
    cd_http_parse_url(&h, url, &why);
    h.header_timeout_ms = header_ms;
    h.idle_timeout_ms = idle_ms;
}

static void test_slow_headers_ok(void)
{
    step s[] = { { 600, -1, 0, 0 } };
    uint8_t buf[TOTAL];
    long got = 0, k;
    int i, bad = 0;
    script(s, 1);
    http_setup(1500, 200); /* the first header byte may take longer than the idle timeout */
    CHECK_EQ_INT(cd_http_open(&h, 0), CD_HTTP_OK);
    CHECK_EQ_INT(h.status, 206);
    while ((k = cd_http_read(&h, buf + got, sizeof buf - (size_t)got)) > 0) got += k;
    CHECK_EQ_INT(got, TOTAL);
    for (i = 0; i < got; i++) bad += buf[i] != (uint8_t)(i & 0xff);
    CHECK_EQ_INT(bad, 0);
    cd_http_close(&h);
}

static void test_no_headers(void)
{
    step s[] = { { 0, -1, 1, 0 } };
    int64_t t0;
    script(s, 1);
    http_setup(400, 200);
    t0 = now_ms();
    CHECK_EQ_INT(cd_http_open(&h, 0), CD_HTTP_E_NET);
    CHECK_EQ_STR(h.why, "no_headers");
    CHECK(now_ms() - t0 >= 350 && now_ms() - t0 < 1500);
    cd_http_close(&h);
}

static void test_deadline_caps_header_wait(void)
{
    step s[] = { { 0, -1, 1, 0 } };
    int64_t t0;
    script(s, 1);
    http_setup(5000, 5000);
    t0 = now_ms();
    h.deadline = t0 + 300;
    CHECK_EQ_INT(cd_http_open(&h, 0), CD_HTTP_E_NET);
    CHECK_EQ_STR(h.why, "no_headers");
    CHECK(now_ms() - t0 < 1200);
    cd_http_close(&h);
}

static void test_mid_body_stall(void)
{
    step s[] = { { 0, 100, 0, 0 } };
    uint8_t buf[TOTAL];
    long got = 0, k;
    script(s, 1);
    http_setup(1000, 300);
    CHECK_EQ_INT(cd_http_open(&h, 0), CD_HTTP_OK);
    while ((k = cd_http_read(&h, buf + got, sizeof buf - (size_t)got)) > 0) got += k;
    CHECK_EQ_INT(got, 100);
    CHECK_EQ_INT(k, CD_HTTP_E_NET);
    CHECK_EQ_STR(h.why, "stalled");
    cd_http_close(&h);
}

static void test_refused(void)
{
    const char *why;
    struct sockaddr_in sa;
    socklen_t sl = sizeof sa;
    char url[64];
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    bind(fd, (struct sockaddr *)&sa, sizeof sa);
    getsockname(fd, (struct sockaddr *)&sa, &sl);
    close(fd); /* nobody listens on this port now */
    snprintf(url, sizeof url, "http://127.0.0.1:%d/fixture", ntohs(sa.sin_port));
    cd_http_init(&h, NULL);
    cd_http_parse_url(&h, url, &why);
    CHECK_EQ_INT(cd_http_open(&h, 0), CD_HTTP_E_NET);
    CHECK_EQ_STR(h.why, "connect");
}

static cd_source src;

static void test_budget_across_reads(void)
{
    /* first request: 100 bytes then a stall; every later request: no header at all */
    step s[] = { { 0, 100, 0, 0 }, { 0, -1, 1, 0 } };
    cd_source_opts o;
    cd_net_stats st;
    const char *code, *why;
    char url[64], detail[160];
    uint8_t buf[TOTAL];
    int64_t t0;
    int r;
    script(s, 2);
    memset(&o, 0, sizeof o);
    memset(&st, 0, sizeof st);
    o.retry_budget_ms = 1500;
    o.header_timeout_ms = 200;
    o.idle_timeout_ms = 200;
    o.stats = &st;
    snprintf(url, sizeof url, "http://127.0.0.1:%d/fixture", g_port);
    CHECK_EQ_INT(cd_source_open(&src, url, NULL, NULL, NULL, &o, &code, &why), 0);
    r = cd_source_read(&src, buf, 100);
    CHECK_EQ_INT(r, 100);
    CHECK_EQ_INT(st.bytes, 100);
    t0 = now_ms();
    r = cd_source_read(&src, buf, 100); /* stall, then reopen attempts without a header */
    CHECK_EQ_INT(r, -1);
    CHECK(now_ms() - t0 >= 1400 && now_ms() - t0 < 4000);
    CHECK_EQ_STR(src.fatal, "network");
    CHECK(src.gave_up);
    CHECK(src.attempts >= 2);
    cd_source_net_detail(&src, detail, sizeof detail);
    CHECK_EQ_STR(detail, "no_headers head 100");
    /* FFmpeg reads again (same offset, another offset): fails at once, no new wait */
    t0 = now_ms();
    CHECK_EQ_INT(cd_source_read(&src, buf, 100), -1);
    CHECK_EQ_INT(cd_source_seek(&src, 900, SEEK_SET), 900);
    CHECK_EQ_INT(cd_source_read(&src, buf, 100), -1);
    CHECK(now_ms() - t0 < 100);
    cd_source_close(&src);
}

static void test_open_deadline(void)
{
    step s[] = { { 0, -1, 1, 0 } };
    cd_source_opts o;
    const char *code, *why;
    char url[64], detail[160];
    int64_t t0 = now_ms();
    script(s, 1);
    memset(&o, 0, sizeof o);
    o.retry_budget_ms = 60000;
    o.header_timeout_ms = 60000;
    o.deadline_ms = t0 + 700; /* the session's Resolving + Connecting cap */
    snprintf(url, sizeof url, "http://127.0.0.1:%d/fixture", g_port);
    CHECK_EQ_INT(cd_source_open(&src, url, NULL, NULL, NULL, &o, &code, &why), -1);
    CHECK_EQ_STR(code, "network");
    CHECK(now_ms() - t0 >= 650 && now_ms() - t0 < 2000);
    cd_source_net_detail(&src, detail, sizeof detail);
    CHECK_EQ_STR(detail, "no_headers head 0");
    cd_source_close(&src);
}

static int g_lost, g_back;
static void on_net(void *ud, int lost) { (void)ud; if (lost) g_lost++; else g_back++; }

static int conns(void)
{
    int n;
    pthread_mutex_lock(&g_mu);
    n = g_conns;
    pthread_mutex_unlock(&g_mu);
    return n;
}

static void test_headers_then_close_backs_off(void)
{
    step s[] = { { 0, 0, 0, 1 }, { 0, 0, 0, 1 }, { 0, -1, 0, 0 } };
    cd_source_opts o;
    cd_net_stats st;
    const char *code, *why;
    char url[64], detail[160];
    uint8_t buf[TOTAL];
    int64_t t0;
    memset(&o, 0, sizeof o);
    memset(&st, 0, sizeof st);
    o.on_net = on_net;
    o.stats = &st;
    snprintf(url, sizeof url, "http://127.0.0.1:%d/fixture", g_port);
    /* every response is a 206 header and a close: immediate retry, then 1 s, 2 s, the rest */
    script(s, 1);
    o.retry_budget_ms = 3500;
    g_lost = g_back = 0;
    CHECK_EQ_INT(cd_source_open(&src, url, NULL, NULL, NULL, &o, &code, &why), 0);
    t0 = now_ms();
    CHECK_EQ_INT(cd_source_read(&src, buf, 100), -1);
    CHECK(now_ms() - t0 >= 3400 && now_ms() - t0 < 6000);
    CHECK(conns() >= 3 && conns() <= 5);
    CHECK_EQ_INT(g_lost, 1);
    CHECK_EQ_INT(g_back, 0);
    cd_source_net_detail(&src, detail, sizeof detail);
    CHECK_EQ_STR(detail, "closed head 0");
    cd_source_close(&src);
    /* the third response has a body: one lost / back pair, the outage is over */
    script(s, 3);
    o.retry_budget_ms = 30000;
    g_lost = g_back = 0;
    CHECK_EQ_INT(cd_source_open(&src, url, NULL, NULL, NULL, &o, &code, &why), 0);
    CHECK(cd_source_read(&src, buf, 100) > 0);
    CHECK_EQ_INT(conns(), 3);
    CHECK_EQ_INT(g_lost, 1);
    CHECK_EQ_INT(g_back, 1);
    CHECK_EQ_INT(src.attempts, 0);
    CHECK_EQ_INT(st.wait_since, 0);
    CHECK_EQ_INT(src.http.deadline, 0);
    cd_source_close(&src);
}

static void test_budget_caps_header_wait(void)
{
    /* 100 bytes and a drop, then no header at all: the 60 s header wait ends with the budget */
    step s[] = { { 0, 100, 0, 1 }, { 0, -1, 1, 0 } };
    cd_source_opts o;
    const char *code, *why;
    char url[64], detail[160];
    uint8_t buf[TOTAL];
    int64_t t0;
    script(s, 2);
    memset(&o, 0, sizeof o);
    o.retry_budget_ms = 1000;
    o.header_timeout_ms = 60000;
    snprintf(url, sizeof url, "http://127.0.0.1:%d/fixture", g_port);
    CHECK_EQ_INT(cd_source_open(&src, url, NULL, NULL, NULL, &o, &code, &why), 0);
    CHECK_EQ_INT(cd_source_read(&src, buf, 100), 100);
    t0 = now_ms();
    CHECK_EQ_INT(cd_source_read(&src, buf, 100), -1);
    CHECK(now_ms() - t0 >= 900 && now_ms() - t0 < 3000);
    cd_source_net_detail(&src, detail, sizeof detail);
    CHECK_EQ_STR(detail, "no_headers head 100");
    cd_source_close(&src);
}

int main(void)
{
    struct sockaddr_in sa;
    socklen_t sl = sizeof sa;
    pthread_t th;
    g_lfd = socket(AF_INET, SOCK_STREAM, 0);
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(g_lfd, (struct sockaddr *)&sa, sizeof sa) < 0 || listen(g_lfd, 8) < 0) { perror("server"); return 1; }
    getsockname(g_lfd, (struct sockaddr *)&sa, &sl);
    g_port = ntohs(sa.sin_port);
    pthread_create(&th, NULL, server_main, NULL);
    pthread_detach(th);
    test_slow_headers_ok();
    test_no_headers();
    test_deadline_caps_header_wait();
    test_mid_body_stall();
    test_refused();
    test_budget_across_reads();
    test_open_deadline();
    test_headers_then_close_backs_off();
    test_budget_caps_header_wait();
    DONE("net_timeouts");
}
