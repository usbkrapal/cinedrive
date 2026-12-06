/* SPDX-License-Identifier: MIT */
/* cinedrive-launch: root -> service-uid launcher of cinedrive-d (ARCHITECTURE §3, §9.1; ADR-0024).
 *
 *   cinedrive-launch core   --app-uid A --version X.Y.Z   exec /usr/bin/node <current>/services/cinedrive-core/main.js as uid C
 *   cinedrive-launch player --app-uid A                   exec <current>/bin/cinedrive-playerd as uid P (+ group video)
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

/* gid of group "video" from a root-owned, not group/other-writable /etc/group; 0 if none. */
static gid_t video_gid(void) {
    struct stat st; FILE *f; char line[1024]; gid_t gid = 0;
    int fd = open("/etc/group", O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return 0;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || !root_safe(&st)) { close(fd); return 0; }
    f = fdopen(fd, "r");
    if (!f) { close(fd); return 0; }
    while (fgets(line, sizeof line, f)) {
        char *p, *end;
        if (strncmp(line, "video:", 6)) continue;
        p = strchr(line + 6, ':');
        if (!p) break;
        end = strchr(p + 1, ':');
        if (!end) break;
        *end = 0;
        gid = (gid_t)parse_id(p + 1);
        break;
    }
    fclose(f);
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

/* setgroups + setresgid + setresuid, then prove root cannot be regained. */
static int drop(uid_t uid, const gid_t *groups, size_t ngroups) {
    if (setgroups(ngroups, groups) || setresgid(uid, uid, uid) || setresuid(uid, uid, uid)) { perror("cinedrive-launch: privilege drop"); return 0; }
    if (!setuid(0) || !seteuid(0) || !setgid(0) || getuid() != uid || geteuid() != uid || getgid() != uid || getegid() != uid) {
        fail("privileges could be regained"); return 0;
    }
    return 1;
}

static int check(void) {
    char real[PATH_MAX]; int core = 0, node = 0, player = 0, root = trusted_root();
    if (root) {
        core = trusted_file(CD_CORE_MAIN, CD_ROOT, real);
        player = trusted_file(CD_PLAYER_BIN, CD_ROOT, real);
    }
    node = trusted_file(CD_NODE, NULL, real);
    printf("{\"launcher\":1,\"coreUid\":%u,\"playerUid\":%u,\"root\":%s,\"node\":%s,\"coreMain\":%s,\"player\":%s,\"videoGid\":%u}\n",
           CD_CORE_UID, CD_PLAYER_UID, root ? "true" : "false", node ? "true" : "false", core ? "true" : "false",
           player ? "true" : "false", (unsigned)video_gid());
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
            if (!drop(CD_CORE_UID, groups, 1)) return REFUSE;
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
        gid_t groups[2]; size_t ngroups = 0; gid_t video;
        if (argc != 4) { fail("player takes only --app-uid A"); return REFUSE; }
        if (!trusted_file(CD_PLAYER_BIN, CD_ROOT, real)) { fail("untrusted player binary"); return REFUSE; }
        groups[ngroups++] = CD_PLAYER_UID;
        video = video_gid();
        if (video && video != CD_PLAYER_UID) groups[ngroups++] = video;   /* /dev/dri/renderD128 is root:video 0660 */
        if (!drop(CD_PLAYER_UID, groups, ngroups)) return REFUSE;
        if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)) { perror("cinedrive-launch: prctl"); return REFUSE; }
        umask(0022);
        if (chdir("/")) { perror("cinedrive-launch: chdir"); return REFUSE; }
        close_from(3);
        {
            char *args[] = { "cinedrive-playerd",
                "--socket", CD_PLAYER_SOCK, "--socket-mode", "0660", "--peer-uid", app_text,
                "--ctl-socket", CD_PLAYER_CTL_SOCK, "--ctl-socket-mode", "0660", "--ctl-peer-uid", ctl_peer,
                "--mgvf", CD_MGVF_FILE, "--no-create-mgvf", "--media-dir", CD_MEDIA_DIR, NULL };
            execve(real, args, env);
        }
        perror("cinedrive-launch: exec player");
        return 127;
    }
    fail("unknown role");
    return REFUSE;
}
