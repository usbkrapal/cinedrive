/* SPDX-License-Identifier: MIT */
/* Minimal assertion helpers for the C unit tests (ctest). */
#ifndef CD_CHECK_H
#define CD_CHECK_H
#include <stdio.h>
#include <string.h>
static int cd_fails, cd_checks;
#define CHECK(cond) do { cd_checks++; if (!(cond)) { cd_fails++; fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #cond); } } while (0)
#define CHECK_EQ_INT(a, b) do { long long _a = (long long)(a), _b = (long long)(b); cd_checks++; if (_a != _b) { cd_fails++; fprintf(stderr, "%s:%d: %s == %lld, expected %lld\n", __FILE__, __LINE__, #a, _a, _b); } } while (0)
#define CHECK_EQ_STR(a, b) do { const char *_a = (a), *_b = (b); cd_checks++; if (!_a || strcmp(_a, _b)) { cd_fails++; fprintf(stderr, "%s:%d: %s == \"%s\", expected \"%s\"\n", __FILE__, __LINE__, #a, _a ? _a : "(null)", _b); } } while (0)
#define DONE(name) do { printf("%s: %d checks, %d failed\n", name, cd_checks, cd_fails); return cd_fails ? 1 : 0; } while (0)
#endif
