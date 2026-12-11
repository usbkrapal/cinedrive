/* SPDX-License-Identifier: MIT */
/* Unit tests of src/card.c (docs/PLAYER.md §4.3b): the card's length rule, its frame count, the tag first, its
 * size, and the stop (cut to 0 bytes while a reader still has it open, then removed).
 *   test_card                     the tests
 *   test_card --emit-frame FILE   writes our silent ADTS frame (cd_at_silent_adts) to FILE: the fixture of the FAKE
 *                                 player (dev/fixtures/silent_frame.adts, Part 2) comes from here */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "atrans.h"
#include "card.h"
#include "check.h"

int main(int argc, char **argv)
{
    uint8_t frame[CD_AT_SILENT_MAX], tag[100], *buf;
    char dir[256], path[300];
    int flen, capped, fd, rfd;
    int64_t n;
    struct stat st;

    flen = cd_at_silent_adts(frame, sizeof frame);
    if (argc == 3 && strcmp(argv[1], "--emit-frame") == 0) {
        FILE *f;
        if (flen <= 0 || !(f = fopen(argv[2], "wb"))) return 1;
        fwrite(frame, 1, (size_t)flen, f);
        return fclose(f) == 0 ? 0 : 1;
    }
    CHECK(flen > 7 && flen <= CD_AT_SILENT_MAX);

    /* length: clamp(duration - from, 60 s, 60 min); 60 min with no duration */
    CHECK_EQ_INT(cd_card_len_ms(7200000, 0, &capped), 3600000);
    CHECK_EQ_INT(capped, 1);
    CHECK_EQ_INT(cd_card_len_ms(7200000, 5400000, &capped), 1800000);
    CHECK_EQ_INT(capped, 0);
    CHECK_EQ_INT(cd_card_len_ms(7200000, 7190000, &capped), 60000);    /* the last 10 s: still 60 s */
    CHECK_EQ_INT(cd_card_len_ms(7200000, 9000000, &capped), 60000);
    CHECK_EQ_INT(cd_card_len_ms(-1, 1000, &capped), 3600000);
    CHECK_EQ_INT(capped, 1);
    CHECK_EQ_INT(cd_card_frames(60000), 2813);                         /* ceil(60000 * 48 / 1024) */
    CHECK_EQ_INT(cd_card_frames(3600000), 168750);
    CHECK_EQ_INT(cd_card_frames(1), 1);

    snprintf(dir, sizeof dir, "%s/cd-test-card-XXXXXX", getenv("TMPDIR") ? getenv("TMPDIR") : "/tmp");
    CHECK(mkdtemp(dir) != NULL);
    snprintf(path, sizeof path, "%s/card-1.aac", dir);

    /* tag first, then exactly n frames */
    memcpy(tag, "ID3", 3);
    memset(tag + 3, 0x5a, sizeof tag - 3);
    fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0644);
    CHECK(fd >= 0);
    n = cd_card_frames(60000);
    CHECK_EQ_INT(cd_card_write(fd, tag, sizeof tag, frame, (size_t)flen, n), 0);
    close(fd);
    CHECK(stat(path, &st) == 0);
    CHECK_EQ_INT(st.st_size, (int64_t)sizeof tag + n * flen);
    buf = malloc((size_t)st.st_size);
    fd = open(path, O_RDONLY);
    CHECK(read(fd, buf, (size_t)st.st_size) == st.st_size);
    close(fd);
    CHECK(memcmp(buf, tag, sizeof tag) == 0);
    CHECK(memcmp(buf + sizeof tag, frame, (size_t)flen) == 0);
    CHECK(memcmp(buf + st.st_size - flen, frame, (size_t)flen) == 0);
    {
        int64_t k, bad = 0;
        for (k = 0; k < n; k++) bad += memcmp(buf + sizeof tag + k * flen, frame, (size_t)flen) != 0;
        CHECK_EQ_INT(bad, 0);
    }
    free(buf);
    /* no tag, a big card (60 min = 168750 frames) */
    unlink(path);
    fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0644);
    CHECK_EQ_INT(cd_card_write(fd, NULL, 0, frame, (size_t)flen, cd_card_frames(3600000)), 0);
    close(fd);
    CHECK(stat(path, &st) == 0 && st.st_size == 168750 * (int64_t)flen);
    printf("  60 min card: %lld bytes\n", (long long)st.st_size);

    /* stop: a reader that still has it open sees 0 bytes (its end), then the name is gone */
    rfd = open(path, O_RDONLY);
    CHECK(rfd >= 0);
    CHECK_EQ_INT(cd_card_kill(path), 0);
    CHECK(fstat(rfd, &st) == 0 && st.st_size == 0);
    CHECK(access(path, F_OK) != 0);
    close(rfd);
    CHECK_EQ_INT(cd_card_kill(path), -1);                              /* not there: nothing to do */
    /* a symlink at the name is removed, its target is never cut */
    {
        char target[320];
        snprintf(target, sizeof target, "%s/target", dir);
        fd = open(target, O_WRONLY | O_CREAT, 0644);
        CHECK(write(fd, "FIXTURE", 7) == 7);
        close(fd);
        CHECK(symlink(target, path) == 0);
        cd_card_kill(path);
        CHECK(stat(target, &st) == 0 && st.st_size == 7);
        CHECK(lstat(path, &st) != 0);
        unlink(target);
    }
    CHECK_EQ_INT(cd_card_write(-1, NULL, 0, frame, (size_t)flen, 1), -1);
    rmdir(dir);
    DONE("test_card");
}
