/* SPDX-License-Identifier: MIT */
#include "card.h"

#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int64_t cd_card_len_ms(int64_t duration_ms, int64_t from_ms, int *capped)
{
    int64_t len;
    *capped = 0;
    if (duration_ms < 0) { *capped = 1; return CD_CARD_MAX_MS; }
    len = duration_ms - (from_ms > 0 ? from_ms : 0);
    if (len > CD_CARD_MAX_MS) { *capped = 1; return CD_CARD_MAX_MS; }
    return len < CD_CARD_MIN_MS ? CD_CARD_MIN_MS : len;
}

int64_t cd_card_frames(int64_t len_ms) { return (len_ms * 48 + 1023) / 1024; }

static int write_all(int fd, const uint8_t *b, size_t n)
{
    while (n) {
        ssize_t k = write(fd, b, n);
        if (k < 0 && errno == EINTR) continue;
        if (k <= 0) return -1;
        b += k;
        n -= (size_t)k;
    }
    return 0;
}

int cd_card_write(int fd, const uint8_t *tag, size_t tag_len, const uint8_t *frame, size_t flen, int64_t nframes)
{
    uint8_t *buf;
    int64_t per, k;
    int r = 0;
    if (!frame || flen == 0 || nframes < 0) { errno = EINVAL; return -1; }
    if (tag_len && write_all(fd, tag, tag_len) < 0) return -1;
    per = 65536 / (int64_t)flen;
    if (per < 1) per = 1;
    if (!(buf = malloc((size_t)(per * (int64_t)flen)))) return -1;
    for (k = 0; k < per; k++) memcpy(buf + k * (int64_t)flen, frame, flen);
    while (nframes > 0 && r == 0) {
        int64_t n = nframes < per ? nframes : per;
        r = write_all(fd, buf, (size_t)(n * (int64_t)flen));
        nframes -= n;
    }
    free(buf);
    return r;
}

int cd_card_kill(const char *path)
{
    int fd = open(path, O_WRONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd >= 0) {
        if (ftruncate(fd, 0) < 0) { /* removed below in any case */ }
        close(fd);
    }
    return unlink(path) == 0 ? 0 : -1;
}
