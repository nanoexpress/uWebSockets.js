/*
 * Authored by Alex Hultman, 2018-2026.
 * Intellectual property of third-party.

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

#ifndef ADDON_RESPCONNECTION_H
#define ADDON_RESPCONNECTION_H

/* The native half of the Redis client, whose other half is src/redis.js: it has the bytes, that one the promises and
 * what becomes of them. Commands are written into one buffer, which flush() sends; replies are read here and handed over
 * one by one. Over TLS, which is that of Node.js, take() and read() stand in for the socket */

#include <charconv>
#include <cstdlib>
#include <memory>
#include <unordered_set>

#include "RawSocket.h"
#include "internal/internal.h"

#include "Resp.h"
#include "Utilities.h"

#include <v8.h>
using namespace v8;

/* Bytes that are added behind and taken in front */
struct ByteQueue {
    char *data = nullptr;
    size_t start = 0, end = 0, capacity = 0;

    ~ByteQueue() {
        free(data);
    }

    size_t length() {
        return end - start;
    }

    std::string_view view() {
        return {data + start, length()};
    }

    /* Where length more bytes can be written. What was is to be added to end */
    char *room(size_t length) {
        if (capacity - end < length) {
            if (start) {
                memmove(data, data + start, end - start);
                end -= start;
                start = 0;
            }
            /* (twice what there is, also after the bytes moved down, or every call may move them) */
            if (capacity < end * 2 + length) {
                capacity = std::max<size_t>(end * 2 + length, 128);
                data = (char *) realloc(data, capacity);
                if (!data) {
                    std::abort();
                }
            }
        }
        return data + end;
    }

    /* Room for this much in all, and no more: for what is known to come */
    void reserve(size_t total) {
        if (start + total > capacity) {
            if (char *more = (char *) realloc(data, start + total)) {
                data = more;
                capacity = start + total;
            }
        }
    }

    void add(std::string_view bytes) {
        memcpy(room(bytes.length()), bytes.data(), bytes.length());
        end += bytes.length();
    }

    void remove(size_t length) {
        start += length;
        if (start == end) {
            start = end = 0;
            /* A connection that waits holds nothing */
            if (capacity > 1024) {
                free(data);
                data = nullptr;
                capacity = 0;
            }
        }
    }
};

struct RespConnection {
    /* What src/redis.js is called with: as a method of the owner of the connection */
    enum Handler {
        OPEN, /* () connected */
        REPLY, /* (value, type) the first byte of the reply as type; with that of an error, value is its message. Returns whether the next one has its strings as Buffers */
        THREW, /* (error) a reply there can be no value of */
        PUSH, /* (type, data) a push that is not part of a reply */
        INVALID, /* (error, isBuffered) what came in is not RESP: a number of Resp::Error, and whether part of it came earlier */
        READ, /* () after the replies of one read, unless SEND says that commands are to go out: then no more than that is done. Returns whether the connection is to keep the process running */
        CLOSE, /* () the connection is gone, or did not come to be */
        CREATE_ERROR, /* (message) returns an error for a place where that is a value */
        HANDLERS
    };
    /* What both halves write, for the read that is going on, without a call */
    enum Shared {
        READING, /* 1 during it */
        SEND, /* how many bytes of commands to send after it */
        SHARED
    };
    static constexpr size_t MAX_RESERVED = 64 * 1024 * 1024;
    static constexpr const char *NAMES[HANDLERS] = {"open", "reply", "threw", "push", "invalid", "read", "close", "createError"};

    /* Of one environment */
    struct Environment {
        NoexceptPersistent<Function> handlers[HANDLERS];
        std::unordered_set<RespConnection *> connections;
        Global<ArrayBuffer> sharedBuffer;
        double *shared = nullptr;
        std::unique_ptr<uWS::RawClient> client;
        /* No more JavaScript */
        bool isEnding = false;

        ~Environment() {
            isEnding = true;
            client.reset();
            for (RespConnection *connection : connections) {
                delete connection;
            }
        }
    };

    Isolate *isolate;
    Environment *environment;
    /* The object of JavaScript, held for as long as there is a socket. Field 0 is this, field 1 its owner */
    Global<Object> object;
    uWS::RawSocket<false> *socket = nullptr;

    /* Commands, of which the first flushing bytes are on their way */
    ByteQueue out;
    size_t flushing = 0;

    /* The start of a reply */
    ByteQueue in;
    Resp::Scanner scanner;
    bool buffers = false;
    /* How often this was closed: a handler may, and what is left of the read is dropped then */
    unsigned int closed = 0;

    static RespConnection *get(const FunctionCallbackInfo<Value> &args) {
        return (RespConnection *) getInternalPointer(args.This());
    }

    /* Returns false when no more can be called, as the thread is ending */
    bool call(Handler handler, int argc, Local<Value> *argv, Local<Value> *returned = nullptr) {
        Local<Value> value;
        Local<Object> owner = object.Get(isolate)->GetInternalField(1).As<Value>().As<Object>();
        if (environment->handlers[handler].Get(isolate)->Call(isolate->GetCurrentContext(), owner, argc, argv).ToLocal(&value) && returned) {
            *returned = value;
        }
        return !isolate->IsExecutionTerminating();
    }

    /* The process ends without waiting for a connection that is not referenced */
    void reference(bool isReferenced) {
        if (socket) {
            uv_handle_t *handle = (uv_handle_t *) ((us_poll_t *) socket)->uv_p;
            isReferenced ? uv_ref(handle) : uv_unref(handle);
        }
    }

    void write() {
        while (socket && flushing) {
            size_t written = socket->write({out.data + out.start, flushing});
            out.remove(written);
            if (flushing -= written) {
                /* The drain handler goes on */
                return;
            }
        }
    }

    /* Drops what was read and what was on its way */
    void detach() {
        closed++;
        out.remove(flushing);
        flushing = 0;
        in.remove(in.length());
        scanner.reset();
        buffers = false;
        socket = nullptr;
        object.SetWeak(this, [](const WeakCallbackInfo<RespConnection> &info) {
            RespConnection *connection = info.GetParameter();
            connection->object.Reset();
            connection->environment->connections.erase(connection);
            delete connection;
        }, WeakCallbackType::kParameter);
    }

    void read(std::string_view data) {
        HandleScope handles(isolate);
        Local<Context> context = isolate->GetCurrentContext();
        /* Held by this while its handlers may close it */
        Local<Object> self = object.Get(isolate);
        /* One scope for all the replies of the read, with what their promises have waiting run after each, so that the
         * next command of a caller is made before the reply to another is looked at */
        node::CallbackScope scope(isolate, self, {0, 0});
        struct Reading {
            double *shared;
            Reading(double *shared) : shared(shared) {
                shared[READING] = 1;
                shared[SEND] = 0;
            }
            ~Reading() {
                shared[READING] = 0;
            }
        } reading(environment->shared);
        unsigned int current = closed;
        Local<Function> createError = environment->handlers[CREATE_ERROR].Get(isolate);

        bool isBuffered = in.length();
        if (isBuffered) {
            in.add(data);
        }
        while (true) {
            Resp::Reader reader{isBuffered ? in.view() : data};
            if (!reader.data.length()) {
                break;
            }
            HandleScope handles(isolate);
            Resp::Error error = isBuffered ? scanner.scan(reader.data) : Resp::NONE;
            if (!error) {
                error = reader.check();
            }
            if (error == Resp::INCOMPLETE) {
                if (!isBuffered) {
                    in.add(data);
                    if (scanner.scan(in.view()) != Resp::INCOMPLETE) {
                        /* (to be found by the next read, as by the one above) */
                        scanner.reset();
                    }
                }
                /* (what a server says is to come is not believed without limit) */
                if (scanner.end > in.length() && scanner.end <= MAX_RESERVED) {
                    in.reserve(scanner.end);
                }
                break;
            }
            if (error) {
                Local<Value> argv[] = {Integer::New(isolate, error), Boolean::New(isolate, isBuffered)};
                if (!call(INVALID, 2, argv) || current != closed) {
                    return;
                }
                break;
            }

            size_t length = reader.pos;
            char type = reader.data[0];
            reader.pos = 0;
            Handler handler = REPLY;
            Local<Value> argv[2];
            bool isMade;
            {
                TryCatch tryCatch(isolate);
                /* The messages of subscriptions are strings whatever is waited for */
                Resp::Builder builder{isolate, context, createError, buffers && type != '>'};
                if (type == '>') {
                    reader.pos = 1;
                    int64_t values = reader.number();
                    isMade = builder.push(reader, values, argv[0], argv[1]);
                    handler = PUSH;
                } else if (type == '-' || type == '!') {
                    reader.pos = 1;
                    Local<String> message;
                    isMade = builder.string(reader.text(type)).ToLocal(&message);
                    argv[0] = message;
                } else {
                    isMade = builder.build(reader).ToLocal(&argv[0]);
                }
                if (!isMade) {
                    if (tryCatch.HasTerminated()) {
                        tryCatch.ReThrow();
                        return;
                    }
                    argv[0] = tryCatch.HasCaught() ? tryCatch.Exception() : Exception::RangeError(builder.constant("Invalid string length"));
                    handler = THREW;
                }
            }
            if (handler == REPLY) {
                argv[1] = Integer::New(isolate, type);
            }
            if (isBuffered) {
                in.remove(length);
                scanner.reset();
            } else {
                data.remove_prefix(length);
            }

            Local<Value> returned;
            if (!call(handler, handler == THREW ? 1 : 2, argv, &returned) || current != closed) {
                return;
            }
            if (handler != PUSH) {
                buffers = !returned.IsEmpty() && returned->IsTrue();
            }
            isolate->PerformMicrotaskCheckpoint();
            if (isolate->IsExecutionTerminating() || current != closed) {
                return;
            }
        }

        if (size_t length = (size_t) environment->shared[SEND]) {
            send(length);
            return;
        }
        Local<Value> isBusy;
        if (call(READ, 0, nullptr, &isBusy) && current == closed) {
            reference(isBusy.IsEmpty() || isBusy->IsTrue() || in.length() || flushing);
        }
    }

    /* A bulk string of a command */
    bool add(const FunctionCallbackInfo<Value> &args, Local<Value> value) {
        auto header = [this](char type, size_t length, size_t behind) {
            char *start = out.room(32 + behind);
            *start = type;
            char *end = std::to_chars(start + 1, start + 32, length).ptr;
            *end++ = '\r';
            *end++ = '\n';
            out.end += (size_t) (end - start);
            return end;
        };
        if (value->IsString() && value.As<String>()->IsOneByte()) {
            /* Most are ASCII: written in place, and known to be when they are */
            Local<String> string = value.As<String>();
            size_t length = (size_t) string->Length(), start = out.length();
            char *bytes = header('$', length, length + 2);
#if (V8_MAJOR_VERSION >= 13)
            string->WriteOneByteV2(isolate, 0, (uint32_t) length, (uint8_t *) bytes);
#else
            string->WriteOneByte(isolate, (uint8_t *) bytes, 0, (int) length, String::NO_NULL_TERMINATION);
#endif
            if (Resp::isAscii({bytes, length})) {
                memcpy(bytes + length, "\r\n", 2);
                out.end += length + 2;
                return true;
            }
            out.end = out.start + start;
        }
        if (value->IsArrayBufferView()) {
            Local<ArrayBufferView> view = value.As<ArrayBufferView>();
            size_t length = view->ByteLength();
            char *bytes = header('$', length, length + 2);
            view->CopyContents(bytes, length);
            memcpy(bytes + length, "\r\n", 2);
            out.end += length + 2;
            return true;
        }
        NativeString data(isolate, value);
        if (data.isInvalid(args)) {
            return false;
        }
        header('$', data.getString().length(), data.getString().length() + 2);
        out.add(data.getString());
        out.add("\r\n");
        return true;
    }

    void addCount(size_t count) {
        char *start = out.room(32);
        *start = '*';
        char *end = std::to_chars(start + 1, start + 32, count).ptr;
        *end++ = '\r';
        *end++ = '\n';
        out.end += (size_t) (end - start);
    }

    /* Takes a command: its name and arguments, each a string or binary data. Returns its length in bytes */
    static void append(const FunctionCallbackInfo<Value> &args) {
        RespConnection *connection = get(args);
        size_t length = connection->out.length();
        connection->addCount((size_t) args.Length());
        for (int i = 0; i < args.Length(); i++) {
            if (!connection->add(args, args[i])) {
                connection->out.end = connection->out.start + length;
                return;
            }
        }
        args.GetReturnValue().Set((double) (connection->out.length() - length));
    }

    /* The same with the arguments in an array, behind the name */
    static void appendArray(const FunctionCallbackInfo<Value> &args) {
        RespConnection *connection = get(args);
        Local<Array> values = args[1].As<Array>();
        size_t length = connection->out.length();
        connection->addCount((size_t) values->Length() + 1);
        bool isAdded = connection->add(args, args[0]);
        for (uint32_t i = 0; isAdded && i < values->Length(); i++) {
            HandleScope handles(connection->isolate);
            Local<Value> value;
            isAdded = values->Get(connection->isolate->GetCurrentContext(), i).ToLocal(&value) && connection->add(args, value);
        }
        if (!isAdded) {
            connection->out.end = connection->out.start + length;
            return;
        }
        args.GetReturnValue().Set((double) (connection->out.length() - length));
    }

    void send(size_t length) {
        bool isWriting = flushing;
        flushing += length;
        reference(true);
        if (!isWriting) {
            write();
        }
    }

    /* Takes how many bytes of the commands to send, of those that are not on their way yet */
    static void flush(const FunctionCallbackInfo<Value> &args) {
        get(args)->send((size_t) args[0].As<Number>()->Value());
    }

    /* Takes what to send ahead of all commands, none of which is on its way */
    static void flushFirst(const FunctionCallbackInfo<Value> &args) {
        RespConnection *connection = get(args);
        NativeString data(connection->isolate, args[0]);
        if (data.isInvalid(args)) {
            return;
        }
        size_t length = data.getString().length();
        connection->out.room(length);
        char *start = connection->out.data + connection->out.start;
        memmove(start + length, start, connection->out.length());
        memcpy(start, data.getString().data(), length);
        connection->out.end += length;
        connection->flushing += length;
        connection->write();
    }

    /* Takes a number of bytes as flush() does, returns them as a Buffer */
    static void take(const FunctionCallbackInfo<Value> &args) {
        RespConnection *connection = get(args);
        size_t length = (size_t) args[0].As<Number>()->Value();
        Local<Object> buffer;
        if (node::Buffer::Copy(connection->isolate, connection->out.data + connection->out.start, length).ToLocal(&buffer)) {
            connection->out.remove(length);
            args.GetReturnValue().Set(buffer);
        }
    }

    /* Takes a Buffer */
    static void read(const FunctionCallbackInfo<Value> &args) {
        get(args)->read({node::Buffer::Data(args[0]), node::Buffer::Length(args[0])});
    }

    /* Takes whether the strings of the next reply are Buffers */
    static void setBuffers(const FunctionCallbackInfo<Value> &args) {
        get(args)->buffers = args[0]->IsTrue();
    }

    static void reference(const FunctionCallbackInfo<Value> &args) {
        get(args)->reference(args[0]->IsTrue());
    }

    /* Takes an address and a port, or a path. Returns whether there will be an open or a close */
    static void connect(const FunctionCallbackInfo<Value> &args) {
        RespConnection *connection = get(args);
        NativeString address(connection->isolate, args[0]);
        std::string text(address.getString());
        auto &client = connection->environment->client;
        if (!client) {
            client = createClient(connection->isolate);
        }
        connection->socket = args[1]->IsUndefined() ? client->connect(text, connection) : client->connect(text, args[1].As<Int32>()->Value(), connection);
        if (connection->socket) {
            connection->object.ClearWeak();
        }
        args.GetReturnValue().Set(connection->socket != nullptr);
    }

    /* Takes whether to drop also the commands that are not on their way. Calls no handler */
    static void close(const FunctionCallbackInfo<Value> &args) {
        RespConnection *connection = get(args);
        uWS::RawSocket<false> *socket = connection->socket;
        connection->detach();
        if (socket) {
            socket->close();
        }
        if (args[0]->IsTrue()) {
            connection->out.remove(connection->out.length());
        }
    }

    /* What was not read to the end and what is on its way */
    static void getBufferedAmount(const FunctionCallbackInfo<Value> &args) {
        RespConnection *connection = get(args);
        args.GetReturnValue().Set((double) (connection->in.length() + connection->flushing));
    }

    static std::unique_ptr<uWS::RawClient> createClient(Isolate *isolate) {
        uWS::RawSocketBehavior<false> behavior;
        /* A handler answers others than the server: it is not to run with the cork buffer taken */
        behavior.open = [isolate](auto *socket, std::string_view) {
            RespConnection *connection = (RespConnection *) socket->getUserData();
            HandleScope handles(isolate);
            node::CallbackScope scope(isolate, connection->object.Get(isolate), {0, 0});
            socket->uncork();
            connection->call(OPEN, 0, nullptr);
        };
        behavior.data = [](auto *socket, std::string_view data) {
            socket->uncork();
            ((RespConnection *) socket->getUserData())->read(data);
        };
        behavior.drain = [](auto *socket) {
            ((RespConnection *) socket->getUserData())->write();
        };
        behavior.end = [](auto *socket) {
            socket->close();
        };
        behavior.close = [isolate](auto *socket, bool) {
            RespConnection *connection = (RespConnection *) socket->getUserData();
            /* (not when it was closed from here) */
            if (connection->socket == socket && !connection->environment->isEnding) {
                HandleScope handles(isolate);
                Local<Object> self = connection->object.Get(isolate);
                node::CallbackScope scope(isolate, self, {0, 0});
                connection->detach();
                connection->call(CLOSE, 0, nullptr);
            }
        };
        return std::make_unique<uWS::RawClient>(std::move(behavior));
    }

    /* new Connection(owner) */
    static void construct(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        Environment *environment = (Environment *) args.Data().As<External>()->Value();
        RespConnection *connection = new RespConnection;
        connection->isolate = isolate;
        connection->environment = environment;
        environment->connections.insert(connection);
        connection->object.Reset(isolate, args.This());
        setInternalPointer(args.This(), connection);
        args.This()->SetInternalField(1, args[0]);
        connection->detach();
    }

    /* Takes the handlers, returns the constructor, which has the Float64Array shared. For src/redis.js, once */
    static void init(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        Local<Context> context = isolate->GetCurrentContext();
        Environment *environment = (Environment *) args.Data().As<External>()->Value();
        auto name = [isolate](const char *text) {
            return String::NewFromUtf8(isolate, text, NewStringType::kInternalized).ToLocalChecked();
        };
        for (int i = 0; i < HANDLERS; i++) {
            environment->handlers[i].Reset(isolate, args[0].As<Object>()->Get(context, name(NAMES[i])).ToLocalChecked().As<Function>());
        }

        Local<FunctionTemplate> constructor = FunctionTemplate::New(isolate, construct, args.Data());
        constructor->InstanceTemplate()->SetInternalFieldCount(2);
        Local<Signature> signature = Signature::New(isolate, constructor);
        auto method = [&](const char *text, FunctionCallback callback) {
            constructor->PrototypeTemplate()->Set(name(text), FunctionTemplate::New(isolate, callback, Local<Value>(), signature));
        };
        method("append", append);
        method("appendArray", appendArray);
        method("flush", flush);
        method("flushFirst", flushFirst);
        method("take", take);
        method("read", read);
        method("setBuffers", setBuffers);
        method("reference", reference);
        method("connect", connect);
        method("close", close);
        method("getBufferedAmount", getBufferedAmount);
        Local<Function> function = constructor->GetFunction(context).ToLocalChecked();
        Local<ArrayBuffer> sharedBuffer = ArrayBuffer::New(isolate, SHARED * sizeof(double));
        environment->sharedBuffer.Reset(isolate, sharedBuffer);
        environment->shared = (double *) sharedBuffer->Data();
        function->Set(context, name("shared"), Float64Array::New(sharedBuffer, 0, SHARED)).ToChecked();
        args.GetReturnValue().Set(function);
    }
};

#endif
