/* SPDX-License-Identifier: MIT */
/* One playback session: demux thread (source -> libavformat -> bounded video packet queue + ADTS
 * audio files) and vout thread (libavcodec SW H.264 -> pacing -> MGVF). The control thread
 * (main.c) owns the socket and calls the cd_player_* functions below. */
#ifndef CD_PLAYER_H
#define CD_PLAYER_H

#include <stddef.h>
#include <stdint.h>
#include "state.h"
#include "vdec.h"

typedef struct {
    const char *mgvf_path;     /* default /dev/shm/mgu-video-cinedrive */
    int mgvf_create;           /* PoC: create the file if missing (production: supervisor creates it) */
    long mgvf_owner;           /* uid besides ours that may own an existing frame file (peer app uid), -1 none */
    const char *media_dir;     /* default /run/cinedrive-media */
    int max_w, max_h;          /* output cap, default 1280x720 */
    int vq_max_ms;             /* video packet queue caps (PLAYER_RESEARCH §5.4): 6000 ms */
    int vq_max_bytes;          /* 16 MiB */
    int vq_max_pkts;           /* 4096 */
    int start_ms;              /* buffering threshold to start/resume: 6000 ms (capped by vq_max_ms) */
    int audio_chunk_ms;        /* ADTS file rotation: 60000 ms of media per file */
    int audio_max_bytes;       /* all ADTS files of the session: 32 MiB */
    int audio_keep_behind_ms;  /* delete closed files that ended this long before the position */
    int net_retry_ms;          /* reconnect budget: 120000 */
    int probe_bytes;           /* avformat probesize: 5 MiB */
    int probe_ms;              /* max_analyze_duration: 3000 */
    int dec_threads;           /* libavcodec frame threads: 2 */
    cd_vdec_cfg vdec;          /* decoder choice (MSDK / software), see vdec.h */
    const cd_caps *caps;       /* probed once at start by main.c */
    int idle_close_ms;         /* close the decoder (and its MSDK session) after video was off this long: 60000 */
    int open_timeout_ms;       /* Resolving + Connecting cap: 120000, then error network */
    int http_connect_ms;       /* HTTP timeouts, 0 = http.c defaults: connect 5000, first header 60000, */
    int http_header_ms;        /*   idle between bytes 15000 */
    int http_idle_ms;
    int stop_timeout_ms;       /* bounded join of the session threads on stop: 3000, then abandoned */
    int progress_ms;           /* minimum interval between `progress` events: 500 */
} cd_config;

void cd_config_defaults(cd_config *c);

typedef struct cd_player cd_player;

/* Event sink: called with a complete JSON object line ("{...}\n", no seq) from any thread.
 * The sink must copy it and must not call back into the player. */
typedef void (*cd_emit_fn)(void *ud, const char *line, int coalescable);
/* coalescable kinds: a queued event of the same kind is replaced by a newer one */
#define CD_COAL_TIME 1
#define CD_COAL_PROGRESS 2

cd_player *cd_player_new(const cd_config *cfg, cd_emit_fn emit, void *ud);
void cd_player_free(cd_player *p);

typedef struct {
    const char *url;      /* http:// URL from a Core session (or an absolute path with --allow-local-files) */
    const char *user;     /* HTTP Basic user from the session, NULL = none (never logged) */
    const char *pass;
    int64_t start_ms;
    int autoplay;
    int audio_track;      /* -1 auto (first AAC), else stream index among audio streams */
} cd_open_args;

/* Each returns NULL on success or an error string for the reply ("bad_state", ...). */
const char *cd_player_open(cd_player *p, const cd_open_args *a);
const char *cd_player_play(cd_player *p);
const char *cd_player_pause(cd_player *p);
const char *cd_player_seek(cd_player *p, int64_t ms, int relative);
const char *cd_player_stop(cd_player *p, const char *reason);
const char *cd_player_suspend(cd_player *p);
const char *cd_player_resume(cd_player *p);
void cd_player_video(cd_player *p, int on);
/* file_id < 0: elapsed_ms is media time; else elapsed_ms is the position inside that audio file
 * (MediaPlayer currentItemTime of the file the UI is playing). mono_ms: CLOCK_MONOTONIC ms when the
 * tick was read. Returns 1 applied/checked, 0 ignored (unknown or stale fileId, not playing, or
 * mono_ms more than CD_CLOCK_MAX_AHEAD_MS ahead of / CD_CLOCK_MAX_AGE_MS behind the player's clock). */
#define CD_CLOCK_MAX_AHEAD_MS 50
#define CD_CLOCK_MAX_AGE_MS 2000
int cd_player_clock(cd_player *p, int64_t elapsed_ms, int64_t mono_ms, long long file_id);
/* MediaPlayer state reported by the UI: "playing" | "paused" | "stopped" | "error" (recorded, status). */
void cd_player_audio_player(cd_player *p, const char *state);
void cd_player_offset(cd_player *p, int ms);

/* Builds the status object (JSON object text, no newline) into buf. */
void cd_player_status(cd_player *p, char *buf, size_t cap);
/* Periodic tick from the control thread (~250 ms): time events, suspend timeout. */
void cd_player_tick(cd_player *p, int suspend_timeout_ms);
cd_state cd_player_state(cd_player *p);
/* 1 after a stop whose session threads did not end within stop_timeout_ms: the player already
 * reported Idle, is muted, and must be replaced (cd_player_new) and released (cd_player_release).
 * cd_player_open on such a player returns "wedged" and does nothing. */
int cd_player_wedged(cd_player *p);
/* Gives a wedged player to its reaper thread: freed once the stuck threads end (maybe never). */
void cd_player_release(cd_player *p);
/* Abandoned (wedged) players whose threads have not ended yet. */
int cd_player_abandoned(void);
/* Decoder in use for ctl status: kind, flags.degraded and its reason (hw_timeout, hw_open,
 * hw_failed or NULL). */
void cd_player_decoder(cd_player *p, cd_dec_kind *kind, int *degraded, const char **reason);

int64_t cd_now_ms(void);

#endif
