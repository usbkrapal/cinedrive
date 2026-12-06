/* SPDX-License-Identifier: MIT */
/* TEST FIXTURE ONLY (LD_PRELOAD shim, never shipped): getaddrinfo() hangs for 30 s and then fails
 * for host names ending in ".fixture-slow-dns.invalid", like a dead resolver. Every other name goes
 * to the real getaddrinfo. Used by integration.py (slow_dns_does_not_block_control).
 * While the file named by FAKE_PREAD_HANG_ARM exists, every pread() first sleeps FAKE_PREAD_HANG_MS:
 * a session thread stuck outside the decoder (abandoned_sessions_restart_the_process). */
#include <dlfcn.h>
#include <netdb.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

#define SUFFIX ".fixture-slow-dns.invalid"

typedef int (*gai_fn)(const char *, const char *, const struct addrinfo *, struct addrinfo **);

int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res)
{
    gai_fn real = (gai_fn)dlsym(RTLD_NEXT, "getaddrinfo");
    size_t n = node ? strlen(node) : 0, k = strlen(SUFFIX);
    if (n > k && strcmp(node + n - k, SUFFIX) == 0) {
        sleep(30);
        return EAI_AGAIN;
    }
    return real ? real(node, service, hints, res) : EAI_FAIL;
}

typedef ssize_t (*pread_fn)(int, void *, size_t, off_t);

ssize_t pread(int fd, void *buf, size_t n, off_t off)
{
    pread_fn real = (pread_fn)dlsym(RTLD_NEXT, "pread");
    const char *arm = getenv("FAKE_PREAD_HANG_ARM"), *ms = getenv("FAKE_PREAD_HANG_MS");
    if (arm && ms && access(arm, F_OK) == 0) {
        static const char msg[] = "fake_pread: hangs\n";
        if (write(2, msg, sizeof msg - 1) < 0) { /* the log only */ }
        usleep((useconds_t)atoi(ms) * 1000u);
    }
    return real ? real(fd, buf, n, off) : -1;
}
