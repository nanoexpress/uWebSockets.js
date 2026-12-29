/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#ifndef ADDON_FILE_SENDER_H
#define ADDON_FILE_SENDER_H

/* What res.respondWithFile needs beside the response: the file, opened on the event loop thread, and its callback */

#include <cstdint>
#include <cstring>
#include <memory>
#include <sys/stat.h>

#include <node.h>
#include <uv.h>
#include <v8.h>

#include "AsyncCallback.h"
#include "Utilities.h"

namespace FileSender {

using namespace v8;

/* Opens the file for its bytes up to end. As FileReader does, it never opens what its stat does not say is a regular
 * file, nor waits in open() for what was put at the path after the stat. Returns -1 when it threw: the error of
 * libuv as fs has it, EISDIR for a directory and EINVAL for what else is no file, or a RangeError for a shorter file */
static int open(Isolate *isolate, Local<Value> value, uint64_t end) {
    if (!value->IsString()) {
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "uWS.HttpResponse.respondWithFile: the path must be a string.")));
        return -1;
    }
    String::Utf8Value path(isolate, value);
    if (strlen(*path) != (size_t) path.length()) {
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "uWS.HttpResponse.respondWithFile: the path must not contain null bytes.")));
        return -1;
    }

    uv_fs_t req;
    uint64_t size = 0;
    auto checkRegular = [&req, &size](int error) -> int {
        int type = (int) req.statbuf.st_mode & S_IFMT;
        size = req.statbuf.st_size;
        uv_fs_req_cleanup(&req);
        return error || type == S_IFREG ? error : type == S_IFDIR ? UV_EISDIR : UV_EINVAL;
    };
    int fd = -1;
    int error = checkRegular(uv_fs_stat(nullptr, &req, *path, nullptr));
    if (!error) {
        fd = uv_fs_open(nullptr, &req, *path, UV_FS_O_RDONLY | UV_FS_O_NONBLOCK | UV_FS_O_NOCTTY, 0, nullptr);
        uv_fs_req_cleanup(&req);
        error = fd < 0 ? fd : checkRegular(uv_fs_fstat(nullptr, &req, fd, nullptr));
    }
    if (!error && size >= end) {
        return fd;
    }

    if (fd >= 0) {
        uv_fs_close(nullptr, &req, fd, nullptr);
        uv_fs_req_cleanup(&req);
    }
    isolate->ThrowException(error ? node::UVException(isolate, error, "open", nullptr, *path, nullptr)
        : Exception::RangeError(String::NewFromUtf8Literal(isolate, "uWS.HttpResponse.respondWithFile: the file ends before offset + length.")));
    return -1;
}

/* What ends the response res: it is not to be used any more then, as after end(), and the callback is told */
static auto onEnd(Isolate *isolate, Local<Object> res, Local<Function> callback) {
    return [res = NoexceptPersistent<Object>(isolate, res),
            callback = std::make_unique<AsyncCallback>(isolate, callback, "uWS.HttpResponse.respondWithFile")](bool sent) {
        /* Two pointers fit in MoveOnlyFunction without a heap allocation. */
        Isolate *isolate = Isolate::GetCurrent();
        HandleScope hs(isolate);
        setInternalPointer(res.Get(isolate), nullptr);
        Local<Value> argv[] = {Boolean::New(isolate, sent)};
        callback->call(1, argv);
    };
}

}

#endif
