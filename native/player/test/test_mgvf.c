/* SPDX-License-Identifier: MIT */
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>
#include "check.h"
#include "mgvf.h"

static uint32_t word(int fd, int k)
{
    uint8_t b[4];
    if (pread(fd, b, 4, 4 * k) != 4) return 0xFFFFFFFFu;
    return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24);
}

int main(void)
{
    char dir[] = "/tmp/cd-mgvf-XXXXXX", path[256], link_path[256];
    cd_mgvf v;
    int fd, i;
    uint8_t y[32 * 16], u[16 * 8], vv[16 * 8], px;
    struct stat st;
    CHECK(mkdtemp(dir) != NULL);
    snprintf(path, sizeof path, "%s/mgu-video-test", dir);
    snprintf(link_path, sizeof link_path, "%s/mgu-video-link", dir);

    CHECK(cd_mgvf_open(&v, path, 0, -1) < 0);                 /* production mode: must exist */
    CHECK_EQ_INT(cd_mgvf_open(&v, path, 1, -1), 0);
    CHECK(stat(path, &st) == 0 && (st.st_mode & 0777) == 0660);   /* created 0660, not world-readable */
    CHECK(cd_mgvf_configure(&v, 31, 16, 1, 0) < 0);       /* odd width */
    CHECK(cd_mgvf_configure(&v, 4096, 16, 1, 0) < 0);
    CHECK_EQ_INT(cd_mgvf_configure(&v, 32, 16, 1, 0), 0);
    fd = open(path, O_RDONLY);
    CHECK_EQ_INT(word(fd, 0), CD_MGVF_MAGIC);
    CHECK_EQ_INT(word(fd, 1), 1);
    CHECK_EQ_INT(word(fd, 2), 32); CHECK_EQ_INT(word(fd, 3), 16);
    CHECK_EQ_INT(word(fd, 4), 0); CHECK_EQ_INT(word(fd, 6), 3);
    CHECK_EQ_INT(word(fd, 7), 1); CHECK_EQ_INT(word(fd, 8), 0);
    for (i = 9; i < 16; i++) CHECK_EQ_INT(word(fd, i), 0);
    CHECK(fstat(fd, &st) == 0 && st.st_size == 64 + 3 * 32 * 16 * 3 / 2);
    /* frames go to slot (slot+1)%3, then slot, then seq */
    for (i = 0; i < 4; i++) {
        memset(y, 10 + i, sizeof y); memset(u, 100 + i, sizeof u); memset(vv, 200 + i, sizeof vv);
        CHECK_EQ_INT(cd_mgvf_write(&v, y, 32, u, 16, vv, 16), 0);
        CHECK_EQ_INT(word(fd, 4), i + 1);
        CHECK_EQ_INT(word(fd, 5), (i + 1) % 3);
        CHECK(pread(fd, &px, 1, 64 + ((i + 1) % 3) * 768) == 1 && px == 10 + i);          /* Y */
        CHECK(pread(fd, &px, 1, 64 + ((i + 1) % 3) * 768 + 512) == 1 && px == 100 + i);   /* U */
        CHECK(pread(fd, &px, 1, 64 + ((i + 1) % 3) * 768 + 640) == 1 && px == 200 + i);   /* V */
    }
    cd_mgvf_close(&v);
    /* reopen keeps seq monotonic */
    CHECK_EQ_INT(cd_mgvf_open(&v, path, 0, -1), 0);
    CHECK_EQ_INT(cd_mgvf_configure(&v, 16, 16, 0, 1), 0);
    CHECK_EQ_INT(word(fd, 4), 4);
    CHECK_EQ_INT(cd_mgvf_write(&v, y, 16, u, 8, vv, 8), 0);
    CHECK_EQ_INT(word(fd, 4), 5);
    cd_mgvf_close(&v);
    close(fd);
    /* links are refused */
    CHECK(symlink(path, link_path) == 0);
    CHECK(cd_mgvf_open(&v, link_path, 0, -1) < 0);
    unlink(link_path);
    CHECK(link(path, link_path) == 0);
    CHECK(cd_mgvf_open(&v, path, 0, -1) < 0);   /* two hard links */
    unlink(link_path);
    /* mode: any permission for "other" is refused (frames readable by anyone) */
    CHECK(chmod(path, 0644) == 0);
    CHECK_EQ_INT(cd_mgvf_open(&v, path, 0, -1), -EPERM);
    CHECK_EQ_INT(cd_mgvf_open(&v, path, 1, -1), -EPERM);         /* create mode does not take it over */
    CHECK(chmod(path, 0660) == 0);
    CHECK_EQ_INT(cd_mgvf_open(&v, path, 0, -1), 0);
    cd_mgvf_close(&v);
    /* owner: only our euid or the allowed peer uid (needs root to chown; Docker runs as root) */
    if (geteuid() == 0) {
        CHECK(chown(path, 12345, 0) == 0);
        CHECK_EQ_INT(cd_mgvf_open(&v, path, 0, -1), -EPERM);
        CHECK_EQ_INT(cd_mgvf_open(&v, path, 0, 12344), -EPERM);
        CHECK_EQ_INT(cd_mgvf_open(&v, path, 0, 12345), 0);
        cd_mgvf_close(&v);
    }
    unlink(path);
    rmdir(dir);
    DONE("test_mgvf");
}
