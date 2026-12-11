/* SPDX-License-Identifier: MIT */
/* PCM output into the car's SmartX sound system (docs/PLAYER.md §4.3b, ADR-0004 revision 5): libasound loaded with
 * dlopen (never linked: the release binary's NEEDED list stays the same), two fixed routes, the SmartX lock-file
 * rule. Nothing here knows the player: no signals, no alarm(), no threads. UNVERIFIED ON A CAR: whether either
 * device is audible, the media_sink lock name (INFERRED) and its owner are unknown until the first car report. */
#ifndef CD_PCM_H
#define CD_PCM_H

#include <stddef.h>
#include <stdint.h>

#define CD_PCM_RATE 48000
#define CD_PCM_LOCK_ROOT "/run/smartx"
#define PCM_SINK_FILL_ALL 1     /* media_sink is 8 channels: L/R copied into every pair (0: front pair only) */

typedef enum { CD_LOCK_STRICT = 0, CD_LOCK_ADOPT = 1 } cd_lock_rule;

typedef struct {
    const char *name;           /* the protocol's route name */
    const char *device;         /* ALSA device string, compiled in */
    int channels;
    int soft_resample;
    const char *lock_file;      /* under CD_PCM_LOCK_ROOT */
    cd_lock_rule rule;
} cd_pcm_route_t;

/* "media_sink" | "carlife", NULL for anything else. */
const cd_pcm_route_t *cd_pcm_route(const char *name);

/* Loads libasound (lib NULL: "libasound.so.2") once per process: dlopen + dlsym, nothing is opened. 0 or -1 with
 * *why "alsa_load" | "alsa_symbols" | "env" (disabled before). Later calls return the first result. */
int cd_pcm_load(const char *lib, const char **why);
/* PCM off for the whole process (why: "env", "open_timeout", "alsa_stuck"); the first reason stays. */
void cd_pcm_disable(const char *why);
/* 1 when loaded and not disabled; else 0 with *why (may be NULL). */
int cd_pcm_usable(const char **why);
/* 1 when the load worked (even if PCM was switched off later). */
int cd_pcm_loaded(void);
/* An ALSA call is running now (the quit path then leaves with _exit). */
int cd_pcm_busy(void);
/* Test seam (--pcm-test only): another device name for every route, another lock directory. NULL: unchanged. */
void cd_pcm_set_test(const char *device, const char *lock_root);
/* mgu-lampa's device name rule: 1..127 of [A-Za-z0-9_:,.=+-]. */
int cd_pcm_device_name_ok(const char *s);
/* The device string a route opens (the test override when set). */
const char *cd_pcm_device(const cd_pcm_route_t *r);
/* The route's lock path into buf. */
void cd_pcm_lock_path(const cd_pcm_route_t *r, char *buf, size_t cap);

typedef struct {
    const char *state;          /* missing | ok | made | foreign */
    long uid, gid;              /* of the lock file, -1 when there is none */
    unsigned mode;
    const char *detail;         /* refused: gid | foreign | symlink | missing_gid */
} cd_pcm_lock;
/* The SmartX lock rule (derived from mgu-lampa audio_bridge.c check_lock, MIT). Before the open (after 0):
 * 1 no lock and the rule allows that, 0 a lock that may be used, -1 refused (li->detail). After the open (after 1,
 * also after a failed one): 0 or -1. Our own new lock (was_missing, our uid, mode 0640) gets mode 0660; a lock of
 * another owner is never changed.
 *   STRICT (carlife): smartx_gid must be our effective gid; an existing lock must have that gid and mode 0660.
 *   ADOPT (media_sink): an existing lock is used as it is (recorded); a missing one only with smartx_gid = our
 *   effective gid (else missing_gid); after the open a lock we made must have that gid and mode 0660, and no lock
 *   at all is accepted (nothing to protect). */
int cd_pcm_lock_check(const char *path, long smartx_gid, cd_lock_rule rule, int after, int was_missing, cd_pcm_lock *li);

typedef struct cd_pcm cd_pcm;
typedef struct {
    int buffer_frames, period_frames, channels;
} cd_pcm_info;

/* Opens the route's device NONBLOCK, S16_LE interleaved, 48 kHz, with latency_us. 0, or a negative errno with
 * *reason "device_open" | "params" | "alsa_load" (not usable). */
int cd_pcm_open(cd_pcm **h, const cd_pcm_route_t *r, int latency_us, cd_pcm_info *info, const char **reason);
/* frames stereo frames (L/R interleaved), expanded to the route's channels. Frames written, -EAGAIN, or -errno. */
long cd_pcm_write(cd_pcm *h, const int16_t *stereo, long frames);
/* Frames queued in the device (0 or -errno). */
int cd_pcm_delay(cd_pcm *h, long *frames);
/* Frames that can be written now, or -errno. */
long cd_pcm_avail(cd_pcm *h);
/* After -EPIPE / -ESTRPIPE (or another error): 0 when the device takes data again (prepared), else -errno. */
int cd_pcm_recover(cd_pcm *h, int err);
/* Drop what is queued, then prepare (the device stays open). */
int cd_pcm_flush(cd_pcm *h);
/* Drop and close; h is freed. */
void cd_pcm_close(cd_pcm *h);
const char *cd_pcm_strerror(int err);
/* L/R into ch channels: every pair a copy (PCM_SINK_FILL_ALL), else the front pair and silence. */
void cd_pcm_expand(const int16_t *in, int16_t *out, long frames, int ch, int fill_all);

#endif
