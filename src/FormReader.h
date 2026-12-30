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

#ifndef ADDON_FORM_READER_H
#define ADDON_FORM_READER_H

/* What the addon does for forms (multipart/form-data), used by src/express/lib/multipart-native.js alone, which has the
 * same with the parser in JavaScript where there is no addon:
 *
 *   parse(body, boundary, limits)      the events of a body that came whole, in one call
 *   body._parseForm(boundary, limits)  the same of one that uWS collected, where it lies: a file is a Buffer of its own, small
 *                                      ones are pieces of one Buffer, which comes before the events
 *   new Parser(boundary, limits)       a body in pieces: write(piece) and end() return the events, if any
 *   res._readForm(parser, callback)    ... from the socket: callback(events, isLast) is called when there are events, and
 *                                      with the last piece; callback(null) when the connection closed before that.
 *                                      pause(isPaused) holds the socket back
 *   new Sink(path, flush, callback)    takes a file: from JavaScript with write(piece), or from the parser, from direct(sink)
 *                                      on, without a call into JavaScript per piece
 *
 * The events of one piece are one flat Array, each a number (Event) and what belongs to it. One call into JavaScript
 * with one Array costs a fraction of a call for each part, and making objects is cheaper there.
 *
 * A Sink with a path writes on libuv's thread pool, one job at a time, while the next bytes come into a second buffer:
 * a file that came whole takes a single job, for open, write and close. When more waits than MAX_QUEUED, the parser's
 * socket is paused, and memory stays flat. A file that fails, or is abandoned, is closed and removed before anyone hears
 * of it. Without a path a Sink keeps the bytes, and end() returns them. */

#include <algorithm>
#include <bit>
#include <climits>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>
#include <unordered_set>
#include <utility>
#include <vector>

#include <node.h>
#include <node_buffer.h>
#include <uv.h>
#include <v8.h>

#include "App.h"
#include "AsyncCallback.h"
#include "MultipartParser.h"
#include "Utilities.h"

/* Of HttpResponseWrapper.h: how many calls into JavaScript run in which a response is corked */
extern thread_local int insideCorkCallback;

namespace FormReader {

using namespace v8;

/* How much may wait for the disk */
constexpr size_t MAX_QUEUED = 512 * 1024;

/* A file from this size on is worth memory of its own. (Half the pool that Buffer had before Node 24) */
constexpr size_t MIN_OWN_BUFFER = 4 * 1024;

/* What the parser tells, as in multipart-native.js. (FILE_BEGIN and FILE_END are macros of Windows) */
enum Event {
    FIELD,          /* name, value */
    CUT_FIELD,      /* name, value: which is too long */
    FILE_STARTS,    /* name, filename, encoding, type */
    PIECE,          /* from, to: bytes of the file, in the piece given to write() */
    LAST_PIECE,     /* from, to: there are more, which are left out */
    BYTES,          /* a Buffer: bytes of the file that are not in the piece */
    LAST_BYTES,
    FILE_LIMIT,
    FILE_ENDS,
    FILE_FAILED,
    FORM_LIMIT,     /* Multipart::Limit */
    MALFORMED,
    FULL,           /* the Sink of the file has more than it can take: it calls back when that is over */
    END             /* of parse(): what follows is for the end of the body, and then a Multipart::EndError */
};

struct Form;
struct Sink;

/* One per environment (the main thread, a worker) */
struct State {
    Isolate *isolate;
    uv_loop_t *loop;
    Global<Context> context;
    Global<FunctionTemplate> form;
    Global<FunctionTemplate> sink;
    node::AsyncCleanupHookHandle cleanupHook;
    std::unordered_set<Form *> forms;
    std::unordered_set<Sink *> sinks;
    /* The jobs, and the environment itself */
    unsigned int running = 1;
    /* The environment is being torn down: done(doneArg) after the last job */
    bool closing = false;
    void (*done)(void *) = nullptr;
    void *doneArg = nullptr;
};

static thread_local State *threadState = nullptr;

/* A job less, or the environment: the state goes with the last of them */
static void release(State *state) {
    if (--state->running == 0) {
        void (*done)(void *) = state->done;
        void *doneArg = state->doneArg;
        delete state;
        threadState = nullptr;
        done(doneArg);
    }
}

static void throwTypeError(Isolate *isolate, const char *message) {
    isolate->ThrowException(Exception::TypeError(String::NewFromUtf8(isolate, message).ToLocalChecked()));
}

/* Bytes that grow, and keep their memory when they are emptied */
struct Bytes {
    char *data = nullptr;
    size_t length = 0;
    size_t capacity = 0;

    ~Bytes() {
        free(data);
    }

    bool append(const char *more, size_t count) {
        if (count == 0) {
            return true;
        }
        if (count > capacity - length) {
            /* The first socket piece is short by the multipart headers. Doubling
             * that size repeatedly would reallocate just before a power-of-two
             * file ends. Round on the first growth, never from a declared size. */
            const size_t needed = length + count;
            size_t wanted = std::max(needed, capacity * 2);
            if (capacity && needed <= 16 * 1024 * 1024) wanted = std::bit_ceil(needed);
            char *grown = (char *) realloc(data, wanted);
            if (!grown) {
                return false;
            }
            data = grown;
            capacity = wanted;
        }
        memcpy(data + length, more, count);
        length += count;
        return true;
    }

    void swap(Bytes &other) {
        std::swap(data, other.data);
        std::swap(length, other.length);
        std::swap(capacity, other.capacity);
    }
};

/* Where a file goes. Lives until its callback was called, one without a path as long as its object */
struct Sink {
    /* What a job does after writing */
    enum Finish { CONTINUE, CLOSE, REMOVE };

    State *state;
    Global<Object> object;
    AsyncCallback *callback = nullptr;
    bool inMemory = true;
    std::string path;
    bool flush = false;
    /* The parser that gives it the file, if any, and whether that one waits for it */
    Form *form = nullptr;
    /* What has come since the job began */
    Bytes filling;
    bool ended = false;
    bool abandoned = false;
    bool outOfMemory = false;
    /* Of who writes from JavaScript: callback(false) when there is room again */
    bool tellsRoom = false;
    bool busy = false;

    /* Of the job while it runs */
    uv_work_t work;
    Bytes writing;
    Finish finish = CONTINUE;
    uv_file fd = -1;
    bool created = false;
    uint64_t written = 0;
    int error = 0;
    const char *syscall = nullptr;
    int removeError = 0;

    explicit Sink(State *state) : state(state) {
        state->sinks.insert(this);
        work.data = this;
    }

    ~Sink();

    bool isFull() const {
        return !inMemory && filling.length >= MAX_QUEUED;
    }

    void write(const char *data, size_t length) {
        if (abandoned || ended || outOfMemory) {
            return;
        }
        keep(data, length);
        if (!inMemory && !busy) {
            start();
        }
    }

    void keep(const char *data, size_t length) {
        outOfMemory = outOfMemory || !filling.append(data, length);
    }

    void start() {
        busy = true;
        filling.swap(writing);
        finish = abandoned || outOfMemory ? REMOVE : ended ? CLOSE : CONTINUE;
        state->running++;
        uv_queue_work(state->loop, &work, [](uv_work_t *work) {
            ((Sink *) work->data)->run();
        }, [](uv_work_t *work, int) {
            Sink *sink = (Sink *) work->data;
            State *state = sink->state;
            sink->after();
            release(state);
        });
    }

    /* Notes the first error */
    void note(int result, const char *of) {
        if (result < 0 && !error) {
            error = result;
            syscall = of;
        }
    }

    /* On the thread pool: libuv's file functions without a callback run where they are called */
    void run() {
        uv_fs_t req;
        if (finish != REMOVE && !error) {
            if (fd < 0) {
                fd = uv_fs_open(state->loop, &req, path.c_str(), UV_FS_O_WRONLY | UV_FS_O_CREAT | UV_FS_O_TRUNC, 0666, nullptr);
                uv_fs_req_cleanup(&req);
                note(fd, "open");
                created = fd >= 0;
            }
            for (size_t at = 0; !error && at < writing.length; ) {
                uv_buf_t buf = uv_buf_init(writing.data + at, (unsigned int) std::min<size_t>(writing.length - at, INT_MAX));
                int count = uv_fs_write(state->loop, &req, fd, &buf, 1, -1, nullptr);
                uv_fs_req_cleanup(&req);
                note(count, "write");
                at += count > 0 ? (size_t) count : 0;
                written += count > 0 ? (uint64_t) count : 0;
            }
            if (!error && finish == CLOSE && flush) {
                note(uv_fs_fsync(state->loop, &req, fd, nullptr), "fsync");
                uv_fs_req_cleanup(&req);
            }
        }
        if (finish != CONTINUE || error) {
            close();
        }
    }

    /* Also removes the file, unless it is whole */
    void close() {
        uv_fs_t req;
        if (fd >= 0) {
            note(uv_fs_close(state->loop, &req, fd, nullptr), "close");
            uv_fs_req_cleanup(&req);
            fd = -1;
        }
        if (created && (finish != CLOSE || error)) {
            removeError = uv_fs_unlink(state->loop, &req, path.c_str(), nullptr);
            uv_fs_req_cleanup(&req);
            created = false;
        }
    }

    /* On the event loop, when the job is done */
    void after();

    /* callback(true, the error or null, the size, the error of the removal or null) */
    void done() {
        Isolate *isolate = state->isolate;
        HandleScope handleScope(isolate);
        Local<Context> context = state->context.Get(isolate);
        Context::Scope contextScope(context);
        Local<Value> argv[4] = {True(isolate), Null(isolate), Number::New(isolate, (double) written), Null(isolate)};
        if (error) {
            argv[1] = node::UVException(isolate, error, syscall, nullptr, strcmp(syscall, "open") ? nullptr : path.c_str(), nullptr);
        }
        if (removeError) {
            argv[3] = node::UVException(isolate, removeError, "unlink", nullptr, path.c_str(), nullptr);
        }
        AsyncCallback *called = callback;
        callback = nullptr;
        delete this;
        called->call(4, argv);
        delete called;
    }
};

/* A form being parsed */
struct Form {
    State *state;
    Global<Object> object;
    /* What parse() and write() return, or _readForm() calls back with: only during a call */
    std::vector<Local<Value>> *events = nullptr;
    /* What JavaScript has the bytes of already */
    std::string_view piece;
    /* Of a body that JavaScript does not have: the small pieces of its files, put together */
    std::string *small = nullptr;
    /* Takes the file being read; or nobody wants it */
    Sink *sink = nullptr;
    bool isDropped = false;

    /* The response it is read from, while there is more to come */
    void *res = nullptr;
    void (*setPaused)(void *res, bool isPaused) = nullptr;
    AsyncCallback *callback = nullptr;
    Global<Function> function;
    bool isCalling = false;
    bool isOver = false;
    uint64_t received = 0;
    bool pausedByCaller = false;
    bool pausedBySink = false;
    bool isPaused = false;

    Multipart::Parser<Form> parser;

    Form(State *state, const Multipart::Options &options, std::string_view boundary) : state(state), parser(*this, options, boundary) {}

    ~Form() {
        direct(nullptr);
        delete callback;
        state->forms.erase(this);
    }

    Isolate *isolate() {
        return state->isolate;
    }

    /* ---- what the parser calls ---- */

    void push(Event event) {
        events->push_back(Integer::New(isolate(), event));
    }

    void push(const Multipart::Text &text, NewStringType type) {
        Isolate *isolate = state->isolate;
        std::string_view bytes = text.bytes;
        MaybeLocal<String> string;
        if (!text.isDefined) {
            events->push_back(Undefined(isolate));
            return;
        }
        switch (text.encoding) {
            case Multipart::UTF8:
                if (!isAscii(bytes)) {
                    string = String::NewFromUtf8(isolate, bytes.data(), NewStringType::kNormal, (int) std::min<size_t>(bytes.length(), INT_MAX));
                    break;
                }
                [[fallthrough]];
            case Multipart::LATIN1:
                string = String::NewFromOneByte(isolate, (const uint8_t *) bytes.data(), type, (int) std::min<size_t>(bytes.length(), INT_MAX));
                break;
            default: {
                /* (a copy, as the bytes are at any address) */
                std::vector<uint16_t> units(bytes.length() / 2 + 1);
                bytes.copy((char *) units.data(), bytes.length());
                string = String::NewFromTwoByte(isolate, units.data(), type, (int) std::min<size_t>(bytes.length() / 2, INT_MAX));
            }
        }
        /* (undefined when it is longer than a string can be) */
        Local<String> made;
        events->push_back(string.ToLocal(&made) ? made.As<Value>() : Undefined(isolate).As<Value>());
    }

    static bool isAscii(std::string_view bytes) {
        unsigned char bits = 0;
        for (char c : bytes) {
            bits |= (unsigned char) c;
        }
        return bits < 0x80;
    }

    void field(const Multipart::Text &name, const Multipart::Text &value, bool truncated) {
        push(truncated ? CUT_FIELD : FIELD);
        push(name, NewStringType::kInternalized);
        push(value, NewStringType::kNormal);
    }

    void fileBegin(const Multipart::Text &name, const Multipart::Text &filename, std::string_view encoding, std::string_view type) {
        push(FILE_STARTS);
        push(name, NewStringType::kInternalized);
        push(filename, NewStringType::kNormal);
        push({encoding, Multipart::LATIN1, true}, NewStringType::kInternalized);
        push({type, Multipart::LATIN1, true}, NewStringType::kInternalized);
    }

    void fileData(const char *data, size_t length, bool isCut) {
        if (sink) {
            sink->write(data, length);
            if (sink->isFull() && !isCut) {
                if (res) {
                    pausedBySink = true;
                    applyPause();
                } else if (!sink->tellsRoom) {
                    sink->tellsRoom = true;
                    push(FULL);
                }
            }
        } else if (isDropped) {
            return;
        } else if (data >= piece.data() && data < piece.data() + piece.length()) {
            push(isCut ? LAST_PIECE : PIECE);
            events->push_back(Number::New(isolate(), (double) (data - piece.data())));
            events->push_back(Number::New(isolate(), (double) (data - piece.data() + length)));
        } else if (small && length < MIN_OWN_BUFFER) {
            push(isCut ? LAST_PIECE : PIECE);
            events->push_back(Number::New(isolate(), (double) small->length()));
            small->append(data, length);
            events->push_back(Number::New(isolate(), (double) small->length()));
        } else {
            push(isCut ? LAST_BYTES : BYTES);
            Local<Object> buffer;
            events->push_back(node::Buffer::Copy(isolate(), data, length).ToLocal(&buffer) ? buffer.As<Value>() : Undefined(isolate()).As<Value>());
        }
    }

    void fileLimit() {
        push(FILE_LIMIT);
    }

    void fileEnd() {
        direct(nullptr);
        push(FILE_ENDS);
    }

    void fileFail() {
        direct(nullptr);
        push(FILE_FAILED);
    }

    void limit(Multipart::Limit limit) {
        push(FORM_LIMIT);
        events->push_back(Integer::New(isolate(), limit));
    }

    void malformedHeader() {
        push(MALFORMED);
    }

    /* ---- the file being read, and the socket ---- */

    void direct(Sink *taker) {
        if (sink) {
            sink->form = nullptr;
            sinkHasRoom();
        }
        isDropped = false;
        sink = taker;
        if (sink) {
            sink->form = this;
        }
    }

    void sinkHasRoom() {
        if (pausedBySink) {
            pausedBySink = false;
            applyPause();
        }
    }

    void applyPause() {
        bool wanted = pausedByCaller || pausedBySink;
        if (res && wanted != isPaused) {
            isPaused = wanted;
            setPaused(res, wanted);
        }
    }

    /* A piece of the body from the socket. What is called may close that, and with it goes the Receiver, not this */
    void receive(std::string_view data, bool isLast) {
        Isolate *isolate = state->isolate;
        HandleScope handleScope(isolate);
        Local<Context> context = state->context.Get(isolate);
        Context::Scope contextScope(context);
        Local<Object> self = object.Get(isolate);
        std::vector<Local<Value>> list;
        received += data.length();
        if (isLast) {
            /* Read on, as nothing else would tell that the client has left */
            pausedByCaller = pausedBySink = false;
            applyPause();
            res = nullptr;
            isOver = true;
        }
        piece = {};
        events = &list;
        parser.write(data.data(), data.length());
        events = nullptr;
        if (isPaused) {
            /* (the end of the response resumed it) */
            setPaused(res, true);
        }
        if (!list.empty() || isLast) {
            Local<Value> argv[2] = {list.empty() ? Undefined(isolate).As<Value>() : Array::New(isolate, list.data(), list.size()).As<Value>(), Boolean::New(isolate, isLast)};
            /* As CallJS counts it: what is called in here may write to the response, which is corked */
            insideCorkCallback++;
            isCalling = true;
            callback->call(2, argv);
            isCalling = false;
            insideCorkCallback--;
        }
        forgetCallback();
    }

    /* After the last call, as the callback refers to the object of this: both would stay for ever */
    void forgetCallback() {
        if (isOver && !isCalling) {
            delete std::exchange(callback, nullptr);
            function.Reset();
        }
    }

    /* The last piece was taken, another handler has the body, or the connection is gone */
    void unread() {
        res = nullptr;
        if (!isOver) {
            /* (CallJS calls nothing any more when it is Node that ends, which closes the connections) */
            Isolate *isolate = state->isolate;
            HandleScope handleScope(isolate);
            Local<Value> argv[1] = {Null(isolate)};
            isOver = true;
            CallJS(isolate, function.Get(isolate), 1, argv);
        }
        forgetCallback();
        makeWeak();
    }

    void makeWeak() {
        object.SetWeak(this, [](const WeakCallbackInfo<Form> &info) {
            Form *form = info.GetParameter();
            form->object.Reset();
            delete form;
        }, WeakCallbackType::kParameter);
    }
};

inline Sink::~Sink() {
    if (form) {
        form->direct(nullptr);
    }
    if (!object.IsEmpty()) {
        Isolate *isolate = state->isolate;
        HandleScope handleScope(isolate);
        setInternalPointer(object.Get(isolate), nullptr);
    }
    delete callback;
    state->sinks.erase(this);
}

inline void Sink::after() {
    busy = false;
    writing.length = 0;
    if (state->closing) {
        finish = REMOVE;
        close();
        delete this;
        return;
    }
    if (!error && finish != REMOVE && (abandoned || outOfMemory)) {
        /* (also one that was whole) */
        start();
        return;
    }
    if (error || finish != CONTINUE) {
        note(outOfMemory ? UV_ENOMEM : 0, "write");
        done();
        return;
    }
    if (filling.length || ended) {
        start();
    }
    if (form) {
        form->sinkHasRoom();
    }
    if (tellsRoom && !isFull()) {
        tellsRoom = false;
        Isolate *isolate = state->isolate;
        HandleScope handleScope(isolate);
        Local<Context> context = state->context.Get(isolate);
        Context::Scope contextScope(context);
        Local<Value> argv[1] = {False(isolate)};
        callback->call(1, argv);
    }
}

/* ---- the functions for JavaScript ---- */

static std::string stringOf(Isolate *isolate, Local<Value> value) {
    String::Utf8Value text(isolate, value);
    return {*text, (size_t) text.length()};
}

/* A Float64Array of the limits, then the two charsets and preservePath */
static Multipart::Options optionsOf(Local<Float64Array> array) {
    double values[8] = {};
    array->CopyContents(values, sizeof(values));
    auto limit = [](double value) {
        return value < 9007199254740992.0 ? (int64_t) value : Multipart::Options::NO_LIMIT;
    };
    Multipart::Options options;
    options.fieldSize = limit(values[0]);
    options.fileSize = limit(values[1]);
    options.files = limit(values[2]);
    options.fields = limit(values[3]);
    options.parts = limit(values[4]);
    options.charset = (Multipart::Encoding) values[5];
    options.parameterEncoding = (Multipart::Encoding) values[6];
    options.preservePath = values[7] != 0;
    return options;
}

static Local<Value> arrayOf(Isolate *isolate, std::vector<Local<Value>> &events) {
    if (events.empty()) {
        return Undefined(isolate);
    }
    return Array::New(isolate, events.data(), events.size());
}

/* The events of a whole body, which JavaScript has or not */
static Local<Array> parseWhole(Isolate *isolate, std::string_view body, bool isKnown, Local<Value> boundary, Local<Value> limits) {
    Form form(threadState, optionsOf(limits.As<Float64Array>()), stringOf(isolate, boundary));
    std::vector<Local<Value>> events;
    events.reserve(64);
    form.events = &events;
    std::string small;
    if (isKnown) {
        form.piece = body;
    } else {
        form.small = &small;
        events.push_back(Undefined(isolate));
    }
    form.parser.write(body.data(), body.length());
    /* (what the end finds is told when the pieces are gone) */
    form.small = nullptr;
    form.push(END);
    Multipart::EndError error = form.parser.end();
    events.push_back(Integer::New(isolate, error));
    Local<Object> buffer;
    if (!small.empty() && node::Buffer::Copy(isolate, small.data(), small.length()).ToLocal(&buffer)) {
        events[0] = buffer;
    }
    return Array::New(isolate, events.data(), events.size());
}

/* parse(body: Buffer, boundary: string, limits: Float64Array) */
static void parse(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    if (!args[0]->IsUint8Array() || !args[1]->IsString() || !args[2]->IsFloat64Array()) {
        return throwTypeError(isolate, "parse: expects a Buffer, a string and a Float64Array");
    }
    std::string_view body = {node::Buffer::Data(args[0]), node::Buffer::Length(args[0])};
    args.GetReturnValue().Set(parseWhole(isolate, body, true, args[1], args[2]));
}

/* new Parser(boundary: string, limits: Float64Array) */
static void newForm(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    if (!args.IsConstructCall() || !args[0]->IsString() || !args[1]->IsFloat64Array()) {
        return throwTypeError(isolate, "new Parser: expects a string and a Float64Array");
    }
    Form *form = new Form(threadState, optionsOf(args[1].As<Float64Array>()), stringOf(isolate, args[0]));
    threadState->forms.insert(form);
    setInternalPointer(args.This(), form);
    form->object.Reset(isolate, args.This());
    form->makeWeak();
}

static Form *formOf(const FunctionCallbackInfo<Value> &args) {
    return (Form *) getInternalPointer(args.This());
}

/* write(piece: Buffer): the events, or undefined */
static void form_write(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    if (!args[0]->IsUint8Array()) {
        return throwTypeError(isolate, "write: expects a Buffer");
    }
    Form *form = formOf(args);
    std::vector<Local<Value>> events;
    form->events = &events;
    form->piece = {node::Buffer::Data(args[0]), node::Buffer::Length(args[0])};
    form->parser.write(form->piece.data(), form->piece.length());
    form->events = nullptr;
    form->piece = {};
    args.GetReturnValue().Set(arrayOf(isolate, events));
}

/* end(): the events, and a Multipart::EndError */
static void form_end(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Form *form = formOf(args);
    std::vector<Local<Value>> events;
    form->events = &events;
    Multipart::EndError error = form->parser.end();
    form->events = nullptr;
    events.push_back(Integer::New(isolate, error));
    args.GetReturnValue().Set(Array::New(isolate, events.data(), events.size()));
}

/* destroy(): what comes from now on is dropped */
static void form_destroy(const FunctionCallbackInfo<Value> &args) {
    Form *form = formOf(args);
    /* (may be called from an event of this form) */
    std::vector<Local<Value>> events;
    std::vector<Local<Value>> *outer = std::exchange(form->events, &events);
    form->parser.destroy();
    form->events = outer;
    form->pausedByCaller = false;
    form->applyPause();
}

static Sink *sinkOf(Isolate *isolate, Local<Value> value) {
    if (!value->IsObject() || !threadState->sink.Get(isolate)->HasInstance(value)) {
        return nullptr;
    }
    return (Sink *) getInternalPointer(value.As<Object>());
}

/* direct(sink): what takes the rest of the file being read; null: JavaScript, undefined: nobody */
static void form_direct(const FunctionCallbackInfo<Value> &args) {
    Form *form = formOf(args);
    form->direct(sinkOf(args.GetIsolate(), args[0]));
    form->isDropped = args[0]->IsUndefined();
}

static void form_pause(const FunctionCallbackInfo<Value> &args) {
    Form *form = formOf(args);
    form->pausedByCaller = args[0]->IsTrue();
    form->applyPause();
}

static void form_getReceived(const FunctionCallbackInfo<Value> &args) {
    args.GetReturnValue().Set((double) formOf(args)->received);
}

/* What uWS calls with the body, and drops with the last piece, or when the connection is gone */
struct Receiver {
    Form *form;

    explicit Receiver(Form *form) : form(form) {}
    Receiver(Receiver &&other) noexcept : form(std::exchange(other.form, nullptr)) {}
    ~Receiver() {
        if (form) {
            form->unread();
        }
    }

    void operator()(std::string_view data, uint64_t maxRemainingBodyLength) {
        form->receive(data, maxRemainingBodyLength == 0);
    }
};

/* _readForm(parser, callback) of the object of a response, or of what req.onData() returns: the parser takes the rest of
 * the body. False when the response is gone. callback tells when the client has left, so onAborted is no must */
template <int SSL>
static void readForm(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    auto *res = (uWS::HttpResponse<SSL> *) getInternalPointer(args.This());
    if (!args[0]->IsObject() || !threadState->form.Get(isolate)->HasInstance(args[0]) || !args[1]->IsFunction()) {
        return throwTypeError(isolate, "_readForm: expects a Parser and a function");
    }
    Form *form = (Form *) getInternalPointer(args[0].As<Object>());
    if (!res || form->callback || form->isOver) {
        args.GetReturnValue().Set(false);
        return;
    }
    form->callback = new AsyncCallback(isolate, args[1].As<Function>(), "uWS.readForm");
    form->function.Reset(isolate, args[1].As<Function>());
    form->object.ClearWeak();
    /* (field 1 of the object of a response is its onAborted callback. The layer of Express has one) */
    if (args.This()->InternalFieldCount() > 1 && !args.This()->GetInternalField(1).As<Value>()->IsFunction()) {
        NoexceptPersistent<Object> resObject(isolate, args.This());
        res->onAborted([resObject = std::move(resObject), isolate]() {
            HandleScope handleScope(isolate);
            Local<Object> object = Local<Object>::New(isolate, resObject.p);
            setInternalPointer(object, nullptr);
            object->SetInternalField(1, Null(isolate));
        });
    }
    form->setPaused = [](void *res, bool isPaused) {
        if (us_socket_is_closed(SSL, (us_socket_t *) res)) {
            return;
        }
        if (isPaused) {
            ((uWS::HttpResponse<SSL> *) res)->pause();
        } else {
            ((uWS::HttpResponse<SSL> *) res)->resume();
        }
    };
    res->onDataV2(Receiver(form));
    form->res = res;
    form->applyPause();
    args.GetReturnValue().Set(true);
}

/* new Sink(path: string, flush: boolean, callback, pieces: Buffer[], isAll: boolean): the path has no null bytes, pieces
 * are what came of the file so far, isAll says that there are no others. Or new Sink(), for one in memory */
static void newSink(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    if (!args.IsConstructCall() || !(args[0]->IsUndefined() || (args[0]->IsString() && args[2]->IsFunction() && args[3]->IsArray()))) {
        return throwTypeError(isolate, "new Sink: expects a path, a boolean, a function, an Array and a boolean, or nothing");
    }
    Sink *sink = new Sink(threadState);
    setInternalPointer(args.This(), sink);
    sink->object.Reset(isolate, args.This());
    if (args[0]->IsString()) {
        sink->inMemory = false;
        sink->path = stringOf(isolate, args[0]);
        sink->flush = args[1]->IsTrue();
        sink->callback = new AsyncCallback(isolate, args[2].As<Function>(), "uWS.writeFile");
        Local<Array> pieces = args[3].As<Array>();
        for (uint32_t i = 0; i < pieces->Length(); i++) {
            Local<Value> piece;
            if (pieces->Get(isolate->GetCurrentContext(), i).ToLocal(&piece) && piece->IsUint8Array()) {
                sink->keep(node::Buffer::Data(piece), node::Buffer::Length(piece));
            }
        }
        sink->ended = args[4]->IsTrue();
        /* (opened at once: an error of that is told while the body comes) */
        sink->start();
    } else {
        sink->object.SetWeak(sink, [](const WeakCallbackInfo<Sink> &info) {
            Sink *sink = info.GetParameter();
            sink->object.Reset();
            delete sink;
        }, WeakCallbackType::kParameter);
    }
}

static Sink *sinkOf(const FunctionCallbackInfo<Value> &args) {
    return (Sink *) getInternalPointer(args.This());
}

/* write(piece: Buffer): whether it has more now than it can take. callback(false) comes when that is over */
static void sink_write(const FunctionCallbackInfo<Value> &args) {
    Sink *sink = sinkOf(args);
    if (!args[0]->IsUint8Array()) {
        return throwTypeError(args.GetIsolate(), "write: expects a Buffer");
    }
    if (sink) {
        sink->write(node::Buffer::Data(args[0]), node::Buffer::Length(args[0]));
        sink->tellsRoom = sink->tellsRoom || sink->isFull();
        args.GetReturnValue().Set(sink->tellsRoom);
    }
}

/* end(): the number of bytes that wait for the disk, or without a path all bytes, as a Buffer */
static void sink_end(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Sink *sink = sinkOf(args);
    if (!sink || sink->ended) {
        return;
    }
    sink->ended = true;
    if (!sink->inMemory) {
        args.GetReturnValue().Set((double) (sink->filling.length + sink->writing.length));
        if (!sink->busy) {
            sink->start();
        }
        return;
    }
    Bytes bytes;
    bytes.swap(sink->filling);
    if (sink->outOfMemory) {
        isolate->ThrowException(node::UVException(isolate, UV_ENOMEM, "read"));
        return;
    }
    Local<Object> buffer;
    if (bytes.length == 0) {
        if (node::Buffer::New(isolate, (size_t) 0).ToLocal(&buffer)) {
            args.GetReturnValue().Set(buffer);
        }
        return;
    }
    if (bytes.capacity != bytes.length) {
        if (char *fitting = (char *) realloc(bytes.data, bytes.length)) bytes.data = fitting;
    }
    if (node::Buffer::New(isolate, bytes.data, bytes.length, [](char *data, void *) { free(data); }, nullptr).ToLocal(&buffer)) {
        args.GetReturnValue().Set(buffer);
    }
    bytes.data = nullptr;
}

/* abandon(): the bytes are not wanted. A file is closed and removed, and then the callback called. Not after that */
static void sink_abandon(const FunctionCallbackInfo<Value> &args) {
    Sink *sink = sinkOf(args);
    if (sink && !sink->abandoned) {
        sink->abandoned = true;
        Bytes().swap(sink->filling);
        if (!sink->inMemory && !sink->busy) {
            sink->start();
        }
    }
}

/* isAborted(res): whether the client has left, before an answer. The object of a response is not to be used after either;
 * field 1 of one whose client has left is null: its onAborted callback was there */
static void isAborted(const FunctionCallbackInfo<Value> &args) {
    Local<Object> res = args[0].As<Object>();
    args.GetReturnValue().Set(!getInternalPointer(res) && res->GetInternalField(1).As<Value>()->IsNull());
}

static void cleanup(void *arg, void (*done)(void *), void *doneArg) {
    State *state = (State *) arg;
    state->closing = true;
    state->done = done;
    state->doneArg = doneArg;
    /* Files that came in part are removed; a job that runs does that when it is done */
    for (Sink *sink : std::vector<Sink *>(state->sinks.begin(), state->sinks.end())) {
        if (!sink->busy) {
            sink->after();
        }
    }
    for (Form *form : std::vector<Form *>(state->forms.begin(), state->forms.end())) {
        /* (of one that reads from a socket, the Receiver goes with the app) */
        if (!form->res) {
            delete form;
        }
    }
    state->context.Reset();
    state->form.Reset();
    state->sink.Reset();
    release(state);
}

/* The export of the addon */
static Local<Object> init(Isolate *isolate) {
    Local<Context> context = isolate->GetCurrentContext();
    if (!threadState) {
        State *state = threadState = new State;
        state->isolate = isolate;
        state->loop = node::GetCurrentEventLoop(isolate);
        state->context.Reset(isolate, context);
        state->cleanupHook = node::AddEnvironmentCleanupHook(isolate, cleanup, state);
    }
    auto name = [&](const char *text) {
        return String::NewFromUtf8(isolate, text, NewStringType::kInternalized).ToLocalChecked();
    };
    auto classOf = [&](const char *text, FunctionCallback construct, std::initializer_list<std::pair<const char *, FunctionCallback>> methods) {
        Local<FunctionTemplate> made = FunctionTemplate::New(isolate, construct);
        made->SetClassName(name(text));
        made->InstanceTemplate()->SetInternalFieldCount(1);
        Local<Signature> signature = Signature::New(isolate, made);
        for (auto &[method, function] : methods) {
            made->PrototypeTemplate()->Set(name(method), FunctionTemplate::New(isolate, function, Local<Value>(), signature));
        }
        return made;
    };
    Local<FunctionTemplate> form = classOf("Parser", newForm, {{"write", form_write}, {"end", form_end}, {"destroy", form_destroy},
        {"direct", form_direct}, {"pause", form_pause}, {"getReceived", form_getReceived}});
    Local<FunctionTemplate> sink = classOf("Sink", newSink, {{"write", sink_write}, {"end", sink_end}, {"abandon", sink_abandon}});
    threadState->form.Reset(isolate, form);
    threadState->sink.Reset(isolate, sink);

    Local<Object> exports = Object::New(isolate);
    exports->Set(context, name("parse"), Function::New(context, parse, Local<Value>(), 3, ConstructorBehavior::kThrow).ToLocalChecked()).ToChecked();
    exports->Set(context, name("isAborted"), Function::New(context, isAborted, Local<Value>(), 1, ConstructorBehavior::kThrow).ToLocalChecked()).ToChecked();
    exports->Set(context, name("Parser"), form->GetFunction(context).ToLocalChecked()).ToChecked();
    exports->Set(context, name("Sink"), sink->GetFunction(context).ToLocalChecked()).ToChecked();
    return exports;
}

}

#endif
