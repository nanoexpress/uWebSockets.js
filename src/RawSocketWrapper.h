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

#include "App.h"
#include "Utilities.h"
#include "SocketMethods.h"

#include <v8.h>
using namespace v8;

/* The connection of a request, once res.upgradeRaw took it out of HTTP, or one that uWS.connect opened. The native side
 * has a persistent handle to the object, as its user data, until the connection closes */
struct RawSocketWrapper : SocketMethods<RawSocketWrapper> {

    /* The internal fields: the native socket, null from close on, and the handlers */
    enum Field { SOCKET, OPEN, DATA, DRAIN, END, CLOSE, FIELDS };
    static constexpr const char *HANDLERS[FIELDS] = {nullptr, "open", "data", "drain", "end", "close"};

    template <bool SSL>
    static inline uWS::RawSocket<SSL> *getSocket(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *rawSocket = (uWS::RawSocket<SSL> *) getInternalPointer(args.This());
        if (!rawSocket || rawSocket->isConnecting()) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, rawSocket ? "Invalid access of uWS.RawSocket before its open handler is called." : "Invalid access of closed uWS.RawSocket.", NewStringType::kNormal).ToLocalChecked())));
            return nullptr;
        }
        return rawSocket;
    }

    /* Takes a string, an ArrayBuffer or an array of these, returns how many bytes of them the connection took */
    template <bool SSL>
    static void write(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *rawSocket = getSocket<SSL>(args);
        if (!rawSocket) {
            return;
        }

        if (!args[0]->IsArray()) {
            NativeString<true> data(isolate, args[0]);
            if (data.isInvalid(args)) {
                return;
            }
            args.GetReturnValue().Set((double) rawSocket->write(data.getString()));
            return;
        }

        Local<Array> chunks = args[0].As<Array>();
        size_t written = 0;
        rawSocket->cork([&]() {
            for (uint32_t i = 0; i < chunks->Length(); i++) {
                HandleScope hs(isolate);
                Local<Value> chunk;
                /* Reading an element may run JavaScript, which may close the socket */
                if (!chunks->Get(isolate->GetCurrentContext(), i).ToLocal(&chunk) || !getSocket<SSL>(args)) {
                    return;
                }
                NativeString<true> data(isolate, chunk);
                if (data.isInvalid(args)) {
                    return;
                }
                size_t taken = rawSocket->write(data.getString());
                written += taken;
                if (taken != data.getString().length()) {
                    break;
                }
            }
            args.GetReturnValue().Set((double) written);
        });
    }

    /* Takes strings and ArrayBuffers, returns how many bytes of them the connection took. As one write also while another
     * socket has the cork buffer, whose handler writes to this one: they are put together here. (Not for the array of
     * write(): reading an element of that may run JavaScript, which must find those before it written) */
    template <bool SSL>
    static void writev(const FunctionCallbackInfo<Value> &args) {
        auto *rawSocket = getSocket<SSL>(args);
        if (!rawSocket) {
            return;
        }
        char gathered[16 * 1024];
        size_t length = 0, written = 0;
        bool isValid = true;
        for (int i = 0; i < args.Length(); i++) {
            NativeString<true> data(args.GetIsolate(), args[i]);
            if (data.isInvalid(args)) {
                /* Those before it are written, as by write() */
                isValid = false;
                break;
            }
            std::string_view bytes = data.getString();
            if (bytes.length() <= sizeof(gathered) - length) {
                length += bytes.copy(gathered + length, bytes.length());
                continue;
            }
            if (SSL && length) {
                /* Fills the record of TLS, so that a short piece gets none of its own */
                size_t moved = bytes.copy(gathered + length, sizeof(gathered) - length);
                bytes.remove_prefix(moved);
                length += moved;
            }
            size_t before = std::exchange(length, 0);
            size_t taken = rawSocket->write({gathered, before}, bytes);
            written += taken;
            if (taken != before + bytes.length()) {
                break;
            }
        }
        if (length) {
            written += rawSocket->write({gathered, length});
        }
        if (isValid) {
            args.GetReturnValue().Set((double) written);
        }
    }

    /* Takes nothing, returns whether the end was sent */
    template <bool SSL>
    static void end(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getSocket<SSL>(args)) {
            args.GetReturnValue().Set(rawSocket->end());
        }
    }

    /* Takes nothing, returns nothing. Calls the close handler. Also for a socket that is being connected */
    template <bool SSL>
    static void close(const FunctionCallbackInfo<Value> &args) {
        auto *rawSocket = (uWS::RawSocket<SSL> *) getInternalPointer(args.This());
        if (rawSocket && rawSocket->isConnecting()) {
            rawSocket->close();
        } else if ((rawSocket = getSocket<SSL>(args))) {
            rawSocket->close();
        }
    }

    template <bool SSL>
    static void pause(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getSocket<SSL>(args)) {
            rawSocket->pause();
            args.GetReturnValue().Set(args.This());
        }
    }

    template <bool SSL>
    static void resume(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getSocket<SSL>(args)) {
            rawSocket->resume();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* A new raw socket with the handlers of a behavior. Empty when one is missing or reading one threw: then this throws */
    static MaybeLocal<Object> create(Isolate *isolate, Local<Object> templateObject, Local<Value> behavior, const char *function) {
        Local<Object> object = templateObject->Clone();
        for (int i = OPEN; i < FIELDS; i++) {
            Local<Value> handler = Undefined(isolate);
            if (behavior->IsObject() && !behavior.As<Object>()->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, HANDLERS[i], NewStringType::kNormal).ToLocalChecked()).ToLocal(&handler)) {
                return {};
            }
            if (!handler->IsFunction()) {
                std::string message = std::string(function) + ": the behavior must have the handler " + HANDLERS[i] + ".";
                isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, message.c_str(), NewStringType::kNormal).ToLocalChecked()));
                return {};
            }
            object->SetInternalField(i, handler);
        }
        return object;
    }

    static Local<Object> getObject(Isolate *isolate, auto *rawSocket) {
        return ((NoexceptPersistent<Object> *) rawSocket->getUserData())->Get(isolate);
    }

    template <typename... ARGS>
    static void call(Isolate *isolate, Local<Object> object, Field handler, ARGS... args) {
        Local<Value> argv[] = {object, args...};
        CallJS(isolate, Local<Function>::Cast(object->GetInternalField(handler).As<Value>()), 1 + sizeof...(args), argv);
    }

    template <bool SSL>
    static uWS::RawSocketBehavior<SSL> behavior(Isolate *isolate) {
        uWS::RawSocketBehavior<SSL> behavior;
        behavior.open = [isolate](auto *rawSocket, std::string_view head) {
            HandleScope hs(isolate);
            Local<Object> object = getObject(isolate, rawSocket);
            setInternalPointer(object, rawSocket);
            call(isolate, object, OPEN, ArrayBuffer_NewCopy(isolate, (void *) head.data(), head.length()));
            /* It is not called again: what it holds, such as the request, need not stay as long as the connection */
            object->SetInternalField(OPEN, Undefined(isolate));
        };
        behavior.data = [isolate](auto *rawSocket, std::string_view data) {
            HandleScope hs(isolate);
            call(isolate, getObject(isolate, rawSocket), DATA, ArrayBuffer_NewCopy(isolate, (void *) data.data(), data.length()));
        };
        behavior.drain = [isolate](auto *rawSocket) {
            HandleScope hs(isolate);
            call(isolate, getObject(isolate, rawSocket), DRAIN);
        };
        behavior.end = [isolate](auto *rawSocket) {
            HandleScope hs(isolate);
            call(isolate, getObject(isolate, rawSocket), END);
        };
        behavior.close = [isolate](auto *rawSocket, bool failed) {
            HandleScope hs(isolate);
            Local<Object> object = getObject(isolate, rawSocket);
            setInternalPointer(object, nullptr);
            delete (NoexceptPersistent<Object> *) rawSocket->getUserData();
            call(isolate, object, CLOSE, Boolean::New(isolate, failed));
        };
        return behavior;
    }

    /* uWS.connect(options, behavior): opens a connection, returns its raw socket. Throws when there cannot be one */
    static void connect(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        Local<Context> context = isolate->GetCurrentContext();
        PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();
        auto fail = [isolate](Local<Value> (*error)(Local<String>, Local<Value>), const std::string &message) {
            isolate->ThrowException(error(String::NewFromUtf8(isolate, ("uWS.connect: " + message).c_str(), NewStringType::kNormal).ToLocalChecked(), {}));
        };
        if (!args[0]->IsObject()) {
            return fail(v8::Exception::TypeError, "the options must be an object with an address and a port, or with a path.");
        }
        Local<Value> values[3];
        const char *names[] = {"path", "address", "port"};
        for (int i = 0; i < 3; i++) {
            if (!args[0].As<Object>()->Get(context, String::NewFromUtf8(isolate, names[i], NewStringType::kNormal).ToLocalChecked()).ToLocal(&values[i])) {
                return;
            }
        }
        auto [path, address, port] = values;
        if (!path->IsString() && !(address->IsString() && port->IsUint32() && port.As<Uint32>()->Value() - 1 < 65535)) {
            return fail(v8::Exception::TypeError, "the options must have an address and a port from 1 to 65535, or a path.");
        }
        Local<Object> object;
        if (!create(isolate, perContextData->rawTemplate[0].Get(isolate), args[1], "uWS.connect").ToLocal(&object)) {
            return;
        }

        if (!perContextData->rawClient) {
            perContextData->rawClient = std::make_unique<uWS::RawClient>(behavior<false>(isolate));
        }
        NativeString target(isolate, path->IsString() ? path : address);
        std::string text(target.getString());
        auto *persistent = new NoexceptPersistent<Object>(isolate, object);
        uWS::RawSocket<false> *rawSocket = path->IsString() ? perContextData->rawClient->connect(text, persistent)
            : perContextData->rawClient->connect(text, (int) port.As<Uint32>()->Value(), persistent);
        if (!rawSocket) {
            delete persistent;
            return fail(v8::Exception::Error, path->IsString() ? "the path is too long for that of a socket, or the system has no socket left."
                : "the address is not an IPv4 or IPv6 address (a name is for dns.lookup first), or the system has no socket left.");
        }
        setInternalPointer(object, rawSocket);
        args.GetReturnValue().Set(object);
    }

    template <bool SSL>
    static Local<Object> init(Isolate *isolate) {
        Local<FunctionTemplate> rawSocketTemplate = FunctionTemplate::New(isolate);
        rawSocketTemplate->SetClassName(String::NewFromUtf8(isolate, SSL ? "uWS.SSLRawSocket" : "uWS.RawSocket", NewStringType::kNormal).ToLocalChecked());
        rawSocketTemplate->InstanceTemplate()->SetInternalFieldCount(FIELDS);
        /* Called on what is not a raw socket of this kind (a method taken off its object), a method throws a TypeError */
        Local<Signature> signature = Signature::New(isolate, rawSocketTemplate);

        auto method = [&](const char *name, FunctionCallback callback) {
            rawSocketTemplate->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, name, NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, callback, Local<Value>(), signature));
        };
        method("write", write<SSL>);
        method("writev", writev<SSL>);
        method("end", end<SSL>);
        method("close", close<SSL>);
        method("pause", pause<SSL>);
        method("resume", resume<SSL>);
        SocketMethods::init<SSL>(method);

        return rawSocketTemplate->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
    }
};
