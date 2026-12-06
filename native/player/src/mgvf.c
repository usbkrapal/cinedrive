/* SPDX-License-Identifier: MIT */
#include "mgvf.h"

#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void put32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int pwrite_all(int fd, const void *buf, size_t n, off_t off)
{
    const uint8_t *p = buf;
    while (n) {
        ssize_t k = pwrite(fd, p, n, off);
        if (k < 0) { if (errno == EINTR) continue; return -errno; }
        p += k; n -= (size_t)k; off += k;
    }
    return 0;
}

int cd_mgvf_open(cd_mgvf *v, const char *path, int create, long allow_uid)
{
    struct stat st;
    int flags = O_RDWR | O_NOFOLLOW | O_CLOEXEC;
    memset(v, 0, sizeof *v);
    v->fd = open(path, flags);
    if (v->fd < 0 && errno == ENOENT && create) {
        v->fd = open(path, flags | O_CREAT | O_EXCL, 0660);
        if (v->fd >= 0 && fchmod(v->fd, 0660) < 0) { int e = errno; close(v->fd); v->fd = -1; return -e; }
    }
    if (v->fd < 0) return -errno;
    if (fstat(v->fd, &st) < 0 || !S_ISREG(st.st_mode) || st.st_nlink != 1) {
        close(v->fd);
        v->fd = -1;
        return -EINVAL; /* not a plain regular file with one link */
    }
    if ((st.st_mode & (S_IRWXO | S_ISUID | S_ISGID)) != 0
        || (st.st_uid != geteuid() && (allow_uid < 0 || st.st_uid != (uid_t)allow_uid))) {
        close(v->fd);
        v->fd = -1;
        return -EPERM; /* readable by others, or planted by another user */
    }
    return 0;
}

int cd_mgvf_configure(cd_mgvf *v, uint32_t w, uint32_t h, uint32_t matrix, uint32_t range)
{
    uint8_t hdr[CD_MGVF_HDR];
    struct stat st;
    off_t need;
    if (v->fd < 0) return -EBADF;
    if ((w & 1) || (h & 1) || w < 16 || h < 16 || w > 2048 || h > 2048 || matrix > 1 || range > 1) return -EINVAL;
    memset(hdr, 0, sizeof hdr);
    v->seq = 0;
    v->slot = 0;
    if (pread(v->fd, hdr, sizeof hdr, 0) == (ssize_t)sizeof hdr && get32(hdr) == CD_MGVF_MAGIC
        && get32(hdr + 4 * CD_MGVF_W_VERSION) == CD_MGVF_VERSION) {
        v->seq = get32(hdr + 4 * CD_MGVF_W_SEQ);  /* keep seq monotonic for the renderer */
        v->slot = get32(hdr + 4 * CD_MGVF_W_SLOT);
    }
    v->w = w; v->h = h; v->nslot = CD_MGVF_NSLOT; v->matrix = matrix; v->range = range;
    if (v->slot >= v->nslot) v->slot = 0;
    need = CD_MGVF_HDR + (off_t)v->nslot * ((off_t)w * h * 3 / 2);
    if (fstat(v->fd, &st) < 0) return -errno;
    if (st.st_size < need && ftruncate(v->fd, need) < 0) return -errno;
    memset(hdr, 0, sizeof hdr);
    put32(hdr + 4 * CD_MGVF_W_MAGIC, CD_MGVF_MAGIC);
    put32(hdr + 4 * CD_MGVF_W_VERSION, CD_MGVF_VERSION);
    put32(hdr + 4 * CD_MGVF_W_W, w);
    put32(hdr + 4 * CD_MGVF_W_H, h);
    put32(hdr + 4 * CD_MGVF_W_SEQ, v->seq);
    put32(hdr + 4 * CD_MGVF_W_SLOT, v->slot);
    put32(hdr + 4 * CD_MGVF_W_NSLOT, v->nslot);
    put32(hdr + 4 * CD_MGVF_W_MATRIX, matrix);
    put32(hdr + 4 * CD_MGVF_W_RANGE, range);
    return pwrite_all(v->fd, hdr, sizeof hdr, 0);
}

int cd_mgvf_write(cd_mgvf *v, const uint8_t *y, int ys, const uint8_t *u, int us, const uint8_t *vv, int vs)
{
    uint32_t next = (v->slot + 1) % v->nslot, row;
    size_t fsz = (size_t)v->w * v->h * 3 / 2;
    off_t base = CD_MGVF_HDR + (off_t)next * (off_t)fsz;
    uint8_t *frame, word[4];
    int r;
    if (v->fd < 0 || !v->w) return -EBADF;
    /* One contiguous pwrite per frame (planes without row padding). */
    frame = malloc(fsz);
    if (!frame) return -ENOMEM;
    for (row = 0; row < v->h; row++) memcpy(frame + (size_t)row * v->w, y + (size_t)row * ys, v->w);
    for (row = 0; row < v->h / 2; row++) {
        memcpy(frame + (size_t)v->w * v->h + (size_t)row * (v->w / 2), u + (size_t)row * us, v->w / 2);
        memcpy(frame + (size_t)v->w * v->h * 5 / 4 + (size_t)row * (v->w / 2), vv + (size_t)row * vs, v->w / 2);
    }
    r = pwrite_all(v->fd, frame, fsz, base);
    free(frame);
    if (r) return r;
    put32(word, next);
    if ((r = pwrite_all(v->fd, word, 4, 4 * CD_MGVF_W_SLOT))) return r;
    put32(word, v->seq + 1);
    if ((r = pwrite_all(v->fd, word, 4, 4 * CD_MGVF_W_SEQ))) return r;
    v->slot = next;
    v->seq++;
    return 0;
}

void cd_mgvf_close(cd_mgvf *v)
{
    if (v->fd >= 0) close(v->fd);
    v->fd = -1;
}
