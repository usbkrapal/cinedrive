/* SPDX-License-Identifier: MIT */
/* TEST FIXTURE ONLY (LD_PRELOAD shim, never shipped): getaddrinfo() hangs for 30 s and then fails
 * for host names ending in ".fixture-slow-dns.invalid", like a dead resolver. Every other name goes
 * to the real getaddrinfo. Used by integration.py (slow_dns_does_not_block_control). */
#include <dlfcn.h>
#include <netdb.h>
#include <string.h>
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
