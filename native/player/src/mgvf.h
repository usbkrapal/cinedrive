/* SPDX-License-Identifier: MIT */
/* MGVF frame file writer (kit renderd PROTOCOL.md "Video", ARCHITECTURE §7.3).
 * Layout: 64-byte header of 16 little-endian u32 words, then nslot I420 frames of w*h*3/2 bytes.
 * Write order per frame: fill slot (slot+1)%nslot, then store `slot`, then `seq+1`. */
#ifndef CD_MGVF_H
#define CD_MGVF_H

#include <stdint.h>

#define CD_MGVF_MAGIC   0x4656474du /* "MGVF" */
#define CD_MGVF_VERSION 1u
#define CD_MGVF_HDR     64
#define CD_MGVF_NSLOT   3

enum { CD_MGVF_W_MAGIC = 0, CD_MGVF_W_VERSION, CD_MGVF_W_W, CD_MGVF_W_H, CD_MGVF_W_SEQ, CD_MGVF_W_SLOT,
       CD_MGVF_W_NSLOT, CD_MGVF_W_MATRIX, CD_MGVF_W_RANGE };

typedef struct {
    int fd;
    uint32_t w, h, nslot, seq, slot, matrix, range;
} cd_mgvf;

/* Opens the frame file without following links. An existing file must be a regular file with one
 * link, no permission bits for "other", and owned by our euid or by `allow_uid` (the peer app uid;
 * -1: none), so nobody else can pre-create it to receive the frames. When missing and `create`
 * (PoC/dev only; production: pre-created by the supervisor, docs/PLAYER.md) it is created with
 * O_EXCL and mode 0660. Returns 0 or -errno (-EPERM: owner/mode refused). */
int cd_mgvf_open(cd_mgvf *v, const char *path, int create, long allow_uid);
/* Sets the frame geometry (w,h even, 16..2048) and colour; keeps `seq` monotonic across sessions
 * when the existing header is valid. Grows the file as needed (never shrinks while open). */
int cd_mgvf_configure(cd_mgvf *v, uint32_t w, uint32_t h, uint32_t matrix, uint32_t range);
/* Writes one I420 frame given as three planes with strides. Returns 0 or -errno. */
int cd_mgvf_write(cd_mgvf *v, const uint8_t *y, int ys, const uint8_t *u, int us, const uint8_t *vv, int vs);
void cd_mgvf_close(cd_mgvf *v);

#endif
