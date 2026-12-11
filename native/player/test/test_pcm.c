/* SPDX-License-Identifier: MIT */
/* Unit tests of src/pcm.c (docs/PLAYER.md §4.3b): the libasound load (missing library, missing symbol), every
 * case of the SmartX lock rule for STRICT and ADOPT, the 2 -> 8 channel copy, the routes, and the device calls
 * against test/fake_asound.c (error mapping, buffer, -EAGAIN, delay).
 *   test_pcm [FAKE_LIBASOUND [FAKE_LIBASOUND_WITHOUT_DELAY]]   (without them only the pure parts run) */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "check.h"
#include "pcm.h"

/* cd_pcm_load runs once per process: each load case in a child. Exit code 0 = as expected. */
static int load_in_child(const char *lib, const char *want_why)
{
    pid_t pid = fork();
    int st = 0;
    if (pid == 0) {
        const char *why = NULL;
        int r = cd_pcm_load(lib, &why);
        if (!want_why) _exit(r == 0 && cd_pcm_usable(NULL) ? 0 : 1);
        _exit(r < 0 && why && strcmp(why, want_why) == 0 && !cd_pcm_usable(NULL) ? 0 : 2);
    }
    if (pid < 0 || waitpid(pid, &st, 0) < 0) return -1;
    return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}

static char dir[256], lockp[400];

static void mk(const char *path, unsigned mode)
{
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    CHECK(fd >= 0);
    if (fd >= 0) { CHECK(fchmod(fd, mode) == 0); close(fd); }
}

static void lock_cases(void)
{
    long me = (long)getegid(), other = (long)getegid() + 1;
    int root = geteuid() == 0;
    cd_pcm_lock li;
    struct stat st;
    char link2[420];

    snprintf(lockp, sizeof lockp, "%s/smartx_X_p.lock", dir);
    snprintf(link2, sizeof link2, "%s/other.lock", dir);

    /* STRICT (carlife, ML's rule) */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, -1, CD_LOCK_STRICT, 0, 0, &li), -1);      /* no --smartx-gid */
    CHECK_EQ_STR(li.detail, "gid");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, other, CD_LOCK_STRICT, 0, 0, &li), -1);   /* not our effective gid */
    CHECK_EQ_STR(li.detail, "gid");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 0, 0, &li), 1);       /* missing: allowed */
    CHECK_EQ_STR(li.state, "missing");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 1, 1, &li), -1);      /* the plugin made none */
    mk(lockp, 0640);                                                                 /* our new lock, 0640 */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 1, 1, &li), 0);
    CHECK_EQ_STR(li.state, "made");
    CHECK_EQ_INT(li.mode, 0660);
    CHECK(stat(lockp, &st) == 0 && (st.st_mode & 07777) == 0660);
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 0, 0, &li), 0);       /* existing, right gid and mode */
    CHECK_EQ_STR(li.state, "ok");
    chmod(lockp, 0640);                                                              /* existing, wrong mode: refused, */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 0, 0, &li), -1);
    CHECK_EQ_STR(li.detail, "foreign");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 1, 0, &li), -1);      /* and never repaired when it */
    CHECK(stat(lockp, &st) == 0 && (st.st_mode & 07777) == 0640);                    /* was there before the open */
    chmod(lockp, 0660);
    CHECK(link(lockp, link2) == 0);                                                  /* nlink 2 */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 0, 0, &li), -1);
    CHECK_EQ_STR(li.detail, "foreign");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 0, 0, &li), -1);
    unlink(link2);
    unlink(lockp);
    CHECK(symlink("/etc/passwd", lockp) == 0);                                       /* symlink */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 0, 0, &li), -1);
    CHECK_EQ_STR(li.detail, "symlink");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 0, 0, &li), -1);
    CHECK_EQ_STR(li.detail, "symlink");
    unlink(lockp);
    CHECK(mkdir(lockp, 0700) == 0);                                                  /* not a regular file */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 0, 0, &li), -1);
    rmdir(lockp);
    if (root) {
        mk(lockp, 0660);
        CHECK(chown(lockp, (uid_t)-1, (gid_t)(me + 4242)) == 0);                     /* wrong gid */
        CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 0, 0, &li), -1);
        CHECK_EQ_STR(li.detail, "gid");
        unlink(lockp);
    } else {
        printf("  not root: the wrong-gid and foreign-owner cases are skipped\n");
    }

    /* ADOPT (media_sink) */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, -1, CD_LOCK_ADOPT, 0, 0, &li), -1);       /* missing, no gid */
    CHECK_EQ_STR(li.detail, "missing_gid");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, other, CD_LOCK_ADOPT, 0, 0, &li), -1);    /* missing, gid not ours */
    CHECK_EQ_STR(li.detail, "missing_gid");
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 0, 0, &li), 1);        /* missing with our gid */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 1, 1, &li), 0);        /* still none after: fine */
    CHECK_EQ_STR(li.state, "missing");
    mk(lockp, 0640);
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 1, 1, &li), 0);        /* our new one: 0660 */
    CHECK_EQ_STR(li.state, "made");
    CHECK(stat(lockp, &st) == 0 && (st.st_mode & 07777) == 0660);
    chmod(lockp, 0600);                                                              /* an existing lock (BMW's): */
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, -1, CD_LOCK_ADOPT, 0, 0, &li), 0);        /* used without any gid, */
    CHECK_EQ_INT(li.mode, 0600);
    CHECK_EQ_INT(cd_pcm_lock_check(lockp, -1, CD_LOCK_ADOPT, 1, 0, &li), 0);        /* never touched */
    CHECK(stat(lockp, &st) == 0 && (st.st_mode & 07777) == 0600);
    if (root) {
        CHECK(chown(lockp, 4242, 4243) == 0);                                        /* another owner */
        CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 0, 0, &li), 0);
        CHECK_EQ_STR(li.state, "foreign");
        CHECK_EQ_INT(li.uid, 4242);
        CHECK_EQ_INT(li.gid, 4243);
        CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_ADOPT, 1, 0, &li), 0);
        CHECK(stat(lockp, &st) == 0 && st.st_uid == 4242 && (st.st_mode & 07777) == 0600);
        CHECK_EQ_INT(cd_pcm_lock_check(lockp, me, CD_LOCK_STRICT, 0, 0, &li), -1);  /* STRICT refuses it */
    }
    unlink(lockp);
}

static void device_calls(const char *lib)
{
    const cd_pcm_route_t *ms = cd_pcm_route("media_sink"), *cl = cd_pcm_route("carlife");
    cd_pcm *h = NULL;
    cd_pcm_info info;
    const char *reason = NULL;
    int16_t st[2 * 4096];
    long n, d = -1;
    int i;
    CHECK_EQ_INT(cd_pcm_load(lib, &reason), 0);
    CHECK(cd_pcm_usable(NULL) && cd_pcm_loaded());
    CHECK(!cd_pcm_busy());
    for (i = 0; i < 4096; i++) { st[2 * i] = (int16_t)i; st[2 * i + 1] = (int16_t)-i; }

    setenv("FAKE_ASOUND_OPEN_MEDIASINK", "fail:-16", 1);
    CHECK_EQ_INT(cd_pcm_open(&h, ms, 160000, &info, &reason), -16);
    CHECK_EQ_STR(reason, "device_open");
    CHECK(h == NULL);
    CHECK_EQ_STR(cd_pcm_strerror(-16), "FAKE device busy");
    setenv("FAKE_ASOUND_OPEN_MEDIASINK", "fail:-2", 1);
    CHECK_EQ_INT(cd_pcm_open(&h, ms, 160000, &info, &reason), -2);
    unsetenv("FAKE_ASOUND_OPEN_MEDIASINK");
    setenv("FAKE_ASOUND_PARAMS", "fail:-22", 1);
    CHECK_EQ_INT(cd_pcm_open(&h, cl, 160000, &info, &reason), -22);
    CHECK_EQ_STR(reason, "params");
    unsetenv("FAKE_ASOUND_PARAMS");

    CHECK_EQ_INT(cd_pcm_open(&h, ms, 160000, &info, &reason), 0);
    CHECK(h != NULL && reason == NULL);
    CHECK_EQ_INT(info.channels, 8);
    CHECK_EQ_INT(info.buffer_frames, 7680);
    CHECK_EQ_INT(info.period_frames, 1920);
    CHECK_EQ_INT(cd_pcm_avail(h), 7680);
    /* the buffer takes 7680 frames, then the device starts; after that a write gets -EAGAIN or only what the device
     * consumed since (a slow, sanitized build may take more than one frame time per call: no loop until -EAGAIN) */
    CHECK_EQ_INT(cd_pcm_write(h, st, 4096), 4096);
    CHECK_EQ_INT(cd_pcm_write(h, st, 4096), 7680 - 4096);
    n = cd_pcm_write(h, st, 4096);
    CHECK(n == -EAGAIN || (n > 0 && n < 4800));       /* < 100 ms consumed in between */
    CHECK_EQ_INT(cd_pcm_delay(h, &d), 0);
    CHECK(d > 7000 && d <= 7680);                    /* full, and it started: a few frames may be gone */
    usleep(250000);                                  /* 160 ms of sound runs dry: an xrun */
    CHECK_EQ_INT(cd_pcm_write(h, st, 10), -EPIPE);
    CHECK_EQ_INT(cd_pcm_recover(h, -EPIPE), 0);
    CHECK_EQ_INT(cd_pcm_avail(h), 7680);
    CHECK_EQ_INT(cd_pcm_write(h, st, 100), 100);
    CHECK_EQ_INT(cd_pcm_flush(h), 0);                /* drop + prepare: empty, still open */
    CHECK_EQ_INT(cd_pcm_delay(h, &d), 0);
    CHECK_EQ_INT(d, 0);
    CHECK_EQ_INT(cd_pcm_recover(h, -EIO), -EIO);     /* not an xrun: not recovered */
    cd_pcm_close(h);
    CHECK(!cd_pcm_busy());

    cd_pcm_disable("alsa_stuck");                    /* off for the process: no more opens */
    CHECK(!cd_pcm_usable(&reason));
    CHECK_EQ_STR(reason, "alsa_stuck");
    CHECK(cd_pcm_loaded());
    CHECK(cd_pcm_open(&h, cl, 160000, &info, &reason) < 0);
    CHECK_EQ_STR(reason, "alsa_load");
    cd_pcm_disable("open_timeout");                  /* the first reason stays */
    cd_pcm_usable(&reason);
    CHECK_EQ_STR(reason, "alsa_stuck");
}

int main(int argc, char **argv)
{
    const cd_pcm_route_t *r;
    int16_t in[4] = { 100, -200, 300, -400 }, out[16];
    char path[256];

    /* routes: the fixed table, nothing else */
    r = cd_pcm_route("media_sink");
    CHECK(r && r->channels == 8 && r->rule == CD_LOCK_ADOPT && r->soft_resample == 0);
    CHECK_EQ_STR(r->device, "smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL");
    r = cd_pcm_route("carlife");
    CHECK(r && r->channels == 2 && r->rule == CD_LOCK_STRICT && r->soft_resample == 1);
    CHECK_EQ_STR(r->device, "plug:smartx:CarLifeMedia_CF_48_STEREO");
    cd_pcm_lock_path(r, path, sizeof path);
    CHECK_EQ_STR(path, "/run/smartx/smartx_CarLifeMedia_CF_48_STEREO_p.lock");
    CHECK(cd_pcm_route("sink") == NULL && cd_pcm_route("") == NULL && cd_pcm_route(NULL) == NULL);
    CHECK(cd_pcm_route("plug:smartx:CarLifeMedia_CF_48_STEREO") == NULL);
    CHECK(cd_pcm_device_name_ok("cdtest") && cd_pcm_device_name_ok("plug:smartx:CarLifeMedia_CF_48_STEREO"));
    CHECK(!cd_pcm_device_name_ok("") && !cd_pcm_device_name_ok("a b") && !cd_pcm_device_name_ok("x/y")
          && !cd_pcm_device_name_ok("a\"b"));

    /* 2 -> 8: every pair a copy; front pair only when asked */
    cd_pcm_expand(in, out, 2, 8, 1);
    CHECK(out[0] == 100 && out[1] == -200 && out[6] == 100 && out[7] == -200 && out[8] == 300 && out[15] == -400);
    cd_pcm_expand(in, out, 2, 8, 0);
    CHECK(out[0] == 100 && out[1] == -200 && out[2] == 0 && out[7] == 0 && out[8] == 300 && out[10] == 0);

    /* the lock rule */
    snprintf(dir, sizeof dir, "%s/cd-test-pcm-XXXXXX", getenv("TMPDIR") ? getenv("TMPDIR") : "/tmp");
    CHECK(mkdtemp(dir) != NULL);
    lock_cases();
    rmdir(dir);

    /* the load: a missing library, a missing symbol, then the device calls */
    CHECK_EQ_INT(load_in_child("/nonexistent/fixture/libasound.so.2", "alsa_load"), 0);
    if (argc > 2) CHECK_EQ_INT(load_in_child(argv[2], "alsa_symbols"), 0);
    if (argc > 1) {
        CHECK_EQ_INT(load_in_child(argv[1], NULL), 0);
        device_calls(argv[1]);
    } else {
        printf("  no fake libasound given: the device calls are skipped\n");
    }
    DONE("test_pcm");
}
