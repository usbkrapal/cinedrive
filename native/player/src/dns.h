/* SPDX-License-Identifier: MIT */
/* Host name lookup through the mgu-uplink lease's DNS servers (docs/PLAYER.md §4.1).
 * On the head unit the system resolver (/etc/resolv.conf -> 127.0.0.1) answers no internet names;
 * mgu-uplink routes our uid but leaves name lookup to each process: allowed processes resolve
 * through the `dns` servers of /run/mgu-uplink/lease.json (IPv4 egress only). This module reads
 * that lease (again on every lookup: it changes with every network switch) and asks its servers
 * with plain UDP A queries (RFC 1035), with a timeout and an abort flag. No lease, or a lease
 * without usable servers: the caller uses the system resolver as before.
 * Never logs anything but the host name. */
#ifndef CD_DNS_H
#define CD_DNS_H

#include <stddef.h>
#include <stdint.h>
#include <netinet/in.h>

#define CD_DNS_DEFAULT_LEASE "/run/mgu-uplink/lease.json"
#define CD_DNS_MAX_SERVERS 4
#define CD_DNS_MAX_ADDRS 8
#define CD_DNS_MAX_LEASE_BYTES 16384

enum {
    CD_DNS_NO_LEASE = 0,     /* no lease file or no usable server in it: use the system resolver */
    CD_DNS_E_FAIL = -1,      /* the lease's servers gave no address (timeout, refused, error) */
    CD_DNS_E_ABORT = -2,     /* abort flag set */
    CD_DNS_E_NXDOMAIN = -3,  /* the name does not exist, or has no A record */
    CD_DNS_E_TRUNC = -4,     /* response truncated (TC) */
    CD_DNS_E_SERVFAIL = -5,  /* any other error rcode */
    CD_DNS_E_BAD = -6        /* malformed, or not the answer to our query (ignored, keep waiting) */
};

typedef struct {
    struct sockaddr_in sa[CD_DNS_MAX_SERVERS];
    int n;
} cd_dns_servers;

/* The lease file to read (default CD_DNS_DEFAULT_LEASE). NULL or "" switches lease DNS off. Set
 * once at start-up, before any session thread runs. */
void cd_dns_set_lease_path(const char *path);
const char *cd_dns_lease_path(void);

/* Parses a lease object: `dns` entries "a.b.c.d" or "a.b.c.d:port" (IPv4 only; IPv6 and anything
 * else are skipped). Returns the number of servers (0..CD_DNS_MAX_SERVERS). */
int cd_dns_parse_lease(const char *text, size_t len, cd_dns_servers *out);
/* Reads and parses the lease file; 0 when it is missing, unreadable, too large or has no server. */
int cd_dns_read_lease(const char *path, cd_dns_servers *out);

/* 1 when name is a host name we would ask about (letters, digits, '-', '.', labels 1..63, <= 253). */
int cd_dns_name_ok(const char *name);
/* Builds an A/IN query with RD. Returns its length, or -1 (bad name, buffer too small). */
int cd_dns_build_query(uint8_t *buf, size_t cap, uint16_t id, const char *name);
/* Parses a response to the query (id, name): the IPv4 addresses of name, following CNAMEs inside
 * the answer. Returns the count (> 0) or a CD_DNS_E_* code; *ttl (if not NULL) = the smallest TTL
 * on the way. */
int cd_dns_parse_response(const uint8_t *buf, size_t len, uint16_t id, const char *name,
                          struct in_addr *out, int max, uint32_t *ttl);

/* Asks the servers in turn (two rounds) until one answers, within timeout_ms. Returns the count
 * (> 0) or CD_DNS_E_FAIL / CD_DNS_E_NXDOMAIN / CD_DNS_E_ABORT. */
int cd_dns_query(const cd_dns_servers *sv, const char *name, int timeout_ms, volatile int *abort,
                 struct in_addr *out, int max, uint32_t *ttl);

/* What the HTTP client calls: the lease's servers for host (with a small cache that is dropped
 * when the lease's servers change). Returns the count (> 0), CD_DNS_NO_LEASE (use the system
 * resolver), CD_DNS_E_FAIL / CD_DNS_E_NXDOMAIN, or CD_DNS_E_ABORT. */
int cd_dns_lease_lookup(const char *host, int timeout_ms, volatile int *abort, struct in_addr *out, int max);
/* Test hook: forgets the cache. */
void cd_dns_cache_clear(void);

#endif
