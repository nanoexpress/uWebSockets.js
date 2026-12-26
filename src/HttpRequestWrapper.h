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

/* This one is the same for SSL and non-SSL */
struct HttpRequestWrapper {

    /* No byte above 127 */
    static inline bool isAscii(const char *p, size_t length) {
        uint64_t bits = 0, chunk;
        if (length >= 8) {
            for (size_t i = 0; i + 8 < length; i += 8) {
                memcpy(&chunk, p + i, 8);
                bits |= chunk;
            }
            /* The last 8 bytes, over again where they overlap, in place of a loop over the rest */
            memcpy(&chunk, p + length - 8, 8);
            bits |= chunk;
        } else {
            for (size_t i = 0; i < length; i++) {
                bits |= (unsigned char) p[i];
            }
        }
        return !(bits & 0x8080808080808080ull);
    }

    /* The string String::NewFromUtf8 makes of these bytes. Text that is all ASCII, as URLs, methods
     * and header names nearly always are, reads the same as Latin-1, which V8 copies without
     * running its UTF-8 decoder. Then type tells whether to look the string up among the internalized */
    static inline Local<String> newUtf8String(Isolate *isolate, std::string_view s, NewStringType type = NewStringType::kNormal) {
        if (isAscii(s.data(), s.length())) {
            return String::NewFromOneByte(isolate, (const uint8_t *) s.data(), type, s.length()).ToLocalChecked();
        }
        return String::NewFromUtf8(isolate, s.data(), NewStringType::kNormal, s.length()).ToLocalChecked();
    }

    /* The strings of the usual methods, made once per isolate and never collected. getMethod and
     * getCaseSensitiveMethod get them as the data of their function and hand them out */
    struct MethodStrings {
        static constexpr std::string_view names[] = {"get", "GET", "post", "POST", "put", "PUT", "delete", "DELETE", "patch", "PATCH", "options", "OPTIONS", "head", "HEAD"};
        Eternal<String> strings[sizeof(names) / sizeof(names[0])];
    };

    /* The string newUtf8String makes of the method */
    static inline Local<String> methodString(Isolate *isolate, const FunctionCallbackInfo<Value> &args, std::string_view method) {
        for (size_t i = 0; i < sizeof(MethodStrings::names) / sizeof(MethodStrings::names[0]); i++) {
            if (method == MethodStrings::names[i]) {
                MethodStrings *methods = (MethodStrings *) Local<External>::Cast(args.Data())->Value();
                return methods->strings[i].Get(isolate);
            }
        }
        return newUtf8String(isolate, method);
    }

    /* Calls lookup with the bytes of the name or key in args[0], the ones NativeString gives.
     * A one-byte string of ASCII is its own UTF-8: it is read where V8 holds it, without a copy.
     * The view must be gone before anything is allocated in V8, so lookup only looks up.
     * V8 12 has no view: there a short one is copied to the stack, which still skips NativeString.
     * Returns false after throwing on an argument that is neither text nor data */
    template <class F>
    static inline bool withKey(const FunctionCallbackInfo<Value> &args, F &&lookup) {
        Isolate *isolate = args.GetIsolate();
        if (args[0]->IsString()) {
#if (V8_MAJOR_VERSION >= 13)
            String::ValueView view(isolate, Local<String>::Cast(args[0]));
            if (view.is_one_byte() && isAscii((const char *) view.data8(), view.length())) {
                lookup(std::string_view((const char *) view.data8(), view.length()));
                return true;
            }
#else
            Local<String> string = Local<String>::Cast(args[0]);
            int length = string->Length();
            char buffer[128];
            if ((size_t) length <= sizeof(buffer) && string->IsOneByte()) {
                string->WriteOneByte(isolate, (uint8_t *) buffer, 0, length, String::NO_NULL_TERMINATION);
                if (isAscii(buffer, length)) {
                    lookup(std::string_view(buffer, length));
                    return true;
                }
            }
#endif
        }
        NativeString<true> data(isolate, args[0]);
        if (data.isInvalid(args)) {
            return false;
        }
        lookup(data.getString());
        return true;
    }

    /* Unwraps the HttpRequest from V8 object */
    template <int QUIC>
    static inline constexpr decltype(auto) getHttpRequest(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        /* Thow on deleted request */
        auto *req = (uWS::HttpRequest *) getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);
        if (!req) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "uWS.HttpRequest must not be accessed after await or route handler return. See documentation for uWS.HttpRequest and consult the user manual.", NewStringType::kNormal).ToLocalChecked())));
        }

        if constexpr (QUIC) {
            return (uWS::Http3Request *) req;
        } else {
            return req;
        }
    }

    /* Takes function of string, string. Returns this (doesn't really but should) */
    template <int QUIC>
    static void req_forEach(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            Local<Function> cb = Local<Function>::Cast(args[0]);
            /* The same for every header */
            Local<Context> context = isolate->GetCurrentContext();
            Local<Object> global = context->Global();

            for (auto p : *req) {
                /* The names recur from request to request and mostly end up as property keys, which
                 * V8 internalizes: internalized here, a name is the same string every time and
                 * headers[name] = value finds its key ready */
                Local<Value> argv[] = {newUtf8String(isolate, p.first, NewStringType::kInternalized),
                                       newUtf8String(isolate, p.second)};
                /* This one is also called from JS so no need for CallJS */
                cb->Call(context, global, 2, argv).IsEmpty();
            }
        }
    }

    /* Takes int or string, returns string (must be in bounds) */
    template <int QUIC>
    static void req_getParameter(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {

            /* Either an integer index or string name */
            std::string_view parameter;
            if (args[0]->IsUint32()) {
                /* The usual index is read without the conversion a number in general needs */
                parameter = req->getParameter((int) Local<Uint32>::Cast(args[0])->Value());
            } else if (args[0]->IsNumber()) {
                int index = args[0]->Uint32Value(isolate->GetCurrentContext()).ToChecked();
                parameter = req->getParameter(index);
            } else {
                if (!withKey(args, [&](std::string_view name) {
                    parameter = req->getParameter(name);
                })) {
                    return;
                }
            }

            args.GetReturnValue().Set(newUtf8String(isolate, parameter));
        }
    }

    /* Takes nothing, returns string */
    template <int QUIC>
    static void req_getUrl(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            std::string_view url = req->getUrl();

            args.GetReturnValue().Set(newUtf8String(isolate, url));
        }
    }

    /* Takes String, returns String */
    template <int QUIC>
    static void req_getHeader(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            std::string_view header;
            if (!withKey(args, [&](std::string_view name) {
                header = req->getHeader(name);
            })) {
                return;
            }

            /* We want latin1 here */
            args.GetReturnValue().Set(String::NewFromOneByte(isolate, (const uint8_t *)header.data(), NewStringType::kNormal, header.length()).ToLocalChecked());
        }
    }

    /* Takes boolean, returns this */
    template <int QUIC>
    static void req_setYield(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            bool yield = args[0]->BooleanValue(isolate);
            req->setYield(yield);

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes nothing, returns string */
    template <int QUIC>
    static void req_getMethod(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            std::string_view method = req->getMethod();

            args.GetReturnValue().Set(methodString(isolate, args, method));
        }
    }

    /* Takes nothing, returns string */
    template <int QUIC>
    static void req_getCaseSensitiveMethod(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            std::string_view method = req->getCaseSensitiveMethod();

            args.GetReturnValue().Set(methodString(isolate, args, method));
        }
    }

    template <int QUIC>
    static void req_getQuery(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            std::string_view query;

            /* Do we have a key argument? */
            if (args.Length() == 1) {
                if (!withKey(args, [&](std::string_view key) {
                    query = req->getQuery(key);
                })) {
                    return;
                }
            } else {
                query = req->getQuery();
            }
            
            /* If we have nullptr as data, it's not simply an empty string */
            if (query.data() == nullptr) {
                return;
            }

            args.GetReturnValue().Set(newUtf8String(isolate, query));
        }
    }

    /* Returns a clonable object wrapping an HttpRequest */
    template <int QUIC>
    static Local<Object> init(Isolate *isolate) {
        /* We do clone every request object, we could share them, they are illegal to use outside the function anyways */
        Local<FunctionTemplate> reqTemplateLocal = FunctionTemplate::New(isolate);
        reqTemplateLocal->SetClassName(String::NewFromUtf8(isolate, QUIC ? "uWS.Http3Request" : "uWS.HttpRequest", NewStringType::kNormal).ToLocalChecked());
        reqTemplateLocal->InstanceTemplate()->SetInternalFieldCount(1);

        /* Register our functions */
        reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getHeader", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getHeader<QUIC>));
        
        if constexpr (!QUIC) {
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getParameter", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getParameter<QUIC>));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getUrl", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getUrl<QUIC>));
            MethodStrings *methods = new MethodStrings;
            for (size_t i = 0; i < sizeof(MethodStrings::names) / sizeof(MethodStrings::names[0]); i++) {
                /* internalized, as the same text in JavaScript is: a comparison with it is one of addresses */
                methods->strings[i].Set(isolate, newUtf8String(isolate, MethodStrings::names[i], NewStringType::kInternalized));
            }
            node::AddEnvironmentCleanupHook(isolate, [](void *methods) {
                delete (MethodStrings *) methods;
            }, methods);
            Local<External> methodsData = External::New(isolate, methods);
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getMethod", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getMethod<QUIC>, methodsData));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getCaseSensitiveMethod", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getCaseSensitiveMethod<QUIC>, methodsData));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getQuery", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getQuery<QUIC>));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "forEach", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_forEach<QUIC>));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "setYield", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_setYield<QUIC>));
        }


        /* Create the template */
        Local<Object> reqObjectLocal = reqTemplateLocal->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();

        return reqObjectLocal;
    }
};
