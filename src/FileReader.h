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

#ifndef ADDON_FILE_READER_H
#define ADDON_FILE_READER_H

/* uWS.readFile(path, maxSize, callback): the stat of a file and, when it is a regular file of at most maxSize bytes,
 * its bytes, from one job on libuv's thread pool (stat, open, fstat, read, close) and one callback, in the async
 * context of the call. fs.stat() and a read stream take a trip to the pool for each step. src/bun.js has the same
 * function on the fs of Bun.
 *
 * What it never does: open what its stat does not say is a regular file (a FIFO would block the thread, a device may
 * act on being opened), wait in open() for what was put at the path after the stat, read what is not a regular
 * file or more than maxSize bytes, keep a descriptor past the job, or call into JavaScript once the environment is
 * torn down: the jobs still running then are waited for and dropped. */

#include <climits>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/stat.h>

#include <node.h>
#include <uv.h>
#include <v8.h>

namespace FileReader {

using namespace v8;

/* The numbers of a stat as the callback gets them: those of fs.Stats, in the order of Node, then the nanoseconds of
 * each time within its second (Node 26 keeps those beside the milliseconds) */
enum {
    DEV, MODE, NLINK, UID, GID, RDEV, BLKSIZE, INO, SIZE, BLOCKS, ATIME_MS, MTIME_MS, CTIME_MS, BIRTHTIME_MS,
    ATIME_NS, MTIME_NS, CTIME_NS, BIRTHTIME_NS, STAT_LENGTH
};

/* One per environment (the main thread, a worker) */
struct State {
    Isolate *isolate;
    uv_loop_t *loop;
    Global<Context> context;
    node::AsyncCleanupHookHandle cleanupHook;
    unsigned int running = 0;
    /* The environment is being torn down: what still runs is dropped, done(doneArg) after the last of it */
    bool closing = false;
    void (*done)(void *) = nullptr;
    void *doneArg = nullptr;
};

static thread_local State *threadState = nullptr;

struct Job {
    uv_work_t work;
    uv_loop_t *loop;
    /* the callback is its resource */
    node::AsyncResource *async;
#if NODE_MAJOR_VERSION < 26
    /* The async context frame of the call, where AsyncLocalStorage keeps its stores on Node 24 (and on Node 22 with
     * --experimental-async-context-frame); the AsyncResource of Node 26 keeps it itself */
    Global<Value> frame;
#endif
    std::string path;
    uint64_t maxSize;
    /* written on the thread pool */
    int error = 0;
    const char *syscall = nullptr;
    bool stated = false;
    uv_stat_t stat;
    char *data = nullptr;
    size_t length = 0;
    bool read = false;
};

static bool isReadable(const uv_stat_t &stat, uint64_t maxSize) {
    return (stat.st_mode & S_IFMT) == S_IFREG && stat.st_size <= maxSize;
}

/* The bytes of the open file, up to the size its stat says: fewer when it was cut short meanwhile */
static void readAll(Job *job, uv_file fd) {
    size_t size = (size_t) job->stat.st_size;
    if (size != 0 && !(job->data = (char *) malloc(size))) {
        job->error = UV_ENOMEM;
        job->syscall = "read";
        return;
    }
    size_t length = 0;
    uv_fs_t req;
    while (length < size) {
        uv_buf_t buf = uv_buf_init(job->data + length, (unsigned int) std::min<size_t>(size - length, INT_MAX));
        int result = uv_fs_read(job->loop, &req, fd, &buf, 1, (int64_t) length, nullptr);
        uv_fs_req_cleanup(&req);
        if (result < 0) {
            free(job->data);
            job->data = nullptr;
            job->error = result;
            job->syscall = "read";
            return;
        }
        if (result == 0) {
            break;
        }
        length += (size_t) result;
    }
    job->length = length;
    job->read = true;
}

/* On the thread pool: libuv's file functions without a callback run where they are called */
static void work(uv_work_t *work) {
    Job *job = (Job *) work->data;
    uv_fs_t req;
    int result = uv_fs_stat(job->loop, &req, job->path.c_str(), nullptr);
    if (result == 0) {
        job->stat = req.statbuf;
    }
    uv_fs_req_cleanup(&req);
    if (result < 0) {
        job->error = result;
        job->syscall = "stat";
        return;
    }
    job->stated = true;
    if (!isReadable(job->stat, job->maxSize)) {
        return;
    }
    /* Not blocking: a FIFO put at the path since the stat would hold the thread in open() until a writer comes.
     * The flag does not apply to the reads of a regular file (it is 0 on Windows) */
    uv_file fd = uv_fs_open(job->loop, &req, job->path.c_str(), UV_FS_O_RDONLY | UV_FS_O_NONBLOCK | UV_FS_O_NOCTTY, 0, nullptr);
    uv_fs_req_cleanup(&req);
    if (fd < 0) {
        job->error = fd;
        job->syscall = "open";
        return;
    }
    /* The file opened may have replaced the one stated: what is read is told with its own stat */
    result = uv_fs_fstat(job->loop, &req, fd, nullptr);
    if (result == 0) {
        job->stat = req.statbuf;
    }
    uv_fs_req_cleanup(&req);
    if (result == 0 && isReadable(job->stat, job->maxSize)) {
        readAll(job, fd);
    }
    uv_fs_close(job->loop, &req, fd, nullptr);
    uv_fs_req_cleanup(&req);
}

static void finishCleanup(State *state) {
    void (*done)(void *) = state->done;
    void *doneArg = state->doneArg;
    delete state;
    threadState = nullptr;
    done(doneArg);
}

/* The stat as an Array of numbers. Not a Float64Array: an ArrayBuffer per call, kept by the caller while a large file
 * streams, about doubles the full garbage collections V8 does under the 64 kB buffers of the stream */
static Local<Value> statOf(Isolate *isolate, const uv_stat_t &s) {
    double values[STAT_LENGTH];
    values[DEV] = (double) s.st_dev;
    values[MODE] = (double) s.st_mode;
    values[NLINK] = (double) s.st_nlink;
    values[UID] = (double) s.st_uid;
    values[GID] = (double) s.st_gid;
    values[RDEV] = (double) s.st_rdev;
    values[BLKSIZE] = (double) s.st_blksize;
    values[INO] = (double) s.st_ino;
    values[SIZE] = (double) s.st_size;
    values[BLOCKS] = (double) s.st_blocks;
    const uv_timespec_t *times[4] = {&s.st_atim, &s.st_mtim, &s.st_ctim, &s.st_birthtim};
    for (int i = 0; i < 4; i++) {
#ifdef _WIN32
        /* as Node reads them there, through unsigned long */
        double sec = (double) (unsigned long) times[i]->tv_sec, nsec = (double) (unsigned long) times[i]->tv_nsec;
#else
        double sec = (double) times[i]->tv_sec, nsec = (double) times[i]->tv_nsec;
#endif
        /* As Node computes them in JavaScript, sec * 1e3 + nsec / 1e6, each step rounded: volatile keeps the compiler
         * from fusing the multiplication and the addition */
        volatile double ms = sec * 1e3;
        volatile double fraction = nsec / 1e6;
        values[ATIME_MS + i] = ms + fraction;
        values[ATIME_NS + i] = nsec;
    }
    Local<Value> elements[STAT_LENGTH];
    for (int i = 0; i < STAT_LENGTH; i++) {
        elements[i] = Number::New(isolate, values[i]);
    }
    return Array::New(isolate, elements, STAT_LENGTH);
}

/* On the event loop: the callback gets (error or null, the bytes or undefined, the stat or undefined) */
static void after(uv_work_t *work, int) {
    Job *job = (Job *) work->data;
    State *state = threadState;
    Isolate *isolate = state->isolate;
    HandleScope handleScope(isolate);
    if (!state->closing) {
        Local<Context> context = state->context.Get(isolate);
        Context::Scope contextScope(context);
        Local<Value> argv[3] = {Null(isolate), Undefined(isolate), Undefined(isolate)};
        if (job->error) {
            argv[0] = node::UVException(isolate, job->error, job->syscall, nullptr, job->path.c_str(), nullptr);
        }
        if (job->read) {
            if (job->length != 0) {
                std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(job->data, job->length, [](void *data, size_t, void *) {
                    free(data);
                }, nullptr);
                job->data = nullptr;
                argv[1] = ArrayBuffer::New(isolate, std::move(store));
            } else {
                argv[1] = ArrayBuffer::New(isolate, 0);
            }
        }
        if (job->stated) {
            argv[2] = statOf(isolate, job->stat);
        }
        Local<Object> resource = job->async->get_resource();
        Local<Function> callback = resource.As<Function>();
#if NODE_MAJOR_VERSION < 26
        /* What AsyncResource::MakeCallback does (async hooks, then the ticks and microtasks; an exception is uncaught),
         * in the frame of the call, which MakeCallback of Node 22 and 24 leaves out */
        {
            node::CallbackScope scope(isolate, resource, {job->async->get_async_id(), job->async->get_trigger_async_id()});
            Local<Value> outer = isolate->GetContinuationPreservedEmbedderData();
            isolate->SetContinuationPreservedEmbedderData(job->frame.Get(isolate));
            callback->Call(context, resource, 3, argv).IsEmpty();
            isolate->SetContinuationPreservedEmbedderData(outer);
        }
#else
        job->async->MakeCallback(callback, 3, argv).IsEmpty();
#endif
    }
    free(job->data);
    delete job->async;
    delete job;
    if (--state->running == 0 && state->closing) {
        finishCleanup(state);
    }
}

static void cleanup(void *arg, void (*done)(void *), void *doneArg) {
    State *state = (State *) arg;
    state->closing = true;
    state->context.Reset();
    state->done = done;
    state->doneArg = doneArg;
    if (state->running == 0) {
        finishCleanup(state);
    }
}

static void throwTypeError(Isolate *isolate, const char *message) {
    isolate->ThrowException(Exception::TypeError(String::NewFromUtf8(isolate, message).ToLocalChecked()));
}

/* readFile(path: string, maxSize: number, callback) */
static void readFile(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    if (!args[0]->IsString()) {
        return throwTypeError(isolate, "readFile: path must be a string");
    }
    if (!args[1]->IsNumber() || !(args[1].As<Number>()->Value() >= 0)) {
        return throwTypeError(isolate, "readFile: maxSize must be a number, 0 or more");
    }
    if (!args[2]->IsFunction()) {
        return throwTypeError(isolate, "readFile: callback must be a function");
    }
    String::Utf8Value path(isolate, args[0]);
    if (strlen(*path) != (size_t) path.length()) {
        return throwTypeError(isolate, "readFile: path must not contain null bytes");
    }
    State *state = threadState;
    double maxSize = args[1].As<Number>()->Value();
    Job *job = new Job;
    job->work.data = job;
    job->loop = state->loop;
    job->path.assign(*path, (size_t) path.length());
    job->maxSize = maxSize < 9007199254740992.0 ? (uint64_t) maxSize : UINT64_MAX;
    job->async = new node::AsyncResource(isolate, args[2].As<Object>(), "uWS.readFile");
#if NODE_MAJOR_VERSION < 26
    job->frame.Reset(isolate, isolate->GetContinuationPreservedEmbedderData());
#endif
    uv_queue_work(state->loop, &job->work, work, after);
    state->running++;
}

static Local<Function> init(Isolate *isolate) {
    if (!threadState) {
        State *state = threadState = new State();
        state->isolate = isolate;
        state->loop = node::GetCurrentEventLoop(isolate);
        state->context.Reset(isolate, isolate->GetCurrentContext());
        state->cleanupHook = node::AddEnvironmentCleanupHook(isolate, cleanup, state);
    }
    Local<Context> context = isolate->GetCurrentContext();
    Local<Function> function = Function::New(context, readFile, Local<Value>(), 3, ConstructorBehavior::kThrow).ToLocalChecked();
    function->SetName(String::NewFromUtf8(isolate, "readFile").ToLocalChecked());
    return function;
}

}

#endif
