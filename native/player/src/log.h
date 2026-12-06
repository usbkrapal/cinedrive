/* SPDX-License-Identifier: MIT */
/* stderr logging. Never pass URLs, queries, userinfo, headers or titles: host names only. */
#ifndef CD_LOG_H
#define CD_LOG_H
#include <stddef.h>
void cd_log(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
/* Zeroes memory that held a URL or credentials (not optimised away). */
void cd_wipe(void *p, size_t n);
#endif
