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

#ifndef ADDON_COMPRESSOR_H
#define ADDON_COMPRESSOR_H

/* compress(body, callback, codec, ...parameters): a body compressed whole, in one call, for express.compression()
 * (src/express/lib/compression.js). node:zlib makes a stream for each, its one-shot functions too, and for a body of a
 * few kB that costs more than to compress it.
 *
 * Without a callback the work is done here and the bytes are returned. With one it is one job on libuv's thread pool,
 * and the callback gets them, in the async context of the call. Undefined takes their place where Node.js does not
 * export the codec, or the codec refuses the parameters: node:zlib is for those. */

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#ifndef _WIN32
#include <dlfcn.h>
#endif

#include <node.h>
#include <uv.h>
#include <v8.h>
#include <zlib.h>

#include "AsyncCallback.h"
#include "Utilities.h"

namespace Compressor {

using namespace v8;

/* The parameters of DEFLATE are windowBits (with 16 added for the format of gzip), level, memLevel and strategy, those
 * of BROTLI quality, lgwin and mode, that of ZSTD is the level */
enum Codec { DEFLATE, BROTLI, ZSTD };
constexpr int PARAMETERS = 4;

/* Node.js exports its Brotli and zstd as it exports its zlib, but ships no headers of them: these are functions of
 * their stable API. The Node.js of Windows does not export them, nor does one before 22.15 have zstd */
struct Exported {
    size_t (*brotliBound)(size_t length);
    int (*brotli)(int quality, int lgwin, int mode, size_t length, const uint8_t *in, size_t *size, uint8_t *out);
    size_t (*zstdBound)(size_t length);
    size_t (*zstd)(void *out, size_t size, const void *in, size_t length, int level);
    unsigned int (*zstdIsError)(size_t result);

    Exported() {
        find(brotliBound, "BrotliEncoderMaxCompressedSize");
        find(brotli, "BrotliEncoderCompress");
        find(zstdBound, "ZSTD_compressBound");
        find(zstd, "ZSTD_compress");
        find(zstdIsError, "ZSTD_isError");
    }

    template <class F>
    static void find(F &function, const char *name) {
#ifdef _WIN32
        function = nullptr;
#else
        function = (F) dlsym(RTLD_DEFAULT, name);
#endif
    }

    static const Exported &ofNode() {
        static const Exported exported;
        return exported;
    }
};

/* A state of deflate: 268 kB, which take about as long to allocate and to set up as a body of 1 kB to compress */
struct Deflate {
    z_stream stream = {};
    int parameters[PARAMETERS];
    bool ready = false;

    ~Deflate() {
        if (ready) {
            deflateEnd(&stream);
        }
    }

    /* Set back for the next body, set up anew for other parameters */
    bool begin(const int *wanted) {
        if (ready && !memcmp(parameters, wanted, sizeof(parameters))) {
            return deflateReset(&stream) == Z_OK;
        }
        if (ready) {
            deflateEnd(&stream);
        }
        stream = {};
        memcpy(parameters, wanted, sizeof(parameters));
        ready = deflateInit2(&stream, wanted[1], Z_DEFLATED, wanted[0], wanted[2], wanted[3]) == Z_OK;
        return ready;
    }
};

/* The most a body of this length can take. 0 for a codec that is not there */
static size_t bound(int codec, size_t length) {
    const Exported &node = Exported::ofNode();
    switch (codec) {
        case DEFLATE:
            /* what deflateBound() says for any parameters, and the 18 bytes around it of gzip */
            return length > UINT32_MAX / 2 ? 0 : length + (length >> 3) + (length >> 7) + 32;
        case BROTLI:
            return node.brotli && node.brotliBound ? node.brotliBound(length) : 0;
        case ZSTD:
            return node.zstd && node.zstdBound && node.zstdIsError ? node.zstdBound(length) : 0;
    }
    return 0;
}

/* Returns how many bytes of out were written, 0 when it failed */
static size_t compressTo(uint8_t *out, size_t size, std::string_view body, int codec, const int *parameters, Deflate &deflate) {
    const Exported &node = Exported::ofNode();
    const uint8_t *in = (const uint8_t *) body.data();
    if (codec == DEFLATE) {
        if (!deflate.begin(parameters)) {
            return 0;
        }
        z_stream &stream = deflate.stream;
        stream.next_in = (Bytef *) in;
        stream.avail_in = (uInt) body.length();
        stream.next_out = out;
        stream.avail_out = (uInt) size;
        return ::deflate(&stream, Z_FINISH) == Z_STREAM_END ? size - stream.avail_out : 0;
    }
    if (codec == BROTLI) {
        return node.brotli(parameters[0], parameters[1], parameters[2], body.length(), in, &size, out) ? size : 0;
    }
    size_t length = node.zstd(out, size, in, body.length(), parameters[0]);
    return node.zstdIsError(length) ? 0 : length;
}

/* One per environment (the main thread, a worker) */
struct State {
    Isolate *isolate;
    uv_loop_t *loop;
    Global<Context> context;
    node::AsyncCleanupHookHandle cleanupHook;
    /* Kept for the calls without a callback, the buffer as large as the largest of them needed */
    Deflate deflate;
    std::vector<uint8_t> buffer;
    /* The jobs, and the environment itself */
    unsigned int running = 1;
    /* The environment is being torn down: what still runs is dropped, done(doneArg) after the last of it */
    bool closing = false;
    void (*done)(void *) = nullptr;
    void *doneArg = nullptr;
};

static thread_local State *threadState = nullptr;

struct Job {
    uv_work_t work;
    AsyncCallback *callback;
    /* The body: in the memory of the caller's Buffer, which lives as long, or the bytes of a string */
    std::shared_ptr<BackingStore> memory;
    std::string text;
    std::string_view body;
    int codec;
    int parameters[PARAMETERS];
    /* written on the thread pool */
    uint8_t *out = nullptr;
    size_t length = 0;
};

static void work(uv_work_t *work) {
    Job *job = (Job *) work->data;
    size_t size = bound(job->codec, job->body.length());
    job->out = size ? (uint8_t *) malloc(size) : nullptr;
    if (!job->out) {
        return;
    }
    Deflate deflate;
    job->length = compressTo(job->out, size, job->body, job->codec, job->parameters, deflate);
    /* most of it was room for what does not compress */
    if (void *shrunk = job->length ? realloc(job->out, job->length) : nullptr) {
        job->out = (uint8_t *) shrunk;
    }
}

/* A job less, or the environment: the state goes with the last of them */
static void release(State *state) {
    if (--state->running != 0) {
        return;
    }
    void (*done)(void *) = state->done;
    void *doneArg = state->doneArg;
    delete state;
    threadState = nullptr;
    done(doneArg);
}

static void after(uv_work_t *work, int) {
    Job *job = (Job *) work->data;
    State *state = threadState;
    Isolate *isolate = state->isolate;
    HandleScope handleScope(isolate);
    if (!state->closing) {
        Context::Scope contextScope(state->context.Get(isolate));
        Local<Value> result = Undefined(isolate);
        if (job->length) {
            std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(job->out, job->length, [](void *data, size_t, void *) {
                free(data);
            }, nullptr);
            job->out = nullptr;
            result = ArrayBuffer::New(isolate, std::move(store));
        }
        job->callback->call(1, &result);
    }
    free(job->out);
    delete job->callback;
    delete job;
    release(state);
}

static void cleanup(void *arg, void (*done)(void *), void *doneArg) {
    State *state = (State *) arg;
    state->closing = true;
    state->context.Reset();
    state->done = done;
    state->doneArg = doneArg;
    release(state);
}

/* compress(body: string | ArrayBufferView, callback: function | undefined, codec: number, ...parameters: number[]) */
static void compress(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    State *state = threadState;
    auto integer = [&args](int i) {
        return args[i]->IsInt32() ? args[i].As<Int32>()->Value() : 0;
    };
    int codec = integer(2);
    int parameters[PARAMETERS];
    for (int i = 0; i < PARAMETERS; i++) {
        parameters[i] = integer(i + 3);
    }
    NativeString body(isolate, args[0]);
    if (body.isInvalid(args)) {
        return;
    }

    if (args[1]->IsFunction()) {
        Job *job = new Job;
        job->work.data = job;
        job->callback = new AsyncCallback(isolate, args[1].As<Function>(), "uWS.compress");
        if (args[0]->IsArrayBufferView()) {
            job->memory = args[0].As<ArrayBufferView>()->Buffer()->GetBackingStore();
            job->body = body.getString();
        } else {
            job->text = body.getString();
            job->body = job->text;
        }
        job->codec = codec;
        memcpy(job->parameters, parameters, sizeof(parameters));
        state->running++;
        uv_queue_work(state->loop, &job->work, work, after);
        return;
    }

    size_t size = bound(codec, body.getString().length());
    if (state->buffer.size() < size) {
        state->buffer.resize(size);
    }
    size_t length = size ? compressTo(state->buffer.data(), size, body.getString(), codec, parameters, state->deflate) : 0;
    if (length) {
        args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, state->buffer.data(), length));
    }
}

static Local<Function> init(Isolate *isolate) {
    Local<Context> context = isolate->GetCurrentContext();
    if (!threadState) {
        State *state = threadState = new State();
        state->isolate = isolate;
        state->loop = node::GetCurrentEventLoop(isolate);
        state->context.Reset(isolate, context);
        state->cleanupHook = node::AddEnvironmentCleanupHook(isolate, cleanup, state);
    }
    return Function::New(context, compress, Local<Value>(), 0, ConstructorBehavior::kThrow).ToLocalChecked();
}

}

#endif
