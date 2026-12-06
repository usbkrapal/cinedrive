/* SPDX-License-Identifier: MIT */
#include <stdlib.h>
#include "check.h"
#include "json.h"

static cd_jobj o;

static int parse(const char *s, const char **err)
{
    return cd_json_parse_object(s, strlen(s), &o, err);
}

static void expect_err(const char *s, const char *why)
{
    const char *err = NULL;
    CHECK_EQ_INT(parse(s, &err), -1);
    CHECK_EQ_STR(err, why);
}

int main(void)
{
    const char *err = NULL;
    const cd_jmember *m;
    char *big;
    cd_jw w;
    char buf[256];

    CHECK_EQ_INT(parse(" {\"cmd\":\"open\",\"id\":7,\"startMs\":1500,\"autoplay\":false,\"x\":null,"
                       "\"rect\":{\"w\":1,\"h\":[1,2,{\"a\":\"b\"}]},\"f\":1.5,\"neg\":-3} ", &err), 0);
    CHECK_EQ_INT(o.n, 8);
    m = cd_json_get(&o, "cmd"); CHECK(m && m->type == CD_J_STR); CHECK_EQ_STR(m->str, "open");
    m = cd_json_get(&o, "id"); CHECK(m && m->is_int && m->i == 7);
    m = cd_json_get(&o, "autoplay"); CHECK(m && m->type == CD_J_BOOL && m->b == 0);
    m = cd_json_get(&o, "rect"); CHECK(m && m->type == CD_J_OBJ);
    m = cd_json_get(&o, "f"); CHECK(m && m->type == CD_J_NUM && !m->is_int);
    m = cd_json_get(&o, "neg"); CHECK(m && m->is_int && m->i == -3);
    m = cd_json_get(&o, "x"); CHECK(m && m->type == CD_J_NULL);
    CHECK(cd_json_get(&o, "missing") == NULL);

    /* escapes and UTF-8 */
    CHECK_EQ_INT(parse("{\"s\":\"a\\n\\u00e9\\ud83d\\ude00\\\"\xc3\xa9\"}", &err), 0);
    m = cd_json_get(&o, "s");
    CHECK(m && m->slen == 1 + 1 + 2 + 4 + 1 + 2);
    CHECK(m && memcmp(m->str, "a\n\xc3\xa9\xf0\x9f\x98\x80\"\xc3\xa9", m->slen) == 0);

    /* rejections */
    expect_err("", "syntax");
    expect_err("[]", "syntax");
    expect_err("{\"a\":1,}", "syntax");
    expect_err("{\"a\":1} x", "syntax");
    expect_err("{\"a\":01}", "syntax");
    expect_err("{\"a\":tru}", "syntax");
    expect_err("{'a':1}", "syntax");
    expect_err("{\"a\":\"x\ty\"}", "syntax");          /* raw control char */
    expect_err("{\"a\":\"\xc0\xaf\"}", "utf8");         /* overlong */
    expect_err("{\"a\":\"\xed\xa0\x80\"}", "utf8");     /* surrogate in UTF-8 */
    expect_err("{\"a\":\"\xff\"}", "utf8");
    expect_err("{\"a\":\"\\ud800\"}", "utf8");          /* lone high surrogate */
    expect_err("{\"a\":\"\\udc00\"}", "utf8");
    expect_err("{\"a\":\"\\u0000\"}", "nul_in_string");
    expect_err("{\"a\":1,\"a\":2}", "duplicate_key");
    expect_err("{\"a\":[[[[[[[[[1]]]]]]]]]}", "depth");
    CHECK_EQ_INT(parse("{\"a\":[[[[[[1]]]]]]}", &err), 0);
    expect_err("{\"kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk\":1}", "key_too_long");
    {
        char many[1024] = "{";
        int k;
        for (k = 0; k < 33; k++) snprintf(many + strlen(many), sizeof many - strlen(many), "%s\"k%d\":1", k ? "," : "", k);
        strcat(many, "}");
        expect_err(many, "too_many_members");
    }
    big = malloc(CD_JSON_MAX_LINE + 10);
    memset(big, ' ', CD_JSON_MAX_LINE + 9);
    big[0] = '{'; big[CD_JSON_MAX_LINE + 8] = '}'; big[CD_JSON_MAX_LINE + 9] = 0;
    CHECK_EQ_INT(cd_json_parse_object(big, strlen(big), &o, &err), -1);
    CHECK_EQ_STR(err, "too_long");
    free(big);

    /* writer */
    cd_jw_begin(&w, buf, sizeof buf);
    cd_jw_str(&w, "ev", "x\"y\\z\n\x01\xff\xc3\xa9");
    cd_jw_int(&w, "n", -5);
    cd_jw_bool(&w, "b", 1);
    CHECK(cd_jw_end(&w) > 0);
    CHECK_EQ_STR(buf, "{\"ev\":\"x\\\"y\\\\z\\u000a\\u0001?\xc3\xa9\",\"n\":-5,\"b\":true}\n");
    /* the writer's output parses back */
    CHECK_EQ_INT(cd_json_parse_object(buf, strlen(buf) - 1, &o, &err), 0);
    cd_jw_begin(&w, buf, 8);
    cd_jw_str(&w, "long", "overflowing");
    CHECK_EQ_INT(cd_jw_end(&w), -1);
    /* nested objects keep their raw text so a caller can parse them again (session.open auth) */
    {
        static cd_jobj sub;
        const char *line = "{\"cmd\":\"x\",\"auth\":{\"user\":\"fakeuser\",\"password\":\"fake\\\"pw\"},\"a\":[1,{\"b\":2}]}";
        CHECK_EQ_INT(cd_json_parse_object(line, strlen(line), &o, &err), 0);
        m = cd_json_get(&o, "auth");
        CHECK(m && m->type == CD_J_OBJ && m->rawlen == strlen("{\"user\":\"fakeuser\",\"password\":\"fake\\\"pw\"}"));
        CHECK_EQ_INT(cd_json_parse_object(m->raw, m->rawlen, &sub, &err), 0);
        CHECK_EQ_STR(cd_json_get(&sub, "user")->str, "fakeuser");
        CHECK_EQ_STR(cd_json_get(&sub, "password")->str, "fake\"pw");
        m = cd_json_get(&o, "a");
        CHECK(m && m->type == CD_J_ARR && m->rawlen == strlen("[1,{\"b\":2}]") && memcmp(m->raw, "[1,{\"b\":2}]", m->rawlen) == 0);
    }
    DONE("test_json");
}
