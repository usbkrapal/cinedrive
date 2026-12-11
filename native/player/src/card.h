/* SPDX-License-Identifier: MIT */
/* The silent card file (docs/PLAYER.md §4.3b, PLAYER_CLIENT.md §2.0 carCard): the session's ID3 tag (title, poster
 * for the car's cluster) and then one silent AAC-LC frame repeated, which the UI plays on the car's MediaPlayer so
 * the cluster shows the film while its sound goes through PCM. Every byte is real ADTS; the frame comes from our own
 * encoder (cd_at_silent_adts). */
#ifndef CD_CARD_H
#define CD_CARD_H

#include <stddef.h>
#include <stdint.h>

#define CD_CARD_MIN_MS 60000
#define CD_CARD_MAX_MS 3600000

/* Length of a card from from_ms: clamp(duration - from, 60 s, 60 min), 60 min when the duration is unknown (< 0).
 * *capped: the 60 min cap applied (more film is left, or the length is unknown). */
int64_t cd_card_len_ms(int64_t duration_ms, int64_t from_ms, int *capped);
/* ceil(len_ms * 48 / 1024): AAC frames of 1024 samples at 48 kHz. */
int64_t cd_card_frames(int64_t len_ms);
/* Writes the tag (tag_len 0: none) and then nframes copies of frame. 0 or -1 (errno). */
int cd_card_write(int fd, const uint8_t *tag, size_t tag_len, const uint8_t *frame, size_t flen, int64_t nframes);
/* Stop: the file cut to 0 bytes first (a MediaPlayer that still has it open reaches its end), then removed.
 * Never follows a symlink. 0, or -1 when it was not there. */
int cd_card_kill(const char *path);

#endif
