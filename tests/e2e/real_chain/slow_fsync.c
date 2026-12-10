/* SPDX-License-Identifier: MIT */
/*
 * DESK TEST ONLY, never a car (tests/e2e/real_chain/README.md, phase car, cases stutter-*; ADR-0034).
 * LD_PRELOAD shim that makes fsync() and fdatasync() slow, like a slow flash under write load: each call
 * first sleeps a random time in [MIN, MAX] ms, then does the real call. MIN and MAX are read at every
 * call from the file named by $SLOW_FSYNC_FILE ("MIN MAX", "0" or a missing file = no delay), so a test
 * can switch it per case. Each delayed call writes one line to stderr: "slow_fsync: <name> <ms> ms".
 * Only the process started with LD_PRELOAD is affected (Core in run_car_film.sh), not its children
 * whose environment does not carry it (Core's relay process gets an environment built from scratch).
 * Build (Ubuntu 18.04, glibc 2.27): gcc -O2 -shared -fPIC -o slow_fsync.so slow_fsync.c -ldl
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static unsigned int seed;

static long pick_ms(void) {
    const char *f = getenv("SLOW_FSYNC_FILE");
    char buf[64];
    long lo = 0, hi = 0;
    int fd, n;
    if (!f || !*f) return 0;
    fd = open(f, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    n = (int)read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) return 0;
    buf[n] = 0;
    if (sscanf(buf, "%ld %ld", &lo, &hi) < 1) return 0;
    if (hi < lo) hi = lo;
    if (lo <= 0 && hi <= 0) return 0;
    if (!seed) seed = (unsigned int)time(NULL) ^ (unsigned int)getpid();
    return lo + (hi > lo ? (long)(rand_r(&seed) % (unsigned long)(hi - lo + 1)) : 0);
}

static void slow(const char *name) {
    long ms = pick_ms();
    struct timespec ts;
    char line[96];
    int n;
    if (ms <= 0) return;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (ms % 1000) * 1000000L;
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) { }
    n = snprintf(line, sizeof(line), "slow_fsync: %s %ld ms\n", name, ms);
    if (n > 0) { ssize_t w = write(2, line, (size_t)n); (void)w; }
}

int fsync(int fd) {
    static int (*real)(int);
    int saved;
    if (!real) real = (int (*)(int))dlsym(RTLD_NEXT, "fsync");
    saved = errno;
    slow("fsync");
    errno = saved;
    return real(fd);
}

int fdatasync(int fd) {
    static int (*real)(int);
    int saved;
    if (!real) real = (int (*)(int))dlsym(RTLD_NEXT, "fdatasync");
    saved = errno;
    slow("fdatasync");
    errno = saved;
    return real(fd);
}
