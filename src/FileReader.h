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

/* uWS.readFile(path, maxSize, callback, missing): the stat of a file and, when it is a regular file of at most maxSize
 * bytes, its bytes, from one job on libuv's thread pool (stat, open, fstat, read, close) and one callback, in the async
 * context of the call. fs.stat() and a read stream take a trip to the pool for each step. missing, if there is one, is
 * called instead when there is nothing at the path: the error takes longer to make than to find that out. src/bun.js has
 * the same function on the fs of Bun. On Linux, what the kernel has in memory is answered on the event loop (fromMemory).
 *
 * What it never does: open what its stat does not say is a regular file (a FIFO would block the thread, a device may
 * act on being opened), wait in open() for what was put at the path after the stat, read what is not a regular
 * file or more than maxSize bytes, let the event loop wait for a disk, keep a descriptor past the job, or call into
 * JavaScript once the environment is torn down: the jobs still running then are waited for and dropped. */

#include <algorithm>
#include <climits>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>
#include <string_view>
#include <sys/stat.h>
#include <vector>

#ifdef __linux__
#include <cerrno>
#include <fcntl.h>
#include <mntent.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <sys/uio.h>
#include <sys/vfs.h>
#include <unistd.h>
#endif

#include <node.h>
#include <uv.h>
#include <v8.h>

#include "AsyncCallback.h"

namespace FileReader {

using namespace v8;

/* The numbers of a stat as the callback gets them: those of fs.Stats, in the order of Node, then the nanoseconds of
 * each time within its second (Node 26 keeps those beside the milliseconds) */
enum {
    DEV, MODE, NLINK, UID, GID, RDEV, BLKSIZE, INO, SIZE, BLOCKS, ATIME_MS, MTIME_MS, CTIME_MS, BIRTHTIME_MS,
    ATIME_NS, MTIME_NS, CTIME_NS, BIRTHTIME_NS, STAT_LENGTH
};

struct Job;

/* One per environment (the main thread, a worker) */
struct State {
    Isolate *isolate;
    uv_loop_t *loop;
    Global<Context> context;
    node::AsyncCleanupHookHandle cleanupHook;
    /* The calls of this turn of the event loop, for begin() in the next */
    std::vector<Job *> asked;
    uv_idle_t idle;
    /* For fromMemory(): whether the kernel looks up a path without waiting, and the devices it does not read so */
    bool cachedLookup = true;
    std::vector<uint64_t> refusing;
    /* For isMissing(): the folders where a tmpfs is mounted, with a slash at the end, once that was asked, and the one of
     * them that is open during begin(), if it still is a tmpfs */
    std::vector<std::string> mounts;
    bool mountsRead = false;
    const std::string *openMount = nullptr;
    int openMountFd = -1;
    bool isTmpfs = false;
    /* The job whose bytes its callback, which is running, has not taken, see lends */
    Job *lending = nullptr;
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
    uv_loop_t *loop;
    AsyncCallback *callback;
    Global<Function> missing;
    std::string path;
    uint64_t maxSize;
    /* written by fromMemory(), then on the thread pool */
    uv_file fd = -1;
    int error = 0;
    const char *syscall = nullptr;
    bool stated = false;
    uv_stat_t stat;
    char *data = nullptr;
    size_t length = 0;
    bool read = false;
    /* forms: the suffixes of files that may take the place of a regular file at the path, best first (uWS.readFile's
     * fifth argument). The first one that is a regular file does: its stat and bytes are told, the one of the path in
     * pathStat, and form is its index. formsTried once that was looked at */
    std::vector<std::string> forms;
    bool formsTried = false;
    int form = -1;
    uv_stat_t pathStat;
    /* The callback gets the number of the bytes in their place (uWS.readFile's sixth argument), which then never are the
     * garbage collector's: until it returns respondWithLent() of a response sends them, and readFile.takeLent() makes the
     * ArrayBuffer of them after all */
    bool lends = false;
};

static bool isReadable(const uv_stat_t &stat, uint64_t maxSize) {
    return (stat.st_mode & S_IFMT) == S_IFREG && stat.st_size <= maxSize;
}

static bool isRegular(const uv_stat_t &stat) {
    return (stat.st_mode & S_IFMT) == S_IFREG;
}

/* The form i, a regular file of this stat, takes the place of the one at the path */
static void takeForm(Job *job, size_t i, const uv_stat_t &stat) {
    job->pathStat = job->stat;
    job->stat = stat;
    job->path += job->forms[i];
    job->form = (int) i;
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

/* On the thread pool: libuv's file functions without a callback run where they are called. What fromMemory() got to is
 * not done again */
static void work(uv_work_t *work) {
    Job *job = (Job *) work->data;
    uv_fs_t req;
    if (!job->stated) {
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
    }
    if (!job->formsTried) {
        job->formsTried = true;
        for (size_t i = 0; isRegular(job->stat) && i < job->forms.size(); i++) {
            int result = uv_fs_stat(job->loop, &req, (job->path + job->forms[i]).c_str(), nullptr);
            uv_stat_t stat = req.statbuf;
            uv_fs_req_cleanup(&req);
            if (result == 0 && isRegular(stat)) {
                takeForm(job, i, stat);
                break;
            }
        }
    }
    if (job->fd < 0) {
        if (!isReadable(job->stat, job->maxSize)) {
            return;
        }
        /* Not blocking: a FIFO put at the path since the stat would hold the thread in open() until a writer comes.
         * The flag does not apply to the reads of a regular file (it is 0 on Windows) */
        job->fd = uv_fs_open(job->loop, &req, job->path.c_str(), UV_FS_O_RDONLY | UV_FS_O_NONBLOCK | UV_FS_O_NOCTTY, 0, nullptr);
        uv_fs_req_cleanup(&req);
        if (job->fd < 0) {
            job->error = job->fd;
            job->syscall = "open";
            return;
        }
    }
    /* The file opened may have replaced the one stated: what is read is told with its own stat */
    int result = uv_fs_fstat(job->loop, &req, job->fd, nullptr);
    if (result == 0) {
        job->stat = req.statbuf;
    }
    uv_fs_req_cleanup(&req);
    if (result == 0 && isReadable(job->stat, job->maxSize)) {
        readAll(job, job->fd);
    }
    uv_fs_close(job->loop, &req, job->fd, nullptr);
    uv_fs_req_cleanup(&req);
}

#ifdef __linux__
/* The numbers of SYS_openat2, RESOLVE_CACHED, RESOLVE_NO_XDEV | RESOLVE_BENEATH, RWF_NOWAIT, STATX_ATTR_IMMUTABLE and
 * TMPFS_MAGIC, which the headers of an older kernel or another C library do not have */
constexpr long OPENAT2 = 437;
constexpr uint64_t CACHED_LOOKUP = 0x20;
constexpr uint64_t LOOKUP_WITHIN = 0x01 | 0x08;
constexpr int NO_WAIT = 0x8;
constexpr uint64_t IMMUTABLE = 0x10;
constexpr uint64_t TMPFS = 0x01021994;

/* A larger file is read on the thread pool also when it is in memory: the copy holds the event loop */
constexpr uint64_t IN_MEMORY_MAX = 64 * 1024;

static int openIn(int folder, const char *path, int flags, uint64_t resolve) {
    struct { uint64_t flags, mode, resolve; } how = {(uint64_t) (flags | O_CLOEXEC), 0, resolve};
    return (int) syscall(OPENAT2, folder, path, &how, sizeof(how));
}

/* open() of what the kernel finds without waiting for a disk (Linux 5.12) */
static int openCached(const std::string &path, int flags) {
    return openIn(AT_FDCWD, path.c_str(), flags, CACHED_LOOKUP);
}

static void closeMount(State *state) {
    if (state->openMountFd >= 0) {
        close(state->openMountFd);
    }
    state->openMountFd = -1;
    state->openMount = nullptr;
}

/* Whether there is nothing at a path on a tmpfs, of which openCached() does not tell: a tmpfs has all its names in
 * memory, but does not note which ones it was asked for in vain. So a lookup that does not leave it does not wait
 * either. False when that is not known, as for a tmpfs that was mounted since the first call */
static bool isMissing(State *state, const std::string &path) {
    if (!state->mountsRead) {
        state->mountsRead = true;
        if (FILE *file = setmntent("/proc/self/mounts", "re")) {
            struct mntent mount;
            char line[2 * PATH_MAX];
            while (getmntent_r(file, &mount, line, sizeof(line))) {
                std::string folder = mount.mnt_dir;
                if (folder != "/") {
                    folder += '/';
                }
                if (!strcmp(mount.mnt_type, "tmpfs")) {
                    state->mounts.push_back(folder);
                } else if (!strcmp(mount.mnt_type, "autofs")) {
                    /* None with this in it: a lookup may have the automounter mount there, and wait for that */
                    std::erase_if(state->mounts, [&folder](const std::string &tmpfs) {
                        return folder.starts_with(tmpfs);
                    });
                }
            }
            endmntent(file);
        }
    }
    /* From the last one on, which may be mounted in another */
    auto mount = std::find_if(state->mounts.rbegin(), state->mounts.rend(), [&path](const std::string &mount) {
        return path.size() > mount.size() && !path.compare(0, mount.size(), mount);
    });
    if (mount == state->mounts.rend()) {
        return false;
    }
    if (state->openMount != &*mount) {
        closeMount(state);
        state->openMount = &*mount;
        state->openMountFd = openCached(*mount, O_PATH);
        struct statfs s;
        state->isTmpfs = state->openMountFd >= 0 && fstatfs(state->openMountFd, &s) == 0 && (uint64_t) s.f_type == TMPFS;
    }
    if (!state->isTmpfs) {
        return false;
    }
    int fd = openIn(state->openMountFd, path.c_str() + mount->size(), O_PATH, LOOKUP_WITHIN);
    if (fd >= 0) {
        close(fd);
        return false;
    }
    return errno == ENOENT;
}

/* The stat of an open file as uv_fs_fstat() gives it, or false where that, or opening the file, may wait for another
 * machine or process: on NFS, SMB and FUSE, which do not tell whether a file is immutable. Local file systems do (ext4,
 * XFS, Btrfs, F2FS, overlayfs, tmpfs, ZFS) */
static bool statCached(int fd, uv_stat_t &stat) {
    struct statx s;
    if (statx(fd, "", AT_EMPTY_PATH | AT_STATX_DONT_SYNC, STATX_BASIC_STATS | STATX_BTIME, &s) != 0 || !(s.stx_attributes_mask & IMMUTABLE)) {
        return false;
    }
    stat.st_dev = makedev(s.stx_dev_major, s.stx_dev_minor);
    stat.st_mode = s.stx_mode;
    stat.st_nlink = s.stx_nlink;
    stat.st_uid = s.stx_uid;
    stat.st_gid = s.stx_gid;
    stat.st_rdev = makedev(s.stx_rdev_major, s.stx_rdev_minor);
    stat.st_ino = s.stx_ino;
    stat.st_size = s.stx_size;
    stat.st_blksize = s.stx_blksize;
    stat.st_blocks = s.stx_blocks;
    stat.st_atim = {(long) s.stx_atime.tv_sec, (long) s.stx_atime.tv_nsec};
    stat.st_mtim = {(long) s.stx_mtime.tv_sec, (long) s.stx_mtime.tv_nsec};
    stat.st_ctim = {(long) s.stx_ctime.tv_sec, (long) s.stx_ctime.tv_nsec};
    stat.st_birthtim = {(long) s.stx_btime.tv_sec, (long) s.stx_btime.tv_nsec};
    return true;
}

/* The bytes of the open file when all of them are in the page cache (Linux 4.14). Where the file system does not read
 * without waiting (overlayfs, tmpfs, ZFS) it is not asked to again */
static bool readCached(State *state, Job *job) {
    size_t size = (size_t) job->stat.st_size;
    if (size != 0) {
        struct iovec buffer = {malloc(size), size};
        long length = buffer.iov_base ? syscall(SYS_preadv2, job->fd, &buffer, 1, 0L, 0L, NO_WAIT) : 0;
        if (length != (long) size) {
            if (length < 0 && errno != EAGAIN) {
                state->refusing.push_back(job->stat.st_dev);
            }
            free(buffer.iov_base);
            return false;
        }
        job->data = (char *) buffer.iov_base;
        job->length = size;
    }
    job->read = true;
    return true;
}

/* On the event loop: the form that takes the place of the regular file stated, if one does. False when that is not
 * known without waiting */
static bool pickForm(State *state, Job *job) {
    /* formsTried only once all were looked at: the thread pool looks again at those this could not */
    for (size_t i = 0; isRegular(job->stat) && i < job->forms.size(); i++) {
        std::string path = job->path + job->forms[i];
        int fd = openCached(path, O_PATH);
        if (fd < 0) {
            if (errno == ENOENT || (errno == EAGAIN && isMissing(state, path))) {
                continue;
            }
            return false;
        }
        uv_stat_t stat;
        bool stated = statCached(fd, stat);
        close(fd);
        if (!stated) {
            return false;
        }
        if (isRegular(stat)) {
            takeForm(job, i, stat);
            break;
        }
    }
    job->formsTried = true;
    return true;
}

/* On the event loop: does the job when the kernel has in memory all that it takes. False when the thread pool has to go
 * on with it, because something is not, or is refused or unexpected */
static bool fromMemory(State *state, Job *job) {
    if (!state->cachedLookup) {
        return false;
    }
    /* Stated without opening it: O_PATH */
    int fd = openCached(job->path, O_PATH);
    if (fd < 0) {
        int error = errno;
        if (error == ENOENT || (error == EAGAIN && isMissing(state, job->path))) {
            job->error = UV_ENOENT;
            job->syscall = "stat";
            return true;
        }
        /* An older kernel, or a container that does not allow the call */
        if (error == ENOSYS || error == EINVAL || error == EPERM) {
            state->cachedLookup = false;
        }
        return false;
    }
    job->stated = statCached(fd, job->stat);
    close(fd);
    if (job->stated && !pickForm(state, job)) {
        /* the thread pool does it all again */
        job->stated = false;
        return false;
    }
    if (!job->stated || !isReadable(job->stat, job->maxSize)) {
        return job->stated;
    }
    uint64_t maxSize = std::min(job->maxSize, IN_MEMORY_MAX);
    if (job->stat.st_size > maxSize || std::count(state->refusing.begin(), state->refusing.end(), job->stat.st_dev) != 0) {
        return false;
    }
    job->fd = openCached(job->path, O_RDONLY | O_NONBLOCK | O_NOCTTY);
    if (job->fd < 0 || !statCached(job->fd, job->stat) || !isReadable(job->stat, maxSize) || !readCached(state, job)) {
        return false;
    }
    close(job->fd);
    return true;
}
#else
static void closeMount(State *) {
}

static bool fromMemory(State *, Job *) {
    return false;
}
#endif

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

/* The bytes of the job, which are the ArrayBuffer's from then on */
static Local<ArrayBuffer> takeBytes(Isolate *isolate, Job *job) {
    if (job->length == 0) {
        return ArrayBuffer::New(isolate, 0);
    }
    std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(job->data, job->length, [](void *data, size_t, void *) {
        free(data);
    }, nullptr);
    job->data = nullptr;
    return ArrayBuffer::New(isolate, std::move(store));
}

static void takeLent(const FunctionCallbackInfo<Value> &args) {
    State *state = threadState;
    if (state->lending) {
        args.GetReturnValue().Set(takeBytes(state->isolate, state->lending));
        state->lending = nullptr;
    }
}

/* Of the bytes that are lent now, if any */
static std::string_view getLent(double offset, double length) {
    Job *job = threadState ? threadState->lending : nullptr;
    if (!job || !(offset >= 0 && offset <= (double) job->length && length >= 0)) {
        return {};
    }
    return std::string_view(job->data, job->length).substr((size_t) offset, (size_t) std::min(length, (double) job->length));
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
        Local<Function> instead;
        Local<Value> argv[5] = {Null(isolate), Undefined(isolate), Undefined(isolate), Integer::New(isolate, job->form), Undefined(isolate)};
        if (job->error == UV_ENOENT && !job->stated && !job->missing.IsEmpty()) {
            instead = job->missing.Get(isolate);
        } else if (job->error) {
            argv[0] = node::UVException(isolate, job->error, job->syscall, nullptr, job->path.c_str(), nullptr);
        }
        if (job->read) {
            if (job->lends) {
                argv[1] = Number::New(isolate, (double) job->length);
                state->lending = job;
            } else {
                argv[1] = takeBytes(isolate, job);
            }
        }
        if (job->stated) {
            argv[2] = statOf(isolate, job->stat);
            if (job->form >= 0) {
                argv[4] = statOf(isolate, job->pathStat);
            }
        }
        job->callback->call(instead.IsEmpty() ? (job->forms.empty() ? 3 : 5) : 0, argv, instead);
        state->lending = nullptr;
    }
    free(job->data);
    delete job->callback;
    delete job;
    release(state);
}

/* On the event loop, in the turn after the calls, as the callers go on with what they do and count on being called back
 * later. All calls of a turn together: the thread pool gets its jobs at once, where one after the other wakes a thread
 * for each */
static void begin(uv_idle_t *idle) {
    State *state = (State *) idle->data;
    uv_idle_stop(idle);
    std::vector<Job *> jobs;
    jobs.swap(state->asked);
    auto rest = std::stable_partition(jobs.begin(), jobs.end(), [state](Job *job) {
        return fromMemory(state, job);
    });
    closeMount(state);
    for (auto job = rest; job != jobs.end(); ++job) {
        uv_queue_work(state->loop, &(*job)->work, work, after);
    }
    for (auto job = jobs.begin(); job != rest; ++job) {
        after(&(*job)->work, 0);
    }
}

static void cleanup(void *arg, void (*done)(void *), void *doneArg) {
    State *state = (State *) arg;
    state->closing = true;
    state->context.Reset();
    state->done = done;
    state->doneArg = doneArg;
    for (Job *job : state->asked) {
        after(&job->work, 0);
    }
    uv_close((uv_handle_t *) &state->idle, [](uv_handle_t *idle) {
        release((State *) idle->data);
    });
}

static void throwTypeError(Isolate *isolate, const char *message) {
    isolate->ThrowException(Exception::TypeError(String::NewFromUtf8(isolate, message).ToLocalChecked()));
}

/* readFile(path: string, maxSize: number, callback, missing?, forms?: string[], lends?: boolean): with forms the callback
 * gets two more arguments, the index of the form told (-1 for none) and the stat of the path when it is one */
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
    if (!args[3]->IsUndefined() && !args[3]->IsFunction()) {
        return throwTypeError(isolate, "readFile: missing must be a function");
    }
    if (!args[4]->IsUndefined() && !args[4]->IsArray()) {
        return throwTypeError(isolate, "readFile: forms must be an array of strings");
    }
    String::Utf8Value path(isolate, args[0]);
    if (strlen(*path) != (size_t) path.length()) {
        return throwTypeError(isolate, "readFile: path must not contain null bytes");
    }
    std::vector<std::string> forms;
    if (args[4]->IsArray()) {
        Local<Array> array = args[4].As<Array>();
        Local<Context> context = isolate->GetCurrentContext();
        for (uint32_t i = 0; i < array->Length(); i++) {
            Local<Value> element;
            if (!array->Get(context, i).ToLocal(&element) || !element->IsString()) {
                return throwTypeError(isolate, "readFile: forms must be an array of strings");
            }
            String::Utf8Value form(isolate, element);
            if (form.length() == 0 || strlen(*form) != (size_t) form.length() || strchr(*form, '/')) {
                return throwTypeError(isolate, "readFile: a form must be a suffix without null bytes or slashes");
            }
            forms.emplace_back(*form, (size_t) form.length());
        }
    }
    State *state = threadState;
    double maxSize = args[1].As<Number>()->Value();
    Job *job = new Job;
    job->work.data = job;
    job->loop = state->loop;
    job->path.assign(*path, (size_t) path.length());
    job->maxSize = maxSize < 9007199254740992.0 ? (uint64_t) maxSize : UINT64_MAX;
    job->forms = std::move(forms);
    job->lends = args[5]->IsTrue();
    job->callback = new AsyncCallback(isolate, args[2].As<Function>(), "uWS.readFile");
    if (args[3]->IsFunction()) {
        job->missing.Reset(isolate, args[3].As<Function>());
    }
    state->running++;
    state->asked.push_back(job);
    uv_idle_start(&state->idle, begin);
}

static Local<Function> init(Isolate *isolate) {
    if (!threadState) {
        State *state = threadState = new State();
        state->isolate = isolate;
        state->loop = node::GetCurrentEventLoop(isolate);
        state->context.Reset(isolate, isolate->GetCurrentContext());
        uv_idle_init(state->loop, &state->idle);
        state->idle.data = state;
        state->cleanupHook = node::AddEnvironmentCleanupHook(isolate, cleanup, state);
    }
    Local<Context> context = isolate->GetCurrentContext();
    Local<Function> function = Function::New(context, readFile, Local<Value>(), 3, ConstructorBehavior::kThrow).ToLocalChecked();
    function->SetName(String::NewFromUtf8(isolate, "readFile").ToLocalChecked());
    function->Set(context, String::NewFromUtf8Literal(isolate, "takeLent"), Function::New(context, takeLent, Local<Value>(), 0, ConstructorBehavior::kThrow).ToLocalChecked()).Check();
    return function;
}

}

#endif
