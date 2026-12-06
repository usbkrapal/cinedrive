/* SPDX-License-Identifier: MIT */
/* Lease DNS (dns.h). Written from RFC 1035 §4; no code copied. */
#include "dns.h"
#include "json.h"
#include "log.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define SLICE_MS 100
#define MAX_RRS 32
#define MAX_CHAIN 8
#define CACHE_MIN_S 5
#define CACHE_MAX_S 300

static char g_lease[512] = CD_DNS_DEFAULT_LEASE;

static int64_t now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

void cd_dns_set_lease_path(const char *path)
{
    snprintf(g_lease, sizeof g_lease, "%s", path ? path : "");
}

const char *cd_dns_lease_path(void)
{
    return g_lease;
}

/* --- lease ------------------------------------------------------------------------------------ */

/* "a.b.c.d" or "a.b.c.d:port" -> sockaddr_in. 0 ok, -1 anything else (IPv6, names, junk). */
static int parse_server(const char *s, size_t n, struct sockaddr_in *sa)
{
    char ip[16];
    const char *colon = memchr(s, ':', n);
    size_t iplen = colon ? (size_t)(colon - s) : n;
    long port = 53;
    struct in_addr a;
    if (iplen == 0 || iplen >= sizeof ip) return -1;
    memcpy(ip, s, iplen);
    ip[iplen] = '\0';
    if (inet_pton(AF_INET, ip, &a) != 1) return -1;
    if (colon) {
        const char *q = colon + 1, *end = s + n;
        if (q == end || end - q > 5) return -1;
        port = 0;
        for (; q < end; q++) {
            if (*q < '0' || *q > '9') return -1;
            port = port * 10 + (*q - '0');
        }
        if (port < 1 || port > 65535) return -1;
    }
    memset(sa, 0, sizeof *sa);
    sa->sin_family = AF_INET;
    sa->sin_port = htons((uint16_t)port);
    sa->sin_addr = a;
    return 0;
}

int cd_dns_parse_lease(const char *text, size_t len, cd_dns_servers *out)
{
    cd_jobj *o;
    const cd_jmember *m;
    const char *p, *end;
    const char *err;
    memset(out, 0, sizeof *out);
    o = malloc(sizeof *o);
    if (!o) return 0;
    if (cd_json_parse_object(text, len, o, &err) < 0 || !(m = cd_json_get(o, "dns")) || m->type != CD_J_ARR) {
        free(o);
        return 0;
    }
    /* The array was validated by the parser; walk its raw text for plain strings. A string with an
     * escape is no address and is skipped; other values are skipped. */
    p = m->raw + 1;
    end = m->raw + m->rawlen - 1; /* the closing ']' */
    while (p < end && out->n < CD_DNS_MAX_SERVERS) {
        if (*p == '"') {
            const char *s = ++p;
            int esc = 0;
            while (p < end && *p != '"') {
                if (*p == '\\') { esc = 1; p++; }
                p++;
            }
            if (!esc && p <= end && parse_server(s, (size_t)(p - s), &out->sa[out->n]) == 0) {
                int i, dup = 0;
                for (i = 0; i < out->n; i++)
                    if (memcmp(&out->sa[i], &out->sa[out->n], sizeof out->sa[i]) == 0) dup = 1;
                if (!dup) out->n++;
            }
            p++;
        } else if (*p == '[' || *p == '{') {
            break; /* nested values: not a lease we understand */
        } else {
            p++;
        }
    }
    free(o);
    if (out->n == 0) memset(out, 0, sizeof *out);
    return out->n;
}

int cd_dns_read_lease(const char *path, cd_dns_servers *out)
{
    char *buf;
    int fd, n = 0;
    ssize_t k;
    size_t got = 0;
    memset(out, 0, sizeof *out);
    if (!path || !*path) return 0;
    fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return 0;
    buf = malloc(CD_DNS_MAX_LEASE_BYTES + 1);
    if (!buf) { close(fd); return 0; }
    for (;;) {
        k = read(fd, buf + got, CD_DNS_MAX_LEASE_BYTES + 1 - got);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) break;
        got += (size_t)k;
        if (got > CD_DNS_MAX_LEASE_BYTES) break;
    }
    close(fd);
    if (k >= 0 && got > 0 && got <= CD_DNS_MAX_LEASE_BYTES) n = cd_dns_parse_lease(buf, got, out);
    free(buf);
    return n;
}

/* --- wire format ------------------------------------------------------------------------------ */

int cd_dns_name_ok(const char *name)
{
    size_t n = strlen(name), lab = 0, i;
    if (n && name[n - 1] == '.') n--;
    if (n == 0 || n > 253) return 0;
    for (i = 0; i < n; i++) {
        char c = name[i];
        if (c == '.') {
            if (lab == 0) return 0;
            lab = 0;
            continue;
        }
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-')) return 0;
        if (++lab > 63) return 0;
    }
    return lab > 0;
}

int cd_dns_build_query(uint8_t *buf, size_t cap, uint16_t id, const char *name)
{
    size_t n, o = 12, i, start;
    if (!cd_dns_name_ok(name)) return -1;
    n = strlen(name);
    if (name[n - 1] == '.') n--;
    if (cap < 12 + n + 2 + 4) return -1;
    memset(buf, 0, 12);
    buf[0] = (uint8_t)(id >> 8);
    buf[1] = (uint8_t)id;
    buf[2] = 0x01; /* RD */
    buf[5] = 1;    /* QDCOUNT */
    start = 0;
    for (i = 0; i <= n; i++) {
        if (i == n || name[i] == '.') {
            buf[o++] = (uint8_t)(i - start);
            memcpy(buf + o, name + start, i - start);
            o += i - start;
            start = i + 1;
        }
    }
    buf[o++] = 0;
    buf[o++] = 0; buf[o++] = 1; /* QTYPE A */
    buf[o++] = 0; buf[o++] = 1; /* QCLASS IN */
    return (int)o;
}

/* Reads a (possibly compressed) name at *off into out (lower case, dotted, no trailing dot).
 * Pointers must point backwards (no loops). Advances *off past the name in place. 0 or -1. */
static int read_name(const uint8_t *b, size_t len, size_t *off, char *out, size_t cap)
{
    size_t p = *off, o = 0, after = 0;
    int jumped = 0, hops = 0;
    for (;;) {
        unsigned l;
        if (p >= len) return -1;
        l = b[p];
        if ((l & 0xC0) == 0xC0) {
            size_t t;
            if (p + 1 >= len || ++hops > 16) return -1;
            t = ((size_t)(l & 0x3F) << 8) | b[p + 1];
            if (t >= p) return -1;
            if (!jumped) { after = p + 2; jumped = 1; }
            p = t;
            continue;
        }
        if (l & 0xC0) return -1;
        if (l == 0) { p++; break; }
        if (p + 1 + l > len) return -1;
        if (o + l + 2 > cap) return -1;
        if (o) out[o++] = '.';
        {
            unsigned i;
            for (i = 0; i < l; i++) {
                char c = (char)b[p + 1 + i];
                if (c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
                out[o++] = c;
            }
        }
        p += 1 + l;
    }
    out[o] = '\0';
    *off = jumped ? after : p;
    return 0;
}

static void lower_name(const char *in, char *out, size_t cap)
{
    size_t i;
    for (i = 0; in[i] && i + 1 < cap; i++) out[i] = (in[i] >= 'A' && in[i] <= 'Z') ? (char)(in[i] - 'A' + 'a') : in[i];
    if (i && out[i - 1] == '.') i--;
    out[i] = '\0';
}

typedef struct {
    char owner[256];
    uint16_t type;
    uint32_t ttl;
    size_t rdoff, rdlen;
} rr_t;

int cd_dns_parse_response(const uint8_t *b, size_t len, uint16_t id, const char *name,
                          struct in_addr *out, int max, uint32_t *ttl)
{
    char want[256], qn[256], cur[256];
    size_t off = 12;
    unsigned qd, an, i, nrr = 0, rcode;
    rr_t *rr;
    uint32_t minttl = 0xFFFFFFFFu;
    int n = 0, hop, changed;
    if (ttl) *ttl = 0;
    if (len < 12) return CD_DNS_E_BAD;
    if ((((unsigned)b[0] << 8) | b[1]) != id) return CD_DNS_E_BAD;
    if (!(b[2] & 0x80) || ((b[2] >> 3) & 0x0F) != 0) return CD_DNS_E_BAD; /* QR, opcode QUERY */
    qd = ((unsigned)b[4] << 8) | b[5];
    an = ((unsigned)b[6] << 8) | b[7];
    if (qd != 1) return CD_DNS_E_BAD;
    lower_name(name, want, sizeof want);
    if (read_name(b, len, &off, qn, sizeof qn) < 0 || off + 4 > len) return CD_DNS_E_BAD;
    if (strcmp(qn, want) != 0 || b[off] != 0 || b[off + 1] != 1 || b[off + 2] != 0 || b[off + 3] != 1)
        return CD_DNS_E_BAD; /* not the echo of our question */
    off += 4;
    if (b[2] & 0x02) return CD_DNS_E_TRUNC;
    rcode = b[3] & 0x0F;
    if (rcode == 3) return CD_DNS_E_NXDOMAIN;
    if (rcode != 0) return CD_DNS_E_SERVFAIL;
    rr = calloc(MAX_RRS, sizeof *rr);
    if (!rr) return CD_DNS_E_BAD;
    for (i = 0; i < an && nrr < MAX_RRS; i++) {
        rr_t *r = &rr[nrr];
        uint16_t cls;
        if (read_name(b, len, &off, r->owner, sizeof r->owner) < 0 || off + 10 > len) { free(rr); return CD_DNS_E_BAD; }
        r->type = (uint16_t)((b[off] << 8) | b[off + 1]);
        cls = (uint16_t)((b[off + 2] << 8) | b[off + 3]);
        r->ttl = ((uint32_t)b[off + 4] << 24) | ((uint32_t)b[off + 5] << 16) | ((uint32_t)b[off + 6] << 8) | b[off + 7];
        r->rdlen = ((size_t)b[off + 8] << 8) | b[off + 9];
        r->rdoff = off + 10;
        if (r->rdoff + r->rdlen > len) { free(rr); return CD_DNS_E_BAD; }
        off = r->rdoff + r->rdlen;
        if (cls == 1 && (r->type == 1 || r->type == 5)) nrr++;
    }
    /* Follow CNAMEs from the question name (at most MAX_CHAIN), then take its A records. */
    snprintf(cur, sizeof cur, "%s", want);
    for (hop = 0, changed = 1; changed && hop < MAX_CHAIN; hop++) {
        changed = 0;
        for (i = 0; i < nrr; i++) {
            if (rr[i].type == 5 && strcmp(rr[i].owner, cur) == 0) {
                size_t t = rr[i].rdoff;
                char target[256];
                if (read_name(b, rr[i].rdoff + rr[i].rdlen, &t, target, sizeof target) < 0) { free(rr); return CD_DNS_E_BAD; }
                if (rr[i].ttl < minttl) minttl = rr[i].ttl;
                snprintf(cur, sizeof cur, "%s", target);
                changed = 1;
                break;
            }
        }
    }
    for (i = 0; i < nrr && n < max; i++) {
        if (rr[i].type == 1 && rr[i].rdlen == 4 && strcmp(rr[i].owner, cur) == 0) {
            memcpy(&out[n], b + rr[i].rdoff, 4);
            if (rr[i].ttl < minttl) minttl = rr[i].ttl;
            n++;
        }
    }
    free(rr);
    if (n == 0) return CD_DNS_E_NXDOMAIN; /* NOERROR without an address (NODATA) */
    if (ttl) *ttl = minttl;
    return n;
}

/* --- query ------------------------------------------------------------------------------------ */

static uint16_t query_id(void)
{
    static unsigned ctr;
    uint16_t v = 0;
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
        if (read(fd, &v, sizeof v) != (ssize_t)sizeof v) v = 0;
        close(fd);
    }
    if (v == 0) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        v = (uint16_t)((unsigned)ts.tv_nsec ^ (unsigned)getpid() ^ (++ctr * 40503u));
    }
    return v;
}

/* One try at one server. Returns count > 0, a CD_DNS_E_* code, or 0 for a timeout. */
static int ask(const struct sockaddr_in *sa, const uint8_t *q, int qlen, uint16_t id, const char *name,
               int64_t until, volatile int *abort, struct in_addr *out, int max, uint32_t *ttl)
{
    uint8_t resp[1500];
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0), rc = 0;
    if (fd < 0) return CD_DNS_E_FAIL;
    /* connect(): the kernel drops datagrams from any other address/port (spoofing) and reports an
     * ICMP port unreachable as ECONNREFUSED. */
    if (connect(fd, (const struct sockaddr *)sa, sizeof *sa) < 0 || send(fd, q, (size_t)qlen, 0) != qlen) {
        close(fd);
        return CD_DNS_E_FAIL;
    }
    for (;;) {
        struct pollfd pfd;
        int64_t left;
        ssize_t k;
        int r;
        if (abort && *abort) { rc = CD_DNS_E_ABORT; break; }
        left = until - now_ms();
        if (left <= 0) { rc = 0; break; }
        pfd.fd = fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        r = poll(&pfd, 1, left < SLICE_MS ? (int)left : SLICE_MS);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0) { rc = CD_DNS_E_FAIL; break; }
        if (r == 0) continue;
        k = recv(fd, resp, sizeof resp, 0);
        if (k < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (k < 0) { rc = CD_DNS_E_FAIL; break; } /* ECONNREFUSED and friends: next server */
        rc = cd_dns_parse_response(resp, (size_t)k, id, name, out, max, ttl);
        if (rc == CD_DNS_E_BAD) continue; /* not ours: keep waiting */
        break;
    }
    close(fd);
    return rc;
}

int cd_dns_query(const cd_dns_servers *sv, const char *name, int timeout_ms, volatile int *abort,
                 struct in_addr *out, int max, uint32_t *ttl)
{
    uint8_t q[300];
    int64_t deadline = now_ms() + timeout_ms;
    int round, i, rc = CD_DNS_E_FAIL;
    if (sv->n <= 0 || max <= 0) return CD_DNS_E_FAIL;
    for (round = 0; round < 2; round++) {
        for (i = 0; i < sv->n; i++) {
            uint16_t id = query_id();
            int qlen = cd_dns_build_query(q, sizeof q, id, name), r;
            int64_t now = now_ms(), per = round == 0 ? 1500 : 3000, until;
            if (qlen < 0) return CD_DNS_E_FAIL;
            if (now >= deadline) return rc;
            until = now + per < deadline ? now + per : deadline;
            r = ask(&sv->sa[i], q, qlen, id, name, until, abort, out, max, ttl);
            if (r > 0 || r == CD_DNS_E_ABORT || r == CD_DNS_E_NXDOMAIN) return r;
            /* timeout, refused, SERVFAIL, truncated: the next server */
        }
    }
    return rc;
}

/* --- cache + top level ---------------------------------------------------------------------- */

static pthread_mutex_t g_cache_mu = PTHREAD_MUTEX_INITIALIZER;
static struct {
    int valid;
    char host[256];
    cd_dns_servers sv;
    struct in_addr a[CD_DNS_MAX_ADDRS];
    int n;
    int64_t until;
} g_cache;

void cd_dns_cache_clear(void)
{
    pthread_mutex_lock(&g_cache_mu);
    memset(&g_cache, 0, sizeof g_cache);
    pthread_mutex_unlock(&g_cache_mu);
}

int cd_dns_lease_lookup(const char *host, int timeout_ms, volatile int *abort, struct in_addr *out, int max)
{
    cd_dns_servers sv;
    char key[256];
    uint32_t ttl = 0;
    int n;
    if (!g_lease[0] || max <= 0) return CD_DNS_NO_LEASE;
    if (cd_dns_read_lease(g_lease, &sv) <= 0) return CD_DNS_NO_LEASE;
    if (!cd_dns_name_ok(host)) return CD_DNS_E_FAIL;
    lower_name(host, key, sizeof key);
    pthread_mutex_lock(&g_cache_mu);
    if (g_cache.valid && strcmp(g_cache.host, key) == 0 && memcmp(&g_cache.sv, &sv, sizeof sv) == 0
        && now_ms() < g_cache.until) {
        n = g_cache.n < max ? g_cache.n : max;
        memcpy(out, g_cache.a, (size_t)n * sizeof *out);
        pthread_mutex_unlock(&g_cache_mu);
        return n;
    }
    pthread_mutex_unlock(&g_cache_mu);
    n = cd_dns_query(&sv, key, timeout_ms, abort, out, max, &ttl);
    if (n > 0) {
        int64_t keep = ttl < CACHE_MIN_S ? CACHE_MIN_S : ttl > CACHE_MAX_S ? CACHE_MAX_S : (int64_t)ttl;
        char ip[INET_ADDRSTRLEN];
        pthread_mutex_lock(&g_cache_mu);
        memset(&g_cache, 0, sizeof g_cache);
        g_cache.valid = 1;
        snprintf(g_cache.host, sizeof g_cache.host, "%s", key);
        g_cache.sv = sv;
        g_cache.n = n < CD_DNS_MAX_ADDRS ? n : CD_DNS_MAX_ADDRS;
        memcpy(g_cache.a, out, (size_t)g_cache.n * sizeof *out);
        g_cache.until = now_ms() + keep * 1000;
        pthread_mutex_unlock(&g_cache_mu);
        if (!inet_ntop(AF_INET, &out[0], ip, sizeof ip)) snprintf(ip, sizeof ip, "?");
        cd_log("dns: %s -> %s (%d address%s) via the uplink lease's DNS", key, ip, n, n == 1 ? "" : "es");
    }
    return n;
}
