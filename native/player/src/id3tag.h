/* SPDX-License-Identifier: MIT */
/* Title and poster for the car's media display (docs/PLAYER.md §4.3 "Car media display", experimental, off unless
 * Core sends session.open audioTag). Core builds an ID3v2.3 tag; the player checks it and puts it in front of every
 * audio file it cuts, with one text frame of its own: where the file starts in the film and the film's length.
 * Pure: no I/O, no allocation. */
#ifndef CD_ID3TAG_H
#define CD_ID3TAG_H

#include <stddef.h>
#include <stdint.h>

#define CD_ID3_MAX 40960                          /* bytes of Core's tag (base64 of it: 54616 chars, fits a line) */
#define CD_ID3_B64_MAX (((CD_ID3_MAX + 2) / 3) * 4)
#define CD_ID3_TIME_MAX 48                        /* what cd_id3_for_cut may add to the tag */

/* Decodes base64 (standard alphabet, '=' padding, no white space) into out (cap bytes) and checks the result is
 * one ID3v2.3 tag as Core makes it: "ID3" 3.0, no flags, synchsafe size = the rest, whole frames with upper-case
 * ids (padding of zeros at the end allowed), no TPE1 frame (the player adds it). Returns the length or -1. */
int cd_id3_from_b64(const char *b64, size_t n, uint8_t *out, size_t cap);

/* The tag for one audio file: `tag` (checked by cd_id3_from_b64) without its padding, plus a TPE1 frame (ISO-8859-1)
 * "<start> / <length>" when total_ms > 0 (H:MM with an hour or more of film, else M:SS; start_ms clamped to
 * 0..total_ms). Writes into out (cap >= n + CD_ID3_TIME_MAX) and returns the length; 0 when n is 0 or cap is too
 * small (the file then goes without a tag). */
size_t cd_id3_for_cut(const uint8_t *tag, size_t n, int64_t start_ms, int64_t total_ms, uint8_t *out, size_t cap);

#endif
