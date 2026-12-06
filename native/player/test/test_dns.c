/* SPDX-License-Identifier: MIT */
/* Lease DNS (src/dns.c): lease parsing, query/response wire format, and lookups against FAKE DNS
 * servers on loopback started here. Names are fixtures (*.fixture.invalid), addresses are from
 * the documentation ranges (RFC 5737). */
#include "check.h"
#include "dns.h"
#include "http.h"

#include <arpa/inet.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static int64_t mono_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static const char *ip(struct in_addr a)
{
    static char s[INET_ADDRSTRLEN];
    return inet_ntop(AF_INET, &a, s, sizeof s);
}

/* --- response builder ------------------------------------------------------------------------ */

typedef struct { uint8_t b[1500]; size_t n; } pkt;

static void put8(pkt *p, unsigned v) { p->b[p->n++] = (uint8_t)v; }
static void put16(pkt *p, unsigned v) { put8(p, v >> 8); put8(p, v & 0xFF); }
static void put32(pkt *p, uint32_t v) { put16(p, v >> 16); put16(p, v & 0xFFFF); }
static void putname(pkt *p, const char *name)
{
    while (*name) {
        const char *dot = strchr(name, '.');
        size_t l = dot ? (size_t)(dot - name) : strlen(name);
        put8(p, (unsigned)l);
        memcpy(p->b + p->n, name, l);
        p->n += l;
        name += l + (dot ? 1 : 0);
    }
    put8(p, 0);
}

/* Header + echoed question (from the query q of length qn) with flags and counts. */
static void head(pkt *p, const uint8_t *q, size_t qn, unsigned flags, unsigned an)
{
    p->n = 0;
    memcpy(p->b, q, qn);
    p->n = qn;
    p->b[2] = (uint8_t)(flags >> 8);
    p->b[3] = (uint8_t)flags;
    p->b[6] = (uint8_t)(an >> 8);
    p->b[7] = (uint8_t)an;
}

static void rr_a(pkt *p, int ptr_to_q, const char *owner, const char *addr, uint32_t ttl)
{
    struct in_addr a;
    if (ptr_to_q) put16(p, 0xC00C); else putname(p, owner);
    put16(p, 1); put16(p, 1); put32(p, ttl); put16(p, 4);
    inet_pton(AF_INET, addr, &a);
    memcpy(p->b + p->n, &a, 4);
    p->n += 4;
}

static void rr_cname(pkt *p, int ptr_to_q, const char *owner, const char *target, uint32_t ttl)
{
    size_t lenpos;
    if (ptr_to_q) put16(p, 0xC00C); else putname(p, owner);
    put16(p, 5); put16(p, 1); put32(p, ttl);
    lenpos = p->n;
    put16(p, 0);
    putname(p, target);
    p->b[lenpos] = (uint8_t)((p->n - lenpos - 2) >> 8);
    p->b[lenpos + 1] = (uint8_t)(p->n - lenpos - 2);
}

static void wire_tests(void)
{
    uint8_t q[300];
    pkt r;
    struct in_addr a[8];
    uint32_t ttl = 0;
    int qn, n;
    const char *name = "Media.Fixture.invalid";

    CHECK(cd_dns_name_ok("media.fixture.invalid"));
    CHECK(cd_dns_name_ok("media.fixture.invalid."));
    CHECK(!cd_dns_name_ok(""));
    CHECK(!cd_dns_name_ok("a..b"));
    CHECK(!cd_dns_name_ok(".a"));
    CHECK(!cd_dns_name_ok("a_b.invalid"));
    CHECK(!cd_dns_name_ok("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.invalid")); /* 64 */
    CHECK(cd_dns_name_ok("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.invalid"));  /* 63 */

    qn = cd_dns_build_query(q, sizeof q, 0xBEEF, name);
    CHECK_EQ_INT(qn, 12 + 1 + 5 + 1 + 7 + 1 + 7 + 1 + 4);
    CHECK(q[0] == 0xBE && q[1] == 0xEF && q[2] == 0x01 && q[3] == 0 && q[5] == 1);
    CHECK(q[12] == 5 && memcmp(q + 13, "Media", 5) == 0 && q[18] == 7);
    CHECK(q[qn - 4] == 0 && q[qn - 3] == 1 && q[qn - 2] == 0 && q[qn - 1] == 1);
    CHECK_EQ_INT(cd_dns_build_query(q, 20, 1, name), -1);
    CHECK_EQ_INT(cd_dns_build_query(q, sizeof q, 1, "bad name"), -1);
    CHECK_EQ_INT(cd_dns_build_query(q, sizeof q, 0xBEEF, "media.fixture.invalid."), qn); /* trailing dot */
    qn = cd_dns_build_query(q, sizeof q, 0xBEEF, name);

    /* two A records, name compression, case-insensitive match */
    head(&r, q, (size_t)qn, 0x8180, 2);
    rr_a(&r, 1, NULL, "192.0.2.10", 300);
    rr_a(&r, 1, NULL, "192.0.2.11", 60);
    n = cd_dns_parse_response(r.b, r.n, 0xBEEF, "media.fixture.INVALID", a, 8, &ttl);
    CHECK_EQ_INT(n, 2);
    CHECK_EQ_STR(ip(a[0]), "192.0.2.10");
    CHECK_EQ_STR(ip(a[1]), "192.0.2.11");
    CHECK_EQ_INT(ttl, 60);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 1, NULL), 1); /* max respected */

    /* wrong id, not a response, other question: not ours */
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEE, name, a, 8, NULL), CD_DNS_E_BAD);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, "other.fixture.invalid", a, 8, NULL), CD_DNS_E_BAD);
    r.b[2] &= 0x7F;
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_BAD);
    /* every truncation of a good answer is malformed, never a crash */
    head(&r, q, (size_t)qn, 0x8180, 2);
    rr_a(&r, 1, NULL, "192.0.2.10", 300);
    rr_a(&r, 1, NULL, "192.0.2.11", 60);
    {
        size_t k;
        int bad = 0;
        for (k = 0; k < r.n; k++) if (cd_dns_parse_response(r.b, k, 0xBEEF, name, a, 8, NULL) > 0) bad++;
        CHECK_EQ_INT(bad, 0);
    }

    /* CNAME chain: name -> cdn1 -> cdn2 (A), plus an unrelated A record that must be ignored */
    head(&r, q, (size_t)qn, 0x8180, 4);
    rr_cname(&r, 1, NULL, "cdn1.fixture.invalid", 30);
    rr_a(&r, 0, "unrelated.fixture.invalid", "198.51.100.1", 300);
    rr_cname(&r, 0, "cdn1.fixture.invalid", "cdn2.fixture.invalid", 300);
    rr_a(&r, 0, "cdn2.fixture.invalid", "198.51.100.7", 300);
    n = cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, &ttl);
    CHECK_EQ_INT(n, 1);
    CHECK_EQ_STR(ip(a[0]), "198.51.100.7");
    CHECK_EQ_INT(ttl, 30);

    /* CNAME loop: bounded, no address */
    head(&r, q, (size_t)qn, 0x8180, 2);
    rr_cname(&r, 1, NULL, "loop.fixture.invalid", 30);
    rr_cname(&r, 0, "loop.fixture.invalid", "media.fixture.invalid", 30);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_NXDOMAIN);

    /* rcodes and TC */
    head(&r, q, (size_t)qn, 0x8183, 0);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_NXDOMAIN);
    head(&r, q, (size_t)qn, 0x8182, 0);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_SERVFAIL);
    head(&r, q, (size_t)qn, 0x8380, 0);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_TRUNC);
    head(&r, q, (size_t)qn, 0x8180, 0); /* NOERROR, no data */
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_NXDOMAIN);

    /* a compression pointer that points forward (or at itself) is refused */
    head(&r, q, (size_t)qn, 0x8180, 1);
    put16(&r, 0xC000 | (unsigned)r.n);
    put16(&r, 1); put16(&r, 1); put32(&r, 1); put16(&r, 4); put32(&r, 0x01020304);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_BAD);
    /* an A record with a bad length is skipped */
    head(&r, q, (size_t)qn, 0x8180, 1);
    put16(&r, 0xC00C); put16(&r, 1); put16(&r, 1); put32(&r, 1); put16(&r, 3); put8(&r, 1); put8(&r, 2); put8(&r, 3);
    CHECK_EQ_INT(cd_dns_parse_response(r.b, r.n, 0xBEEF, name, a, 8, NULL), CD_DNS_E_NXDOMAIN);
}

static void lease_tests(void)
{
    cd_dns_servers sv;
    const char *l1 = "{\"interface\":\"vethuplink\",\"ip\":\"192.0.2.50\",\"prefix\":24,\"router\":\"192.0.2.1\","
                     "\"dns\":[\"192.0.2.53\",\"198.51.100.53:5353\",\"2001:db8::53\",\"[2001:db8::1]:53\",\"x\\\"y\",7,"
                     "\"192.0.2.53\",\"203.0.113.53\",\"203.0.113.54\"],\"leaseSeconds\":3600,\"updated\":\"2026-01-01T00:00:00Z\"}";
    const char *pretty = "{\n  \"dns\": [\n    \"192.0.2.53\"\n  ],\n  \"updated\": 1\n}\n";
    CHECK_EQ_INT(cd_dns_parse_lease(l1, strlen(l1), &sv), 4);
    CHECK_EQ_STR(ip(sv.sa[0].sin_addr), "192.0.2.53");
    CHECK_EQ_INT(ntohs(sv.sa[0].sin_port), 53);
    CHECK_EQ_STR(ip(sv.sa[1].sin_addr), "198.51.100.53");
    CHECK_EQ_INT(ntohs(sv.sa[1].sin_port), 5353);
    CHECK_EQ_STR(ip(sv.sa[2].sin_addr), "203.0.113.53"); /* IPv6, junk, numbers and the duplicate skipped */
    CHECK_EQ_STR(ip(sv.sa[3].sin_addr), "203.0.113.54");
    CHECK_EQ_INT(cd_dns_parse_lease(pretty, strlen(pretty), &sv), 1);
    CHECK_EQ_INT(cd_dns_parse_lease("{\"dns\":[]}", strlen("{\"dns\":[]}"), &sv), 0);
    CHECK_EQ_INT(cd_dns_parse_lease("{\"dns\":\"192.0.2.53\"}", strlen("{\"dns\":\"192.0.2.53\"}"), &sv), 0);
    CHECK_EQ_INT(cd_dns_parse_lease("{\"dns\":[\"192.0.2.53:0\",\"192.0.2.53:65536\",\"192.0.2.53:\",\"192.0.2.256\"]}", strlen("{\"dns\":[\"192.0.2.53:0\",\"192.0.2.53:65536\",\"192.0.2.53:\",\"192.0.2.256\"]}"), &sv), 0);
    CHECK_EQ_INT(cd_dns_parse_lease("{\"dns\":[\"192.0.2.53\"", strlen("{\"dns\":[\"192.0.2.53\""), &sv), 0); /* broken JSON */
    CHECK_EQ_INT(cd_dns_parse_lease("not json", strlen("not json"), &sv), 0);
    CHECK_EQ_INT(cd_dns_read_lease("/nonexistent/fixture-lease.json", &sv), 0);
    CHECK_EQ_INT(cd_dns_read_lease("", &sv), 0);

    CHECK(!cd_http_needs_dns("192.0.2.1"));
    CHECK(!cd_http_needs_dns("::1"));
    CHECK(!cd_http_needs_dns("localhost"));
    CHECK(!cd_http_needs_dns("ts.LOCALHOST"));
    CHECK(cd_http_needs_dns("ts.fixture.invalid"));
    CHECK(cd_http_needs_dns("1.2.3.4.fixture.invalid"));
}

/* --- FAKE DNS server on loopback ------------------------------------------------------------ */

enum { SRV_ANSWER, SRV_SILENT, SRV_SERVFAIL, SRV_NXDOMAIN, SRV_SPOOF_FIRST };

typedef struct {
    int fd, mode, port, queries;
    const char *addr;
    volatile int stop;
    pthread_t th;
} fake_srv;

static void *srv_main(void *arg)
{
    fake_srv *s = arg;
    while (!s->stop) {
        struct pollfd pfd = { s->fd, POLLIN, 0 };
        uint8_t q[512];
        struct sockaddr_in from;
        socklen_t fl = sizeof from;
        ssize_t k;
        pkt r;
        if (poll(&pfd, 1, 50) <= 0) continue;
        k = recvfrom(s->fd, q, sizeof q, 0, (struct sockaddr *)&from, &fl);
        if (k < 17) continue;
        s->queries++;
        if (s->mode == SRV_SILENT) continue;
        if (s->mode == SRV_SPOOF_FIRST) { /* first a reply with another id, then the real one */
            head(&r, q, (size_t)k, 0x8180, 1);
            r.b[0] ^= 0xFF;
            rr_a(&r, 1, NULL, "203.0.113.66", 60);
            sendto(s->fd, r.b, r.n, 0, (struct sockaddr *)&from, fl);
        }
        head(&r, q, (size_t)k, s->mode == SRV_SERVFAIL ? 0x8182 : s->mode == SRV_NXDOMAIN ? 0x8183 : 0x8180,
             s->mode == SRV_ANSWER || s->mode == SRV_SPOOF_FIRST ? 1 : 0);
        if (s->mode == SRV_ANSWER || s->mode == SRV_SPOOF_FIRST) rr_a(&r, 1, NULL, s->addr, 60);
        sendto(s->fd, r.b, r.n, 0, (struct sockaddr *)&from, fl);
    }
    return NULL;
}

static void srv_start(fake_srv *s, int mode, const char *addr)
{
    struct sockaddr_in sa;
    socklen_t sl = sizeof sa;
    memset(s, 0, sizeof *s);
    s->mode = mode;
    s->addr = addr;
    s->fd = socket(AF_INET, SOCK_DGRAM, 0);
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    bind(s->fd, (struct sockaddr *)&sa, sizeof sa);
    getsockname(s->fd, (struct sockaddr *)&sa, &sl);
    s->port = ntohs(sa.sin_port);
    pthread_create(&s->th, NULL, srv_main, s);
}

static void srv_stop(fake_srv *s)
{
    s->stop = 1;
    pthread_join(s->th, NULL);
    close(s->fd);
}

/* A loopback port nobody listens on (ICMP port unreachable -> ECONNREFUSED). */
static int dead_port(void)
{
    struct sockaddr_in sa;
    socklen_t sl = sizeof sa;
    int fd = socket(AF_INET, SOCK_DGRAM, 0), port;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    bind(fd, (struct sockaddr *)&sa, sizeof sa);
    getsockname(fd, (struct sockaddr *)&sa, &sl);
    port = ntohs(sa.sin_port);
    close(fd);
    return port;
}

static void add_server(cd_dns_servers *sv, int port)
{
    struct sockaddr_in *sa = &sv->sa[sv->n++];
    memset(sa, 0, sizeof *sa);
    sa->sin_family = AF_INET;
    sa->sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    sa->sin_port = htons((uint16_t)port);
}

static volatile int g_abort;
static void *abort_later(void *arg)
{
    (void)arg;
    usleep(300 * 1000);
    g_abort = 1;
    return NULL;
}

static void write_lease(const char *path, const char *body)
{
    FILE *f = fopen(path, "w");
    if (!f) return;
    fputs(body, f);
    fclose(f);
}

static void query_tests(void)
{
    fake_srv good, silent, fail, nx, spoof, good2;
    cd_dns_servers sv;
    struct in_addr a[8];
    uint32_t ttl;
    int64_t t0;
    int n;
    pthread_t th;
    char lease[64], body[256];
    int lfd;

    srv_start(&good, SRV_ANSWER, "192.0.2.10");
    srv_start(&silent, SRV_SILENT, NULL);
    srv_start(&fail, SRV_SERVFAIL, NULL);
    srv_start(&nx, SRV_NXDOMAIN, NULL);
    srv_start(&spoof, SRV_SPOOF_FIRST, "192.0.2.12");
    srv_start(&good2, SRV_ANSWER, "192.0.2.20");

    memset(&sv, 0, sizeof sv);
    add_server(&sv, good.port);
    n = cd_dns_query(&sv, "media.fixture.invalid", 3000, NULL, a, 8, &ttl);
    CHECK_EQ_INT(n, 1);
    CHECK_EQ_STR(ip(a[0]), "192.0.2.10");

    /* dead, SERVFAIL and silent servers first: the next server answers */
    memset(&sv, 0, sizeof sv);
    add_server(&sv, dead_port());
    add_server(&sv, fail.port);
    add_server(&sv, silent.port);
    add_server(&sv, good.port);
    t0 = mono_ms();
    n = cd_dns_query(&sv, "media.fixture.invalid", 5000, NULL, a, 8, &ttl);
    CHECK_EQ_INT(n, 1);
    CHECK(mono_ms() - t0 >= 1400 && mono_ms() - t0 < 2500); /* one 1.5 s wait for the silent one */

    /* a reply with another id is ignored, the real one taken */
    memset(&sv, 0, sizeof sv);
    add_server(&sv, spoof.port);
    n = cd_dns_query(&sv, "media.fixture.invalid", 3000, NULL, a, 8, &ttl);
    CHECK_EQ_INT(n, 1);
    CHECK_EQ_STR(ip(a[0]), "192.0.2.12");

    /* NXDOMAIN is an answer: no further servers */
    memset(&sv, 0, sizeof sv);
    add_server(&sv, nx.port);
    add_server(&sv, good.port);
    CHECK_EQ_INT(cd_dns_query(&sv, "media.fixture.invalid", 3000, NULL, a, 8, &ttl), CD_DNS_E_NXDOMAIN);

    /* only a silent server: the overall timeout holds */
    memset(&sv, 0, sizeof sv);
    add_server(&sv, silent.port);
    t0 = mono_ms();
    CHECK_EQ_INT(cd_dns_query(&sv, "media.fixture.invalid", 800, NULL, a, 8, &ttl), CD_DNS_E_FAIL);
    CHECK(mono_ms() - t0 >= 750 && mono_ms() - t0 < 1300);

    /* abort while waiting */
    g_abort = 0;
    pthread_create(&th, NULL, abort_later, NULL);
    t0 = mono_ms();
    CHECK_EQ_INT(cd_dns_query(&sv, "media.fixture.invalid", 5000, &g_abort, a, 8, &ttl), CD_DNS_E_ABORT);
    CHECK(mono_ms() - t0 < 800);
    pthread_join(th, NULL);

    /* top level through a lease file: no lease -> system resolver; lease -> its server; a new
     * lease (network switch) is used at once although the old answer is cached */
    snprintf(lease, sizeof lease, "/tmp/cd-test-lease-XXXXXX");
    lfd = mkstemp(lease);
    CHECK(lfd >= 0);
    close(lfd);
    unlink(lease);
    cd_dns_set_lease_path(lease);
    cd_dns_cache_clear();
    CHECK_EQ_INT(cd_dns_lease_lookup("media.fixture.invalid", 2000, NULL, a, 8), CD_DNS_NO_LEASE);
    write_lease(lease, "{\"dns\":[]}");
    CHECK_EQ_INT(cd_dns_lease_lookup("media.fixture.invalid", 2000, NULL, a, 8), CD_DNS_NO_LEASE);
    snprintf(body, sizeof body, "{\"ip\":\"192.0.2.50\",\"dns\":[\"127.0.0.1:%d\"]}", good.port);
    write_lease(lease, body);
    CHECK_EQ_INT(cd_dns_lease_lookup("media.fixture.invalid", 2000, NULL, a, 8), 1);
    CHECK_EQ_STR(ip(a[0]), "192.0.2.10");
    n = good.queries;
    CHECK_EQ_INT(cd_dns_lease_lookup("MEDIA.fixture.invalid", 2000, NULL, a, 8), 1); /* cached */
    CHECK_EQ_INT(good.queries, n);
    snprintf(body, sizeof body, "{\"ip\":\"198.51.100.50\",\"dns\":[\"127.0.0.1:%d\"]}", good2.port);
    write_lease(lease, body);
    CHECK_EQ_INT(cd_dns_lease_lookup("media.fixture.invalid", 2000, NULL, a, 8), 1);
    CHECK_EQ_STR(ip(a[0]), "192.0.2.20");
    snprintf(body, sizeof body, "{\"dns\":[\"127.0.0.1:%d\"]}", silent.port);
    write_lease(lease, body);
    CHECK_EQ_INT(cd_dns_lease_lookup("media.fixture.invalid", 500, NULL, a, 8), CD_DNS_E_FAIL);
    CHECK_EQ_INT(cd_dns_lease_lookup("bad_name.invalid", 500, NULL, a, 8), CD_DNS_E_FAIL);
    cd_dns_set_lease_path("");
    CHECK_EQ_INT(cd_dns_lease_lookup("media.fixture.invalid", 500, NULL, a, 8), CD_DNS_NO_LEASE);
    unlink(lease);

    srv_stop(&good); srv_stop(&silent); srv_stop(&fail); srv_stop(&nx); srv_stop(&spoof); srv_stop(&good2);
}

int main(void)
{
    CHECK_EQ_STR(cd_dns_lease_path(), CD_DNS_DEFAULT_LEASE);
    wire_tests();
    lease_tests();
    query_tests();
    DONE("test_dns");
}
