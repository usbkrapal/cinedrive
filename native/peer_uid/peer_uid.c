/* SPDX-License-Identifier: MIT */
/* peer_uid.node: SO_PEERCRED uid of a connected Unix socket, for Node 8 (N-API).
 *
 *   require('./peer_uid.node').peerUid(socket._handle.fd) -> uid (u32); throws on error
 *
 * Copied from mgu-lampa native/peer_uid.c (MIT, Copyright (c) 2026 mgu-lampa contributors; see
 * THIRD_PARTY_NOTICES.md). Changes: formatting, comments, fd range check. Used by
 * services/cinedrive-core/main.js (ADR-0012 §7). Built against the Node 8.16.2 headers in Ubuntu
 * 18.04 (glibc 2.27) by release/native_build.py; loads on Node 8.9.4 and 8.16.2. */
#define _GNU_SOURCE
#define NAPI_VERSION 3
#include <node_api.h>
#include <sys/socket.h>
#include <sys/types.h>

static napi_value peer_uid(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1], result;
    int32_t fd;
    struct ucred cred;
    socklen_t size = sizeof cred;
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0) {
        napi_throw_type_error(env, NULL, "socket fd required");
        return NULL;
    }
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &size) || size != sizeof cred) {
        napi_throw_error(env, NULL, "peer credential query failed");
        return NULL;
    }
    napi_create_uint32(env, (uint32_t)cred.uid, &result);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_value fn;
    napi_create_function(env, "peerUid", NAPI_AUTO_LENGTH, peer_uid, NULL, &fn);
    napi_set_named_property(env, exports, "peerUid", fn);
    return exports;
}

/* Node 8 discovers modules through constructor registration (mgu-lampa note: the stock MGU loader
 * does not find NAPI_MODULE exports alone). Keep the stable N-API function ABI. */
static napi_module registration = { 1, 0, __FILE__, init, "peer_uid", NULL, { NULL } };
__attribute__((constructor)) static void register_peer(void) {
    napi_module_register(&registration);
}
