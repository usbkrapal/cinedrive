/* SPDX-License-Identifier: MIT */
/* cinedrive-launch: root -> service-uid launcher of cinedrive-d (ARCHITECTURE §3, §9.1; ADR-0024).
 *
 *   cinedrive-launch core   --app-uid A --version X.Y.Z   exec /usr/bin/node <current>/services/cinedrive-core/main.js as uid C
 *   cinedrive-launch player --app-uid A                   exec <current>/bin/cinedrive-playerd as uid P (groups: the one group rule below)
 *   cinedrive-launch --check                              self-check of the installed layout, prints JSON
 *
 * Derived from mgu-lampa native/backend_launch.c (MIT, Copyright (c) 2026 mgu-lampa contributors),
 * itself a fork of pllanaio/mgu-browser native/backend_launch.c (MIT, Copyright (c) 2026 Leon Pllana
 * and contributors); see THIRD_PARTY_NOTICES.md. Changes: two roles with uids, paths and arguments
 * compiled in from paths.h (generated from services/supervisor/identity.json); the executed file
 * and every directory above it must be root-owned and not group/other-writable; no namespaces or
 * private mounts (the sockets, media files and frame file must be visible to the app and to
 * MediaPlayer); PR_SET_NO_NEW_PRIVS is set (no setuid helper is needed here); the player gets
 * PR_SET_DUMPABLE 0; RLIMIT_CORE 0; the environment is built from scratch.
 *
 * Player groups, the one group rule (ADR-0024): supplementary {P, video?, audio?}; primary gid the
 * audio group (CD_AUDIO_GROUP, mgu_alsa) when /etc/group has exactly one usable line for it and its
 * gid is not that of CD_AUDIO_FORBIDDEN_GROUP (ent_alsa) nor a service/app uid, else P. With the
 * audio group the player gets `--smartx-gid <gid>` (its SmartX lock-file check, PLAYER_CLIENT §2).
 *
 * Exit codes: 125 refused (not root, bad arguments, untrusted file), 127 exec failed.
 * Build: static, x86-64, in Ubuntu 18.04 (glibc 2.27) - release/native_build.py. No NSS calls
 * (no getpwnam/getgrnam), so a static glibc link is safe. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#include "paths.h"

#define APP_UID_MIN 12203U
#define APP_UID_MAX 65535U
#define REFUSE 125

static void fail(const char *what) { fprintf(stderr, "cinedrive-launch: %s\n", what); }

/* Decimal 1..65535 without sign, spaces or leading zeros. 0 on error. */
static unsigned parse_id(const char *s) {
    unsigned long v = 0; const char *p;
    if (!s || !*s || *s == '0' || strlen(s) > 5) return 0;
    for (p = s; *p; p++) { if (*p < '0' || *p > '9') return 0; v = v * 10 + (unsigned long)(*p - '0'); }
    return v <= 65535 ? (unsigned)v : 0;
}

/* x.y.z, each part 1..4 digits. */
static int valid_version(const char *s) {
    int parts = 0, digits = 0; const char *p;
    if (!s || strlen(s) > 14) return 0;
    for (p = s; ; p++) {
        if (*p >= '0' && *p <= '9') { if (++digits > 4) return 0; continue; }
        if (*p == '.' || *p == 0) { if (!digits) return 0; parts++; digits = 0; if (!*p) break; continue; }
        return 0;
    }
    return parts == 3;
}

static int root_safe(const struct stat *st) { return st->st_uid == 0 && !(st->st_mode & 0022); }

/* `name` resolves (realpath) to a regular root-owned, not group/other-writable file. When `inside` is
 * set, the real path must start with it and every directory from `inside` down must be root-owned
 * and not group/other-writable too. */
static int trusted_file(const char *name, const char *inside, char *real) {
    struct stat st; char dir[PATH_MAX]; size_t n;
    if (!realpath(name, real)) return 0;
    if (lstat(real, &st) || !S_ISREG(st.st_mode) || !root_safe(&st)) return 0;
    if (!inside) return 1;
    n = strlen(inside);
    if (strncmp(real, inside, n) || real[n] != '/') return 0;
    snprintf(dir, sizeof dir, "%s", real);
    for (;;) {
        char *slash = strrchr(dir, '/');
        if (!slash || slash == dir) return 0;
        *slash = 0;
        if (lstat(dir, &st) || !S_ISDIR(st.st_mode) || !root_safe(&st)) return 0;
        if (!strcmp(dir, inside)) return 1;
    }
}

/* The directory chain above the tool root (/var, /var/opt) and the root itself. */
static int trusted_root(void) {
    struct stat st; const char *dirs[] = { "/var", "/var/opt", CD_ROOT };
    size_t i;
    for (i = 0; i < sizeof dirs / sizeof dirs[0]; i++)
        if (lstat(dirs[i], &st) || !S_ISDIR(st.st_mode) || !root_safe(&st)) return 0;
    return 1;
}

/* gid of group `name` from a root-owned, not group/other-writable /etc/group (no NSS). 0 when the
 * file is unsafe or unreadable, the line is missing or malformed, or the gid is 0 or above 65535.
 * With more than one line for the group, the FIRST line's gid is returned (what getgrnam() gives)
 * and *dup is set; the caller decides: the audio rule refuses a duplicated group (audio_gid), the
 * video group keeps the first line as before 0.1.7 (video_gid). Lines longer than the buffer are
 * read in pieces; only a piece that starts a line is matched. */
static gid_t group_gid(const char *name, int *dup) {
    struct stat st; FILE *f; char line[1024]; gid_t gid = 0; int count = 0, at_start = 1;
    size_t n = strlen(name);
    int fd = open("/etc/group", O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    *dup = 0;
    if (fd < 0) return 0;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || !root_safe(&st)) { close(fd); return 0; }
    f = fdopen(fd, "r");
    if (!f) { close(fd); return 0; }
    while (fgets(line, sizeof line, f)) {
        char *p, *end; int start = at_start;
        at_start = strchr(line, '\n') != NULL;
        if (!start || strncmp(line, name, n) || line[n] != ':') continue;
        if (++count > 1) continue;
        p = strchr(line + n + 1, ':');          /* end of the password field */
        if (!p) continue;
        end = strchr(p + 1, ':');
        if (!end) continue;
        *end = 0;
        gid = (gid_t)parse_id(p + 1);
    }
    fclose(f);
    if (count > 1) *dup = 1;
    return gid;
}

/* The one group rule (ADR-0024): the gid of CD_AUDIO_GROUP for the player, or 0 with *why set.
 * Refused when the group is missing or duplicated, when its gid is also the gid of
 * CD_AUDIO_FORBIDDEN_GROUP (or that group is duplicated), or when it equals a service uid or the
 * app uid (`app` 0: not checked). There is no plugin gate: withholding the group would not stop the
 * SmartX plugin from being loaded, so its presence is only reported (setup.js, status.json). */
static gid_t audio_gid(unsigned app, const char **why) {
    int dup = 0, forbidden_dup = 0;
    gid_t alsa = group_gid(CD_AUDIO_GROUP, &dup), forbidden = group_gid(CD_AUDIO_FORBIDDEN_GROUP, &forbidden_dup);
    *why = NULL;
    if (dup) { *why = "duplicated " CD_AUDIO_GROUP " line in /etc/group"; return 0; }
    if (!alsa) { *why = "no usable " CD_AUDIO_GROUP " group in /etc/group"; return 0; }
    if (forbidden_dup) { *why = "duplicated " CD_AUDIO_FORBIDDEN_GROUP " line in /etc/group"; return 0; }
    if (alsa == forbidden) { *why = CD_AUDIO_GROUP " has the gid of " CD_AUDIO_FORBIDDEN_GROUP; return 0; }
    if (alsa == CD_PLAYER_UID || alsa == CD_CORE_UID || (app && alsa == app)) { *why = CD_AUDIO_GROUP " gid equals a service or app uid"; return 0; }
    return alsa;
}

/* gid of "video" (first line, as before 0.1.7); a duplicated line is only reported when `warn`. */
static gid_t video_gid(int warn) {
    int dup = 0;
    gid_t gid = group_gid("video", &dup);
    if (dup && warn) fprintf(stderr, "cinedrive-launch: duplicated video line in /etc/group, using the first (gid %u)\n", (unsigned)gid);
    return gid;
}

static int state_dir_ok(void) {
    struct stat st;
    return !lstat(CD_STATE_DIR, &st) && S_ISDIR(st.st_mode) && st.st_uid == CD_CORE_UID && !(st.st_mode & 0077);
}

static void close_from(int lowest) {
    long max = sysconf(_SC_OPEN_MAX); int fd;
    if (max < 0 || max > 65536) max = 65536;
    for (fd = lowest; fd < max; fd++) close(fd);
}

/* setgroups + setresgid(gid) + setresuid(uid), then prove root cannot be regained and that the
 * credentials are exactly the requested ones. */
static int drop_g(uid_t uid, gid_t gid, const gid_t *groups, size_t ngroups) {
    gid_t got[16]; int n, i; size_t j;
    if (ngroups > 16 || setgroups(ngroups, groups) || setresgid(gid, gid, gid) || setresuid(uid, uid, uid)) { perror("cinedrive-launch: privilege drop"); return 0; }
    if (!setuid(0) || !seteuid(0) || !setgid(0) || !setegid(0) || getuid() != uid || geteuid() != uid || getgid() != gid || getegid() != gid) {
        fail("privileges could be regained"); return 0;
    }
    n = getgroups(16, got);
    if (n != (int)ngroups) { fail("unexpected supplementary groups"); return 0; }
    for (i = 0; i < n; i++) {
        int found = 0;
        if (got[i] == 0) { fail("root group kept"); return 0; }
        for (j = 0; j < ngroups; j++) if (got[i] == groups[j]) found = 1;
        if (!found) { fail("unexpected supplementary groups"); return 0; }
    }
    return 1;
}

/* JSON self-check. smartxGid/smartxWhy are the audio rule WITHOUT the app-uid clash test (--check
 * has no app uid): the player start also refuses a gid equal to the app uid, which status.json
 * (setup.js, run with the app uid) reports. smartxWhy is the refusal reason, null when usable. */
static int check(void) {
    char real[PATH_MAX], smartx[12] = "null"; int core = 0, node = 0, player = 0, root = trusted_root();
    const char *why; gid_t alsa = audio_gid(0, &why);
    if (root) {
        core = trusted_file(CD_CORE_MAIN, CD_ROOT, real);
        player = trusted_file(CD_PLAYER_BIN, CD_ROOT, real);
    }
    node = trusted_file(CD_NODE, NULL, real);
    if (alsa) snprintf(smartx, sizeof smartx, "%u", (unsigned)alsa);
    /* every reason is a compile-time literal without quotes or backslashes: no JSON escaping needed */
    printf("{\"launcher\":1,\"coreUid\":%u,\"playerUid\":%u,\"root\":%s,\"node\":%s,\"coreMain\":%s,\"player\":%s,\"videoGid\":%u,\"smartxGid\":%s,\"smartxWhy\":%s%s%s}\n",
           CD_CORE_UID, CD_PLAYER_UID, root ? "true" : "false", node ? "true" : "false", core ? "true" : "false",
           player ? "true" : "false", (unsigned)video_gid(0), smartx, why ? "\"" : "", why ? why : "null", why ? "\"" : "");
    return root && node && core ? 0 : 1;
}

int main(int argc, char **argv) {
    char real[PATH_MAX], app_text[8], ctl_peer[8];
    unsigned app;
    struct rlimit nocore = { 0, 0 };
    if (getuid() != 0 || geteuid() != 0) { fail("root service only"); return REFUSE; }
    if (argc == 2 && !strcmp(argv[1], "--check")) return check();
    if (argc < 4 || strcmp(argv[2], "--app-uid")) { fail("usage: cinedrive-launch core|player --app-uid A [--version X.Y.Z]"); return REFUSE; }
    app = parse_id(argv[3]);
    if (app < APP_UID_MIN || app > APP_UID_MAX || app == CD_CORE_UID || app == CD_PLAYER_UID) { fail("bad app uid"); return REFUSE; }
    snprintf(app_text, sizeof app_text, "%u", app);
    snprintf(ctl_peer, sizeof ctl_peer, "%u", CD_CORE_UID);
    if (!trusted_root()) { fail("untrusted tool root"); return REFUSE; }
    if (setrlimit(RLIMIT_CORE, &nocore)) { perror("cinedrive-launch: RLIMIT_CORE"); return REFUSE; }

    if (!strcmp(argv[1], "core")) {
        static char e_app[48], e_ver[48];
        char *env[20]; int n = 0;
        if (argc != 6 || strcmp(argv[4], "--version") || !valid_version(argv[5])) { fail("core needs --app-uid A --version X.Y.Z"); return REFUSE; }
        if (!trusted_file(CD_NODE, NULL, real)) { fail("untrusted " CD_NODE); return REFUSE; }
        if (!trusted_file(CD_CORE_MAIN, CD_ROOT, real)) { fail("untrusted Core entry point"); return REFUSE; }
        if (!state_dir_ok()) { fail("state dir must be a 0700 directory of the Core uid"); return REFUSE; }
        snprintf(e_app, sizeof e_app, "CINEDRIVE_APP_UID=%s", app_text);
        snprintf(e_ver, sizeof e_ver, "CINEDRIVE_VERSION=%s", argv[5]);
        env[n++] = "PATH=/usr/bin:/bin";
        env[n++] = "LANG=C.UTF-8";
        env[n++] = "HOME=" CD_STATE_DIR;
        env[n++] = "TMPDIR=" CD_CACHE_DIR;
        env[n++] = "CINEDRIVE_PLATFORM=mgu";
        env[n++] = "CINEDRIVE_STATE_DIR=" CD_STATE_DIR;
        env[n++] = "CINEDRIVE_CACHE_DIR=" CD_CACHE_DIR;
        env[n++] = "CINEDRIVE_IMG_DIR=" CD_IMG_DIR;
        env[n++] = "CINEDRIVE_CORE_SOCK=" CD_CORE_SOCK;
        env[n++] = "CINEDRIVE_CORE_SOCK_MODE=0660";
        env[n++] = "CINEDRIVE_PLAYER_CTL_SOCK=" CD_PLAYER_CTL_SOCK;
        env[n++] = e_app;
        env[n++] = e_ver;
        env[n] = NULL;
        {
            gid_t groups[1] = { CD_CORE_UID };
            if (!drop_g(CD_CORE_UID, CD_CORE_UID, groups, 1)) return REFUSE;
        }
        if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) { perror("cinedrive-launch: no_new_privs"); return REFUSE; }
        umask(0027);
        if (chdir(CD_STATE_DIR)) { perror("cinedrive-launch: chdir"); return REFUSE; }
        close_from(3);
        {
            char *args[] = { "node", real, NULL };   /* real path of main.js */
            execve(CD_NODE, args, env);
        }
        perror("cinedrive-launch: exec core");
        return 127;
    }

    if (!strcmp(argv[1], "player")) {
        char *env[] = { "PATH=/usr/bin:/bin", "LANG=C.UTF-8", "HOME=/", "TMPDIR=" CD_MEDIA_DIR, NULL };
        char smartx_text[8];
        gid_t groups[3]; size_t ngroups = 0; gid_t video, alsa; const char *why;
        if (argc != 4) { fail("player takes only --app-uid A"); return REFUSE; }
        if (!trusted_file(CD_PLAYER_BIN, CD_ROOT, real)) { fail("untrusted player binary"); return REFUSE; }
        groups[ngroups++] = CD_PLAYER_UID;
        video = video_gid(1);
        if (video && video != CD_PLAYER_UID) groups[ngroups++] = video;   /* /dev/dri/renderD128 is root:video 0660 */
        /* The one group rule (ADR-0024): with a usable audio group it is the primary gid too, because
         * SmartX creates its lock file under the writer's primary group. The player keeps its own
         * group as a supplementary one (MGVF A:P 0660, media dir P:P). */
        alsa = audio_gid(app, &why);
        if (alsa && alsa != video) groups[ngroups++] = alsa;
        if (!alsa) fprintf(stderr, "cinedrive-launch: player without the audio group: %s\n", why ? why : "refused");
        snprintf(smartx_text, sizeof smartx_text, "%u", (unsigned)alsa);
        if (!drop_g(CD_PLAYER_UID, alsa ? alsa : CD_PLAYER_UID, groups, ngroups)) return REFUSE;
        if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)) { perror("cinedrive-launch: prctl"); return REFUSE; }
        umask(0022);
        if (chdir("/")) { perror("cinedrive-launch: chdir"); return REFUSE; }
        close_from(3);
        {
            char *args[24]; int n = 0;
            args[n++] = "cinedrive-playerd";
            args[n++] = "--socket"; args[n++] = CD_PLAYER_SOCK; args[n++] = "--socket-mode"; args[n++] = "0660";
            args[n++] = "--peer-uid"; args[n++] = app_text;
            args[n++] = "--ctl-socket"; args[n++] = CD_PLAYER_CTL_SOCK; args[n++] = "--ctl-socket-mode"; args[n++] = "0660";
            args[n++] = "--ctl-peer-uid"; args[n++] = ctl_peer;
            args[n++] = "--mgvf"; args[n++] = CD_MGVF_FILE; args[n++] = "--no-create-mgvf";
            args[n++] = "--media-dir"; args[n++] = CD_MEDIA_DIR;
            if (alsa) { args[n++] = "--smartx-gid"; args[n++] = smartx_text; }
            args[n] = NULL;
            execve(real, args, env);
        }
        perror("cinedrive-launch: exec player");
        return 127;
    }
    fail("unknown role");
    return REFUSE;
}
