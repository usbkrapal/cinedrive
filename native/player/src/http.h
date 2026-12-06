/* SPDX-License-Identifier: MIT */
/* Minimal HTTP/1.1 Range client (ADR-0003: no FFmpeg network protocols; ARCHITECTURE §7.5).
 * Plain http:// only: https:// is refused until a TLS library is chosen.
 * One open-ended "Range: bytes=N-" request per connection; seeking = a new request.
 * No redirects, no chunked bodies (TorrServer's ranged responses are plain, API_COMPATIBILITY §1.4). */
#ifndef CD_HTTP_H
#define CD_HTTP_H

#include <stddef.h>
#include <stdint.h>
#include <netdb.h>

enum {
    CD_HTTP_OK = 0,
    CD_HTTP_E_URL = -1,   /* bad or unsupported URL (bad_url) */
    CD_HTTP_E_NET = -2,   /* connect/read failure, timeout, 5xx: retriable (network) */
    CD_HTTP_E_AUTH = -3,  /* 401 (auth) */
    CD_HTTP_E_GONE = -4,  /* 404/410 (source_gone) */
    CD_HTTP_E_PROTO = -5, /* unexpected response: redirect, chunked, no range support */
    CD_HTTP_E_ABORT = -6, /* abort flag set */
    CD_HTTP_E_EOF = -7,   /* 416: offset at/after the end */
    CD_HTTP_E_FORBIDDEN = -8 /* 403 (source_refused): TorrServer's "file over MaxSize", not credentials */
};

typedef struct {
    char host[256];      /* without brackets */
    char port[8];
    char hosthdr[272];   /* Host: header value */
    char path[2049];
    char auth[400];      /* base64(user:pass) or "" ; never logged */
    int fd;
    int64_t pos;         /* absolute offset of the next body byte */
    int64_t body_end;    /* exclusive; -1 = until close */
    int ranged;          /* the current response is a 206 (its range may end before the resource) */
    int64_t size;        /* total resource size, -1 unknown */
    uint8_t buf[65536];
    size_t blen, boff;
    /* connect 5 s; first response header of a fresh request 60 s (TorrServer sends nothing until
     * the piece is downloaded: a cold mp4 tail); mid-body / mid-header idle 15 s; DNS 10 s. */
    int connect_timeout_ms, header_timeout_ms, idle_timeout_ms, dns_timeout_ms;
    int64_t deadline;    /* absolute CLOCK_MONOTONIC ms no wait goes past (session open cap), 0 none */
    const char *why;     /* reason of the last failure (static): dns, connect, send, no_headers,
                          * closed, http_status, proto, stalled, recv, aborted */
    int status;          /* HTTP status of the last response (0 none) */
    volatile int *abort;
} cd_http;

/* Parses http://host[:port][/path][?query]. Userinfo is refused (why "userinfo"), https:// gives
 * "https_unsupported". why: static reason on failure. Does not touch h->auth. */
int cd_http_parse_url(cd_http *h, const char *url, const char **why);
/* HTTP Basic credentials from separate fields (player-ctl.sock session.open auth). -1 when the user
 * name holds ':' or the pair is too long. Never logged. */
int cd_http_set_basic(cd_http *h, const char *user, const char *pass);
/* (Re)connects and requests bytes from `off`. Returns CD_HTTP_OK or an error above. */
int cd_http_open(cd_http *h, int64_t off);
/* Resolves host:port with a timeout (helper thread; abandoned on timeout or abort, so a hung DNS
 * lookup never blocks the caller). 0 and *res, or CD_HTTP_E_NET / CD_HTTP_E_ABORT. */
int cd_http_resolve(const char *host, const char *port, int timeout_ms, volatile int *abort, struct addrinfo **res);
/* 0 for IP literals and localhost (the system resolver, no DNS server needed), else 1: the name is
 * looked up through the mgu-uplink lease's DNS servers first (dns.h), then the system resolver. */
int cd_http_needs_dns(const char *host);
/* CLOCK_MONOTONIC milliseconds. */
int64_t cd_http_now_ms(void);
/* Reads body bytes: >0 count, 0 end of body, <0 error code above. */
long cd_http_read(cd_http *h, uint8_t *dst, size_t n);
void cd_http_close(cd_http *h);
void cd_http_init(cd_http *h, volatile int *abort);

#endif
