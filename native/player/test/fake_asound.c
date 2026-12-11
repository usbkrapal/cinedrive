/* SPDX-License-Identifier: MIT */
/* FAKE libasound.so.2 for the player tests (never shipped; docs/PLAYER.md §4.3b): the ten snd_pcm_* calls the
 * player loads with dlopen, as a real-time playback device on CLOCK_MONOTONIC. Our own code, written from the
 * public alsa-lib API; nothing of alsa-lib itself.
 *
 *   buffer = the latency asked in snd_pcm_set_params, period = buffer / 4; the device starts when the buffer is
 *   full (set_params' start threshold) and then consumes 48000 * (1 + PPM / 1e6) frames per second; it runs dry
 *   into an xrun (-EPIPE until snd_pcm_recover / snd_pcm_prepare); -EAGAIN when full; delay = queued frames.
 *
 * Knobs (environment, read at every open):
 *   FAKE_ASOUND_PPM=N              speed error of the device clock (default 0)
 *   FAKE_ASOUND_GRANULE_MS=N       the hardware position moves in steps of N ms (default: every frame)
 *   FAKE_ASOUND_OPEN_MEDIASINK=..  ok | fail:-16 | fail:-2 | hang, for a device name containing "MediaSink"
 *   FAKE_ASOUND_OPEN_CARLIFE=..    the same for "CarLife"; FAKE_ASOUND_OPEN for every device (the route knob wins)
 *   FAKE_ASOUND_OPEN_DELAY_MS=N    every open takes N ms
 *   FAKE_ASOUND_PARAMS=fail:-22    snd_pcm_set_params fails
 *   FAKE_ASOUND_XRUN_EVERY_MS=N    an xrun every N ms of running
 *   FAKE_ASOUND_STALL_AT_MS=N      N ms after the open the hardware position stops (no error)
 *   FAKE_ASOUND_WRITE_FAIL_AT_MS=N N ms after the open snd_pcm_writei fails with -EIO, and so does recover
 *   FAKE_ASOUND_HANG_WRITE_AT_MS=N N ms after the open snd_pcm_writei blocks for FAKE_ASOUND_HANG_MS (default 1 h)
 *   FAKE_ASOUND_HANG_CLOSE=1       snd_pcm_close blocks for FAKE_ASOUND_HANG_MS (default 1 h)
 *   FAKE_ASOUND_FAULT_OPENS=N      the four above apply to the first N opens of the process (default 1)
 *   FAKE_ASOUND_KNOBS=FILE         KEY=VALUE lines read again at every open; a key there wins over the environment
 *                                  (for the knobs above: a long-running player gets new faults without a restart,
 *                                  the desk e2e tests/e2e/run_docker.sh); a missing file = the environment only
 *   FAKE_ASOUND_LOCKDIR=DIR        every open (also a failing one) makes DIR/smartx_<device>_p.lock, mode 0640,
 *                                  when it does not exist (as the SmartX plugin does); the player reads its locks
 *                                  there with --pcm-test
 * Recording:
 *   FAKE_ASOUND_OUT=FILE           every frame the device consumed, channels 0 and 1 as S16LE stereo (appended)
 *   FAKE_ASOUND_LOG=FILE           one JSON line per event: {"t": CLOCK_MONOTONIC s, "ev", "dev", "consumed": frames
 *                                  in FILE so far, ...}; ev open | open_fail | params | start | xrun | drop | prepare
 *                                  | recover | stall | write_fail | hang | close
 * Built with -DFAKE_ASOUND_NO_DELAY: snd_pcm_delay is missing (the alsa_symbols test). */
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    char dev[160];
    int idx;                    /* 1 = the first open of the process */
    int ch;
    long buffer, period;
    int prepared, running, xrun, stalled, failed;
    int64_t appl, hw, hw0;      /* frames written, consumed, consumed when it started */
    double t_open, t_run, next_xrun;
    double ppm;
    long granule;
    double stall_at, fail_at, hang_at, xrun_every;
    int hang_close;
    int16_t *q;                 /* channels 0/1 of the queued frames, a ring of `buffer` frames */
    uint64_t pair_mismatch;     /* 8 channels: frames whose pairs are not copies of channels 0/1 */
} fpcm;

static int g_opens;
static int64_t g_consumed;      /* frames recorded into FAKE_ASOUND_OUT */
static int g_out = -2;          /* -2 not opened yet, -1 none */

static double mono(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + ts.tv_nsec / 1e9;
}

static char g_knobs[4096];      /* FAKE_ASOUND_KNOBS as read at the last open: "KEY=VALUE\n..." */

static void knobs_load(void)
{
    const char *path = getenv("FAKE_ASOUND_KNOBS");
    ssize_t n = 0;
    int fd;
    g_knobs[0] = 0;
    if (!path || !*path) return;
    fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    n = read(fd, g_knobs, sizeof g_knobs - 1);
    close(fd);
    g_knobs[n > 0 ? n : 0] = 0;
}

/* A knob: the KEY=VALUE line of FAKE_ASOUND_KNOBS (empty value = unset), else the environment. */
static const char *knob(const char *k)
{
    static char val[256];
    size_t kl = strlen(k);
    const char *p = g_knobs;
    while (*p) {
        const char *e = strchr(p, '\n');
        size_t len = e ? (size_t)(e - p) : strlen(p);
        if (len > kl && strncmp(p, k, kl) == 0 && p[kl] == '=') {
            size_t vl = len - kl - 1;
            if (vl >= sizeof val) vl = sizeof val - 1;
            memcpy(val, p + kl + 1, vl);
            val[vl] = 0;
            while (vl && (val[vl - 1] == '\r' || val[vl - 1] == ' ')) val[--vl] = 0;
            return val;
        }
        p += len + (e ? 1 : 0);
    }
    return getenv(k);
}

static double envd(const char *k, double dflt)
{
    const char *v = knob(k);
    return v && *v ? atof(v) : dflt;
}

static void logf_(const fpcm *f, const char *ev, const char *extra)
{
    const char *path = getenv("FAKE_ASOUND_LOG");
    char line[512];
    int fd, n;
    if (!path || !*path) return;
    n = snprintf(line, sizeof line, "{\"t\":%.6f,\"ev\":\"%s\",\"dev\":\"%s\",\"idx\":%d,\"consumed\":%lld%s%s}\n", mono(), ev,
                 f ? f->dev : "", f ? f->idx : 0, (long long)g_consumed, extra ? "," : "", extra ? extra : "");
    if (n <= 0 || n >= (int)sizeof line) return;
    fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    if (fd < 0) return;
    if (write(fd, line, (size_t)n) < 0) { /* a test log only */ }
    close(fd);
}

static void record(fpcm *f, int64_t from, int64_t to)
{
    int16_t buf[2048];
    int k = 0;
    if (g_out == -2) {
        const char *path = getenv("FAKE_ASOUND_OUT");
        g_out = path && *path ? open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600) : -1;
    }
    for (; from < to; from++) {
        long j = (long)(from % f->buffer);
        buf[k++] = f->q[2 * j];
        buf[k++] = f->q[2 * j + 1];
        g_consumed++;
        if (k == 2048) {
            if (g_out >= 0 && write(g_out, buf, sizeof buf) < 0) { /* a test file only */ }
            k = 0;
        }
    }
    if (k && g_out >= 0 && write(g_out, buf, (size_t)k * sizeof buf[0]) < 0) { /* a test file only */ }
}

/* The hardware position now. */
static void update(fpcm *f)
{
    double now = mono(), t;
    int64_t target;
    if (!f->running || f->xrun) return;
    if (f->xrun_every > 0 && now >= f->next_xrun) {
        f->next_xrun += f->xrun_every / 1000.0;
        f->xrun = 1;
        logf_(f, "xrun", "\"why\":\"forced\"");
        return;
    }
    t = now;
    if (f->stall_at >= 0 && now - f->t_open >= f->stall_at / 1000.0) {
        t = f->t_open + f->stall_at / 1000.0;
        if (!f->stalled) { f->stalled = 1; logf_(f, "stall", NULL); }
    }
    if (t < f->t_run) t = f->t_run;
    target = (int64_t)floor((t - f->t_run) * 48000.0 * (1.0 + f->ppm / 1e6));
    if (f->granule > 1) target = target / f->granule * f->granule;
    target += f->hw0;
    if (target >= f->appl) {
        record(f, f->hw, f->appl);
        f->hw = f->appl;
        f->xrun = 1; /* ran dry */
        logf_(f, "xrun", "\"why\":\"underrun\"");
        return;
    }
    if (target > f->hw) {
        record(f, f->hw, target);
        f->hw = target;
    }
}

static const char *fault_for(const char *dev)
{
    const char *v = NULL;
    static char got[64];
    if (strstr(dev, "MediaSink")) v = knob("FAKE_ASOUND_OPEN_MEDIASINK");
    else if (strstr(dev, "CarLife")) v = knob("FAKE_ASOUND_OPEN_CARLIFE");
    if (!v || !*v) v = knob("FAKE_ASOUND_OPEN");
    if (!v || !*v) return "ok";
    snprintf(got, sizeof got, "%s", v);   /* knob() reuses its buffer */
    return got;
}

static void make_lock(const char *dev)
{
    const char *dir = getenv("FAKE_ASOUND_LOCKDIR"), *n = dev;
    char path[512];
    int fd;
    if (!dir || !*dir) return;
    if (strncmp(n, "plug:", 5) == 0) n += 5;
    if (strncmp(n, "smartx:", 7) == 0) n += 7;
    snprintf(path, sizeof path, "%s/smartx_%s_p.lock", dir, n);
    fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0640);
    if (fd >= 0) {
        if (fchmod(fd, 0640) < 0) { /* test only */ }
        close(fd);
    }
}

static void sleep_ms(double ms)
{
    struct timespec ts;
    ts.tv_sec = (time_t)(ms / 1000);
    ts.tv_nsec = (long)((ms - ts.tv_sec * 1000.0) * 1e6);
    while (nanosleep(&ts, &ts) < 0 && errno == EINTR) {}
}

int snd_pcm_open(void **pcm, const char *name, int stream, int mode)
{
    const char *fault;
    fpcm *f;
    char extra[96];
    int fault_opens;
    knobs_load();
    fault = fault_for(name);
    fault_opens = (int)envd("FAKE_ASOUND_FAULT_OPENS", 1);
    *pcm = NULL;
    make_lock(name);
    if (envd("FAKE_ASOUND_OPEN_DELAY_MS", 0) > 0) sleep_ms(envd("FAKE_ASOUND_OPEN_DELAY_MS", 0));
    if (strcmp(fault, "hang") == 0) {
        fpcm tmp;
        memset(&tmp, 0, sizeof tmp);
        snprintf(tmp.dev, sizeof tmp.dev, "%s", name);
        logf_(&tmp, "hang", "\"call\":\"open\"");
        sleep_ms(envd("FAKE_ASOUND_HANG_MS", 3600000));
    }
    if (strncmp(fault, "fail:", 5) == 0) {
        fpcm tmp;
        int e = atoi(fault + 5);
        memset(&tmp, 0, sizeof tmp);
        snprintf(tmp.dev, sizeof tmp.dev, "%s", name);
        snprintf(extra, sizeof extra, "\"err\":%d", e);
        logf_(&tmp, "open_fail", extra);
        return e < 0 ? e : -EIO;
    }
    if (stream != 0 || !(mode & 1)) return -EINVAL; /* playback, non-blocking: what the player must ask */
    f = calloc(1, sizeof *f);
    if (!f) return -ENOMEM;
    snprintf(f->dev, sizeof f->dev, "%s", name);
    f->idx = ++g_opens;
    f->t_open = mono();
    f->ppm = envd("FAKE_ASOUND_PPM", 0);
    f->granule = (long)(envd("FAKE_ASOUND_GRANULE_MS", 0) * 48);
    f->xrun_every = envd("FAKE_ASOUND_XRUN_EVERY_MS", 0);
    f->stall_at = f->idx <= fault_opens ? envd("FAKE_ASOUND_STALL_AT_MS", -1) : -1;
    f->fail_at = f->idx <= fault_opens ? envd("FAKE_ASOUND_WRITE_FAIL_AT_MS", -1) : -1;
    f->hang_at = f->idx <= fault_opens ? envd("FAKE_ASOUND_HANG_WRITE_AT_MS", -1) : -1;
    f->hang_close = f->idx <= fault_opens && envd("FAKE_ASOUND_HANG_CLOSE", 0) > 0;
    logf_(f, "open", NULL);
    *pcm = f;
    return 0;
}

int snd_pcm_set_params(void *pcm, int format, int access, unsigned channels, unsigned rate, int soft_resample, unsigned latency)
{
    fpcm *f = pcm;
    const char *v = knob("FAKE_ASOUND_PARAMS");
    char extra[160];
    if (v && strncmp(v, "fail:", 5) == 0) return atoi(v + 5) < 0 ? atoi(v + 5) : -EINVAL;
    if (format != 2 || access != 3 || channels < 1 || channels > 8 || rate != 48000 || latency < 1000) return -EINVAL;
    f->ch = (int)channels;
    f->buffer = (long)latency * 48 / 1000;
    f->period = f->buffer / 4;
    free(f->q);
    f->q = calloc((size_t)f->buffer * 2, sizeof *f->q);
    if (!f->q) return -ENOMEM;
    f->prepared = 1;
    snprintf(extra, sizeof extra, "\"ch\":%u,\"buffer\":%ld,\"period\":%ld,\"soft\":%d", channels, f->buffer, f->period, soft_resample);
    logf_(f, "params", extra);
    return 0;
}

int snd_pcm_get_params(void *pcm, unsigned long *buffer, unsigned long *period)
{
    fpcm *f = pcm;
    if (!f->prepared) return -EBADFD;
    *buffer = (unsigned long)f->buffer;
    *period = (unsigned long)f->period;
    return 0;
}

long snd_pcm_writei(void *pcm, const void *data, unsigned long frames)
{
    fpcm *f = pcm;
    const int16_t *s = data;
    double now = mono();
    long n, i;
    if (!f->prepared) return -EBADFD;
    if (f->hang_at >= 0 && now - f->t_open >= f->hang_at / 1000.0) {
        f->hang_at = -1;
        logf_(f, "hang", "\"call\":\"writei\"");
        sleep_ms(envd("FAKE_ASOUND_HANG_MS", 3600000));
        logf_(f, "hang_end", NULL);
    }
    if (f->fail_at >= 0 && now - f->t_open >= f->fail_at / 1000.0) {
        if (!f->failed) { f->failed = 1; logf_(f, "write_fail", NULL); }
        return -EIO;
    }
    update(f);
    if (f->xrun) return -EPIPE;
    n = f->buffer - (long)(f->appl - f->hw);
    if (n > (long)frames) n = (long)frames;
    if (n <= 0) return -EAGAIN;
    for (i = 0; i < n; i++) {
        long j = (long)((f->appl + i) % f->buffer);
        const int16_t *fr = s + i * f->ch;
        f->q[2 * j] = fr[0];
        f->q[2 * j + 1] = f->ch > 1 ? fr[1] : fr[0];
        if (f->ch == 8) {
            int c;
            for (c = 2; c < 8; c += 2)
                if (fr[c] != fr[0] || fr[c + 1] != fr[1]) { f->pair_mismatch++; break; }
        }
    }
    f->appl += n;
    if (!f->running && f->appl - f->hw >= f->buffer) { /* the start threshold: a full buffer */
        f->running = 1;
        f->t_run = mono();
        f->hw0 = f->hw;
        if (f->xrun_every > 0) f->next_xrun = f->t_run + f->xrun_every / 1000.0;
        logf_(f, "start", NULL);
    }
    return n;
}

#ifndef FAKE_ASOUND_NO_DELAY
int snd_pcm_delay(void *pcm, long *delay)
{
    fpcm *f = pcm;
    update(f);
    if (f->xrun) return -EPIPE;
    *delay = (long)(f->appl - f->hw);
    return 0;
}
#endif

long snd_pcm_avail_update(void *pcm)
{
    fpcm *f = pcm;
    if (!f->prepared) return -EBADFD;
    update(f);
    if (f->xrun) return -EPIPE;
    return f->buffer - (long)(f->appl - f->hw);
}

static void stop(fpcm *f, const char *ev)
{
    char extra[96];
    update(f);
    snprintf(extra, sizeof extra, "\"dropped\":%lld,\"wasRunning\":%d", (long long)(f->appl - f->hw), f->running);
    f->appl = f->hw; /* queued frames are thrown away, never heard */
    f->running = 0;
    f->xrun = 0;
    logf_(f, ev, extra);
}

int snd_pcm_drop(void *pcm) { stop(pcm, "drop"); return 0; }

int snd_pcm_prepare(void *pcm)
{
    fpcm *f = pcm;
    if (!f->prepared) return -EBADFD;
    if (f->running || f->xrun || f->appl != f->hw) stop(f, "prepare");
    return 0;
}

int snd_pcm_recover(void *pcm, int err, int silent)
{
    fpcm *f = pcm;
    if (err == -EPIPE || err == -ESTRPIPE) { stop(f, "recover"); return 0; }
    return err;
}

int snd_pcm_close(void *pcm)
{
    fpcm *f = pcm;
    char extra[64];
    if (f->prepared) stop(f, "drop");
    if (f->hang_close) {
        logf_(f, "hang", "\"call\":\"close\"");
        sleep_ms(envd("FAKE_ASOUND_HANG_MS", 3600000));
        logf_(f, "hang_end", NULL);
    }
    snprintf(extra, sizeof extra, "\"pairMismatch\":%llu", (unsigned long long)f->pair_mismatch);
    logf_(f, "close", extra);
    free(f->q);
    free(f);
    return 0;
}

const char *snd_strerror(int err) { return err == -16 ? "FAKE device busy" : "FAKE error"; }
