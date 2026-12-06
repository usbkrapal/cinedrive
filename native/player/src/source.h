/* SPDX-License-Identifier: MIT */
/* Byte source for the demuxer: a local file or an HTTP Range resource, with reconnect + backoff
 * (PLAYER_RESEARCH §5.6: 1, 2, 4, 8 s then every 15 s, up to the retry budget). */
#ifndef CD_SOURCE_H
#define CD_SOURCE_H

#include <stdint.h>
#include "http.h"

typedef void (*cd_net_cb)(void *ud, int lost);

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
    const char *fatal;   /* error code for the session once reading gave up ("network", "auth", ...) */
    char host[256];      /* for logs: host only, never the full URL */
} cd_source;

/* Opens `url` (absolute file path, or http://) with optional HTTP Basic credentials (user NULL =
 * none). Returns 0, or -1 with *code (error code for the `error` event) and *why (detail). */
int cd_source_open(cd_source *s, const char *url, const char *user, const char *pass,
                   volatile int *abort, int retry_budget_ms,
                   cd_net_cb cb, void *ud, const char **code, const char **why);
/* AVIO-style: returns bytes read (>0), 0 at end, or -1 (s->fatal set, or abort). */
int cd_source_read(cd_source *s, uint8_t *buf, int n);
/* whence: SEEK_SET/SEEK_CUR/SEEK_END, or 0x10000 (AVSEEK_SIZE) to query the size. */
int64_t cd_source_seek(cd_source *s, int64_t off, int whence);
void cd_source_close(cd_source *s);

#endif
