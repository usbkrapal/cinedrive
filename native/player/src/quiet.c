/* SPDX-License-Identifier: MIT */
#include "quiet.h"

#include <math.h>
#include <string.h>

/* Mean square of the window of win_ms that starts at block i, or -1 when there is none (a hole, an undecoded
 * block, or the sound ends first). */
static double window_level(const cd_qblk *b, int n, int i, int win_ms)
{
    double e = 0, k = 0;
    int64_t s = b[i].ms, end = s;
    int j;
    for (j = i; j < n && b[j].ms < s + win_ms; j++) {
        if (b[j].n <= 0 || (j > i && (b[j].ms < b[j - 1].ms || b[j].ms - b[j - 1].end_ms > CD_QUIET_GAP_MS))) return -1;
        e += b[j].sumsq;
        k += b[j].n;
        end = b[j].end_ms;
    }
    return k > 0 && end >= s + win_ms ? e / k : -1;
}

int cd_quiet_find(const cd_qblk *b, int n, int64_t lo_ms, int64_t hi_ms, int win_ms, cd_quiet_res *res)
{
    double tot = 0, cnt = 0, min = -1, m;
    int i;
    memset(res, 0, sizeof *res);
    for (i = 0; i < n; i++) { tot += b[i].sumsq; cnt += b[i].n; }
    res->avg = cnt > 0 ? tot / cnt : 0;
    if (win_ms <= 0 || hi_ms < lo_ms) return -1;
    for (i = 0; i < n && b[i].ms <= hi_ms; i++)
        if (b[i].ms >= lo_ms && (m = window_level(b, n, i, win_ms)) >= 0 && (min < 0 || m < min)) min = m;
    if (min < 0) return -1;
    /* the latest window as quiet as the quietest within CD_QUIET_TIE (or both below CD_QUIET_FLOOR) */
    for (i = 0; i < n && b[i].ms <= hi_ms; i++)
        if (b[i].ms >= lo_ms && (m = window_level(b, n, i, win_ms)) >= 0 && m <= min * CD_QUIET_TIE + CD_QUIET_FLOOR) {
            res->found = 1;
            res->start_ms = b[i].ms;
            res->level = m;
        }
    return 0;
}

int cd_quiet_db(double level, double ref)
{
    double d;
    if (!(ref > 0)) return 0;
    if (!(level > 0)) return -120;
    d = 10.0 * log10(level / ref);
    if (d < -120) d = -120;
    if (d > 60) d = 60;
    return (int)lround(d);
}
