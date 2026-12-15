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

#include <v8.h>
using namespace v8;

/* The connection of a request, once res.upgradeRaw took it out of HTTP. The native side has a persistent handle to the
 * object, as its user data, until the connection closes */
struct RawSocketWrapper {

    /* The internal fields: the native socket, null from close on, and the handlers */
    enum Field { SOCKET, OPEN, DATA, DRAIN, END, CLOSE, FIELDS };
    static constexpr const char *HANDLERS[FIELDS] = {nullptr, "open", "data", "drain", "end", "close"};

    template <bool SSL>
    static inline uWS::RawSocket<SSL> *getRawSocket(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *rawSocket = (uWS::RawSocket<SSL> *) getInternalPointer(args.This());
        if (!rawSocket) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "Invalid access of closed uWS.RawSocket.", NewStringType::kNormal).ToLocalChecked())));
        }
        return rawSocket;
    }

    /* Takes a string, an ArrayBuffer or an array of these, returns how many bytes of them the connection took */
    template <bool SSL>
    static void write(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *rawSocket = getRawSocket<SSL>(args);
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
                if (!chunks->Get(isolate->GetCurrentContext(), i).ToLocal(&chunk) || !getRawSocket<SSL>(args)) {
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

    /* Takes nothing, returns whether the end was sent */
    template <bool SSL>
    static void end(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            args.GetReturnValue().Set(rawSocket->end());
        }
    }

    /* Takes nothing, returns nothing. Calls the close handler */
    template <bool SSL>
    static void close(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            rawSocket->close();
        }
    }

    template <bool SSL>
    static void pause(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            rawSocket->pause();
            args.GetReturnValue().Set(args.This());
        }
    }

    template <bool SSL>
    static void resume(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            rawSocket->resume();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes a boolean */
    template <bool SSL>
    static void setNoDelay(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            rawSocket->setNoDelay(args[0]->BooleanValue(args.GetIsolate()));
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes a boolean and the seconds until the first probe */
    template <bool SSL>
    static void setKeepAlive(const FunctionCallbackInfo<Value> &args) {
        /* Read first: a valueOf may close the socket */
        int32_t delay = 0;
        if (!args[1]->IsUndefined() && !args[1]->Int32Value(args.GetIsolate()->GetCurrentContext()).To(&delay)) {
            return;
        }
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            rawSocket->setKeepAlive(args[0]->BooleanValue(args.GetIsolate()), delay);
            args.GetReturnValue().Set(args.This());
        }
    }

    template <bool SSL>
    static void getRemoteAddressAsText(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            std::string_view address = rawSocket->getRemoteAddressAsText();
            args.GetReturnValue().Set(ArrayBuffer_NewCopy(args.GetIsolate(), (void *) address.data(), address.length()));
        }
    }

    template <bool SSL>
    static void getRemotePort(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            args.GetReturnValue().Set(rawSocket->getRemotePort());
        }
    }

    template <bool SSL>
    static void getLocalAddressAsText(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            std::string_view address = rawSocket->getLocalAddressAsText();
            args.GetReturnValue().Set(ArrayBuffer_NewCopy(args.GetIsolate(), (void *) address.data(), address.length()));
        }
    }

    template <bool SSL>
    static void getLocalPort(const FunctionCallbackInfo<Value> &args) {
        if (auto *rawSocket = getRawSocket<SSL>(args)) {
            args.GetReturnValue().Set(rawSocket->getLocalPort());
        }
    }

    /* A new raw socket with the handlers of a behavior. Empty when one is missing or reading one threw: then this throws */
    static MaybeLocal<Object> create(Isolate *isolate, Local<Object> templateObject, Local<Value> behavior) {
        Local<Object> object = templateObject->Clone();
        for (int i = OPEN; i < FIELDS; i++) {
            Local<Value> handler = Undefined(isolate);
            if (behavior->IsObject() && !behavior.As<Object>()->Get(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, HANDLERS[i], NewStringType::kNormal).ToLocalChecked()).ToLocal(&handler)) {
                return {};
            }
            if (!handler->IsFunction()) {
                std::string message = std::string("uWS.HttpResponse.upgradeRaw: the behavior must have the handler ") + HANDLERS[i] + ".";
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
        method("end", end<SSL>);
        method("close", close<SSL>);
        method("pause", pause<SSL>);
        method("resume", resume<SSL>);
        method("setNoDelay", setNoDelay<SSL>);
        method("setKeepAlive", setKeepAlive<SSL>);
        method("getRemoteAddressAsText", getRemoteAddressAsText<SSL>);
        method("getRemotePort", getRemotePort<SSL>);
        method("getLocalAddressAsText", getLocalAddressAsText<SSL>);
        method("getLocalPort", getLocalPort<SSL>);

        return rawSocketTemplate->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
    }
};
