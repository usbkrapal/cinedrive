/* SPDX-License-Identifier: MIT */
/* Byte source for the demuxer: a local file or an HTTP Range resource, with reconnect + backoff
 * (PLAYER_RESEARCH §5.6: 1, 2, 4, 8 s then every 15 s, up to the retry budget). */
#ifndef CD_SOURCE_H
#define CD_SOURCE_H

#include <stdint.h>
#include "http.h"

typedef void (*cd_net_cb)(void *ud, int lost);

/* Progress counters shared with the control thread (progress events). Written by the reading
 * thread, read by anyone, all through __atomic builtins (relaxed): no lock on the read path. */
typedef struct {
    int64_t attempt;     /* request attempts of the current wait (1 = first try), 0 = none */
    int64_t wait_since;  /* CLOCK_MONOTONIC ms the current outage / first open began, 0 = not waiting */
    int64_t bytes;       /* body bytes received in this session */
} cd_net_stats;

typedef struct {
    int retry_budget_ms;     /* time to keep retrying one outage, kept across FFmpeg re-reads (120000) */
    int64_t deadline_ms;     /* absolute CLOCK_MONOTONIC ms: no wait goes past it (open cap), 0 none */
    int connect_timeout_ms;  /* 0 = defaults of http.c (5000 / 60000 / 15000) */
    int header_timeout_ms;
    int idle_timeout_ms;
    cd_net_cb on_net;
    void *ud;
    cd_net_stats *stats;     /* may be NULL */
} cd_source_opts;

typedef struct {
    int is_http;
    int fd;              /* file */
    cd_http http;
    int http_open;       /* connection positioned at http.pos */
    int64_t pos, size;
    volatile int *abort;
    int retry_budget_ms; /* total time to keep retrying a lost link (default 120000) */
    cd_net_cb on_net;
    void *ud;
    cd_net_stats *stats;
    const char *fatal;   /* error code for the session once reading gave up ("network", "auth", ...) */
    int64_t deadline;    /* open deadline (cd_source_opts.deadline_ms), 0 none */
    int lost_flag;       /* on_net(1) sent, on_net(0) pending until body bytes flow (or the end of the file) */
    int gave_up;         /* the retry budget is spent: every further read fails at once */
    int64_t outage_since;/* CLOCK_MONOTONIC ms of the first failed attempt since body bytes last flowed, 0 none */
    int attempts;        /* failed attempts in the current outage */
    int waits;           /* backoff steps taken in the current outage */
    const char *last_why;/* reason of the last failed attempt (http.h why) */
    int last_status;     /* HTTP status of the last failed attempt (0 none) */
    int64_t last_off;    /* offset of the last failed attempt */
    char host[256];      /* for logs: host only, never the full URL */
} cd_source;

/* Opens `url` (absolute file path, or http://) with optional HTTP Basic credentials (user NULL =
 * none). Returns 0, or -1 with *code (error code for the `error` event) and *why (detail). */
int cd_source_open(cd_source *s, const char *url, const char *user, const char *pass,
                   volatile int *abort, const cd_source_opts *o, const char **code, const char **why);
/* Moves the open deadline (0 = none; after Connecting). */
void cd_source_set_deadline(cd_source *s, int64_t deadline_ms);
/* Detail for a `network` error: "<reason> <head|tail> <offset>" (reason no_headers, stalled,
 * connect, dns, closed, http_status, ...; tail = offset in the second half of a known size). */
void cd_source_net_detail(const cd_source *s, char *buf, size_t cap);
/* AVIO-style: returns bytes read (>0), 0 at end, or -1 (s->fatal set, or abort). */
int cd_source_read(cd_source *s, uint8_t *buf, int n);
/* whence: SEEK_SET/SEEK_CUR/SEEK_END, or 0x10000 (AVSEEK_SIZE) to query the size. */
int64_t cd_source_seek(cd_source *s, int64_t off, int whence);
void cd_source_close(cd_source *s);

#endif
