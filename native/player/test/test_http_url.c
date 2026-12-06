/* SPDX-License-Identifier: MIT */
#include "check.h"
#include "http.h"

static cd_http h;

static int ok(const char *url)
{
    const char *why;
    cd_http_init(&h, NULL);
    return cd_http_parse_url(&h, url, &why) == CD_HTTP_OK;
}

static const char *why_of(const char *url)
{
    const char *why = NULL;
    cd_http_init(&h, NULL);
    cd_http_parse_url(&h, url, &why);
    return why;
}

int main(void)
{
    CHECK(ok("http://127.0.0.1:8090/stream/fake.mkv?link=FIXTUREHASH&index=1&play"));
    CHECK_EQ_STR(h.host, "127.0.0.1"); CHECK_EQ_STR(h.port, "8090");
    CHECK_EQ_STR(h.path, "/stream/fake.mkv?link=FIXTUREHASH&index=1&play");
    CHECK_EQ_STR(h.hosthdr, "127.0.0.1:8090");
    CHECK_EQ_STR(h.auth, "");
    CHECK(ok("http://media.test"));
    CHECK_EQ_STR(h.port, "80"); CHECK_EQ_STR(h.path, "/");
    CHECK(ok("http://media.test?x=1#frag"));
    CHECK_EQ_STR(h.path, "/?x=1");
    CHECK(ok("http://[::1]:8090/a"));
    CHECK_EQ_STR(h.host, "::1"); CHECK_EQ_STR(h.hosthdr, "[::1]:8090");
    /* userinfo is refused: credentials come as separate fields (ADR-0023) */
    CHECK_EQ_STR(why_of("http://fakeuser:fakepass@media.test/x"), "userinfo");
    CHECK_EQ_STR(why_of("http://fakeuser@media.test/x"), "userinfo");
    /* Basic credentials from fields (fake values) */
    cd_http_init(&h, NULL);
    CHECK(cd_http_set_basic(&h, "fakeuser", "fake@pass") == 0);
    CHECK_EQ_STR(h.auth, "ZmFrZXVzZXI6ZmFrZUBwYXNz"); /* base64("fakeuser:fake@pass") */
    CHECK(cd_http_set_basic(&h, "fakeuser", "") == 0);
    CHECK_EQ_STR(h.auth, "ZmFrZXVzZXI6");              /* base64("fakeuser:") */
    CHECK(cd_http_set_basic(&h, "fake:user", "x") < 0);
    CHECK_EQ_STR(h.auth, "");

    CHECK_EQ_STR(why_of("https://media.test/a"), "https_unsupported");
    CHECK_EQ_STR(why_of("ftp://media.test/a"), "scheme");
    CHECK(!ok("http://"));
    CHECK(!ok("http://:80/"));
    CHECK(!ok("http://media.test:0/"));
    CHECK(!ok("http://media.test:65536/"));
    CHECK(!ok("http://media.test:8x/"));
    CHECK(!ok("http://bad host/"));
    CHECK(!ok("http://media.test/a b"));
    CHECK(!ok("http://media.test/\x01"));
    CHECK(!ok("http://under_score.test/"));
    CHECK(!ok("http://[::1/"));
    DONE("test_http_url");
}
