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
#include "FileReader.h"
#include "FileSender.h"
#include "FormReader.h"
#include "HttpConnectionWrapper.h"
#include "RawSocketWrapper.h"

#include <v8.h>
using namespace v8;

thread_local int insideCorkCallback = 0;

/* The entity tag of a body, as uWS.etag returns it (addon.cpp), into tag, which has room for ENTITY_TAG_MAX bytes.
 * Returns its length */
static constexpr size_t ENTITY_TAG_MAX = 2 + 1 + 16 + 1 + 27 + 1;
size_t entityTag(std::string_view data, bool weak, bool fast, char *tag);

/* PROTOCOL is 0 = TCP, 1 = TLS, 2 = QUIC, 3 = CACHE */

#include <unordered_set>

struct HttpResponseWrapper {

    /* Every write passes here: inline, however many methods call it */
    static V8_INLINE void assumeCorked() {
        if (!insideCorkCallback) {
            std::cerr << "Warning: uWS.HttpResponse writes must be made from within a corked callback. See documentation for uWS.HttpResponse.cork and consult the user manual." << std::endl;
        }
    }

    /* What a method needs of its res: the response, or only the CONNECTION, which is what filter() gives for one that
     * closed, and all that is left of what it gave once its handler returned. OPEN: one that is not closed, as the
     * handler under way may have done through the app; the other methods do nothing then */
    enum Needs { RESPONSE = 0, CONNECTION = 1, OPEN = 2 };

    template <int PROTOCOL, int NEEDS = RESPONSE>
    static inline constexpr decltype(auto) getHttpResponse(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        void *res = getInternalPointer(args.This());//->GetAlignedPointerFromInternalField(0);
        if constexpr (PROTOCOL < 2) {
            if (NEEDS & CONNECTION && !res) {
                res = getInternalPointer(args.This(), HttpConnectionWrapper::RES_CONNECTION);
            }
            if (NEEDS & OPEN && res && us_socket_is_closed(PROTOCOL, (us_socket_t *) res)) {
                res = nullptr;
            }
        }
        if (!res) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response. See documentation for uWS.HttpResponse and consult the user manual.", NewStringType::kNormal).ToLocalChecked())));
        }

        if constexpr (PROTOCOL == 2) {
            return (uWS::Http3Response *) res;
        } else if constexpr (PROTOCOL == 3) {
            return (uWS::HttpCacheResponse *) res; // is correct
            //return (uWS::HttpResponse<PROTOCOL != 0> *) res; // not correct
        } else {
            return (uWS::HttpResponse<PROTOCOL != 0> *) res;
        }
    }

    /* RFC 9110 5.1: a field name is a token */
    struct TokenTable {
        bool token[256];
        constexpr TokenTable() : token() {
            for (int c = 0; c < 256; c++) {
                token[c] = (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
            }
            for (unsigned char c : std::string_view("!#$%&'*+-.^_`|~")) {
                token[c] = true;
            }
        }
    };

    /* BooleanValue(), which is a call into V8 as IsTrue() is, only for what is neither true nor false */
    static inline bool isTruthy(Isolate *isolate, Local<Value> value) {
        return value == v8::True(isolate) || (value != v8::False(isolate) && value->BooleanValue(isolate));
    }

    /* RFC 9112 4: what follows "HTTP/1.1 " in a status line begins with a code of three digits from 100 up,
     * alone or before a space and the reason */
    static inline bool isStatus(std::string_view status) {
        return status.length() >= 3 && status[0] >= '1' && status[0] <= '9' && status[1] >= '0' && status[1] <= '9'
            && status[2] >= '0' && status[2] <= '9' && (status.length() == 3 || status[3] == ' ');
    }

    static inline bool isToken(std::string_view name) {
        static constexpr TokenTable table;
        const unsigned char *p = (const unsigned char *) name.data(), *end = p + name.length();
        bool token = name.length();
        for (; end - p >= 4; p += 4) {
            token &= table.token[p[0]] & table.token[p[1]] & table.token[p[2]] & table.token[p[3]];
        }
        for (; p < end; p++) {
            token &= table.token[*p];
        }
        return token;
    }

    /* Gives a string argument to write() as a view of its bytes when they are one-byte ASCII: those bytes
     * are its UTF-8 already, where V8 holds them. Another string is encoded by NativeString. The view
     * forbids V8 heap allocation while it lives, so write only copies it into uWS buffers, and viewAllowed
     * is false where a response can close and call JS. False after throwing on another value */
    template <class F>
    static inline bool withAsciiString(const FunctionCallbackInfo<Value> &args, Local<Value> value, F &&write, bool viewAllowed) {
#if (V8_MAJOR_VERSION >= 13)
        if (viewAllowed && value->IsString()) {
            String::ValueView view(args.GetIsolate(), Local<String>::Cast(value));
            if (view.is_one_byte()) {
                unsigned char bits = 0;
                for (size_t i = 0; i < view.length(); i++) {
                    bits |= view.data8()[i];
                }
                if (bits < 128) {
                    write(std::string_view((const char *) view.data8(), view.length()));
                    return true;
                }
            }
        }
#endif
        NativeString<true> data(args.GetIsolate(), value);
        if (data.isInvalid(args)) {
            return false;
        }
        write(data.getString());
        return true;
    }

    /* Whether CR, LF or NUL is in text written in a head: there they would end the line and begin another
     * (response splitting), or end the text. A word at a time, the last one overlapping, finds that none is
     * below 14; else it is looked for byte by byte */
    static inline bool hasLineBreak(std::string_view text) {
        if (text.length() >= 8) {
            uint64_t word;
            size_t i = 0;
            for (; i + 8 < text.length(); i += 8) {
                memcpy(&word, text.data() + i, 8);
                if ((word - 0x0e0e0e0e0e0e0e0eull) & ~word & 0x8080808080808080ull) {
                    break;
                }
            }
            memcpy(&word, text.data() + text.length() - 8, 8);
            if (i + 8 >= text.length() && !((word - 0x0e0e0e0e0e0e0e0eull) & ~word & 0x8080808080808080ull)) {
                return false;
            }
        }
        for (char c : text) {
            if (c == '\r' || c == '\n' || !c) {
                return true;
            }
        }
        return false;
    }

    /* Text for a head with CR, LF and NUL written as spaces, as Node.js refuses them and the Bun adapter
     * sends them. Only called when hasLineBreak found one */
    static std::string withSpaces(std::string_view text) {
        std::string spaced(text);
        for (char &c : spaced) {
            if (c == '\r' || c == '\n' || !c) {
                c = ' ';
            }
        }
        return spaced;
    }

    /* Marks this JS object invalid */
    static inline void invalidateResObject(const FunctionCallbackInfo<Value> &args) {
        //args.This()->SetAlignedPointerInInternalField(0, nullptr);
        setInternalPointer(args.This(), nullptr);
    }

    /* Takes nothing, returns this */
    template <int SSL>
    static void res_pause(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            res->pause();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes nothing, returns this */
    template <int SSL>
    static void res_resume(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            res->resume();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes nothing, kills the connection */
    template <int SSL>
    static void res_close(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            invalidateResObject(args);
            res->close();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes function of data, isLast and, with the last of them if there are any, the trailer fields. Expects nothing from
     * callback, returns this */
    template <int SSL>
    static void res_onData(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            if (notAFunction(args, 0)) {
                return;
            }
            /* Noexcept move keeps the 16 byte capture in MoveOnlyFunction's inline storage */
            NoexceptPersistent<Function> p(isolate, Local<Function>::Cast(args[0]));

            auto handler = [p = std::move(p), res](std::string_view data, uint64_t maxRemainingBodyLength) {
                bool last = maxRemainingBodyLength == 0;
                Isolate *isolate = Isolate::GetCurrent();
                HandleScope hs(isolate);

                Local<ArrayBuffer> dataArrayBuffer = ArrayBuffer_New(isolate, (void *) data.data(), data.length());

                Local<Value> argv[3] = {dataArrayBuffer, Boolean::New(isolate, last)};
                int argc = 2;
                if constexpr (SSL != 2) {
                    if (last && res->getTrailers()) {
                        argv[argc++] = fieldsArray(isolate, *res->getTrailers());
                    }
                }
                CallJS(isolate, Local<Function>::New(isolate, p.p), argc, argv);

                dataArrayBuffer->Detach();
            };
            if constexpr (SSL != 2) {
                /* onData() would wrap the handler in another, which is too large to be kept inline */
                res->onDataV2(std::move(handler));
                res->gatherChunks();
            } else {
                res->onData([handler = std::move(handler)](std::string_view data, bool last) mutable {
                    handler(data, last ? 0 : UINT64_MAX);
                });
            }

            args.GetReturnValue().Set(args.This());
        }
    }

    /* For uWS.readForm() and the layer of Express: the body goes to a parser of forms, see FormReader.h */
    template <int SSL>
    static void res_readForm(const FunctionCallbackInfo<Value> &args) {
        if (getHttpResponse<SSL>(args)) {
            FormReader::readForm<SSL>(args);
        }
    }

    /* Takes integer maxSize and function of fullData. Accumulates all data chunks and calls handler with the complete
     * body as an ArrayBuffer once all data has arrived. If the body exceeds maxSize bytes, handler is called with
     * null instead. Fast path: if all data arrives in a single chunk no allocation is made and the ArrayBuffer is
     * zero-copy (backed directly by the incoming data, detached after the call). Slow path: chunks are lazily
     * accumulated into a std::vector whose memory is transferred zero-copy into the ArrayBuffer backing store.
     * Returns this */
    template <int SSL>
    static void res_collectBody(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        /* Infinity is no limit. Read first: a valueOf may end the response */
        double maxSizeNumber;
        if (!args[0]->NumberValue(isolate->GetCurrentContext()).To(&maxSizeNumber)) {
            return;
        }
        if (!(maxSizeNumber >= 0)) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(isolate, "uWS.HttpResponse.collectBody: the maximum size must be a number from 0 up.", NewStringType::kNormal).ToLocalChecked())));
            return;
        }
        size_t maxSize = maxSizeNumber < (double) SIZE_MAX ? (size_t) maxSizeNumber : SIZE_MAX;
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            if (notAFunction(args, 1)) {
                return;
            }

            /* This thing perfectly fits in with unique_function, and will Reset on destructor */
            NoexceptPersistent<Function> p(isolate, Local<Function>::Cast(args[1]));

            /* Lazily allocated; nullptr means not yet started. Separate overflow flag distinguishes
             * the "not started" state from the "exceeded maxSize" state. */
            std::unique_ptr<std::vector<char>> buffer;
            bool overflow = false;

            res->onDataV2([p = std::move(p), buffer = std::move(buffer), overflow, maxSize, isolate](std::string_view data, uint64_t maxRemainingBodyLength) mutable {
                HandleScope hs(isolate);

                if (overflow) {
                    return;
                } else if (!buffer) {
                    /* First and possibly only chunk */
                    if (data.size() > maxSize) {
                        /* Overflow: return to JS with null */
                        overflow = true;
                        Local<Value> argv[] = {Null(isolate)};
                        CallJS(isolate, Local<Function>::New(isolate, p), 1, argv);
                    } else if (maxRemainingBodyLength == 0) {
                        /* Fast path: Single-chunk zero-copy: wrap data directly, detach after call like onData */
                        Local<ArrayBuffer> ab = ArrayBuffer_New(isolate, (void *) data.data(), data.size());
                        Local<Value> argv[] = {ab};
                        CallJS(isolate, Local<Function>::New(isolate, p), 1, argv);
                        ab->Detach();
                    } else {
                        /* Slow path begins: allocate buffer lazily for first non-terminal chunk */
                        buffer = std::make_unique<std::vector<char>>();
                        if (maxRemainingBodyLength <= maxSize - data.size()) {
                            /* Preallocate with hint */
                            buffer->reserve(maxRemainingBodyLength + data.size());
                        }
                        buffer->assign(data.begin(), data.end());
                    }
                } else if (data.size() > maxSize - buffer->size()) {
                    /* Subsequent chunks Overflow: return to JS with null */
                    buffer.reset();
                    overflow = true;
                    Local<Value> argv[] = {Null(isolate)};
                    CallJS(isolate, Local<Function>::New(isolate, p), 1, argv);
                } else {
                    /* Subsequent chunks: accumulate */
                    buffer->insert(buffer->end(), data.begin(), data.end());
                    if (maxRemainingBodyLength == 0) {
                        /* Zero-copy: hand V8 the vector's own memory via a custom deleter */
                        auto *rawBuffer = buffer.release();
                        auto backingStore = ArrayBuffer::NewBackingStore(
                            rawBuffer->data(), rawBuffer->size(),
                            [](void *, size_t, void *deleter_data) {
                                delete static_cast<std::vector<char> *>(deleter_data);
                            },
                            rawBuffer
                        );
                        Local<ArrayBuffer> ab = ArrayBuffer::New(isolate, std::move(backingStore));
                        Local<Value> argv[] = {ab};
                        CallJS(isolate, Local<Function>::New(isolate, p), 1, argv);
                    }
                }
            });
            if constexpr (SSL != 2) {
                res->gatherChunks();
            }

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes function of chunk and maxRemainingBodyLength. Returns this.
     * If maxRemainingBodyLength is 0, the last chunk has arrived. */
    template <int SSL>
    static void res_onDataV2(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            if (notAFunction(args, 0)) {
                return;
            }
            /* Noexcept move keeps the 16 byte capture in MoveOnlyFunction's inline storage */
            NoexceptPersistent<Function> p(isolate, Local<Function>::Cast(args[0]));

            res->onDataV2([p = std::move(p), isolate](std::string_view data, uint64_t maxRemainingBodyLength) {
                HandleScope hs(isolate);

                Local<ArrayBuffer> dataArrayBuffer = ArrayBuffer_New(isolate, (void *) data.data(), data.length());

                /* Pass maxRemainingBodyLength so user can preallocate; 0 signals the last chunk */
                Local<Value> argv[] = {dataArrayBuffer, BigInt::NewFromUnsigned(isolate, maxRemainingBodyLength)};
                CallJS(isolate, Local<Function>::New(isolate, p.p), 2, argv);

                dataArrayBuffer->Detach();
            });
            if constexpr (SSL != 2) {
                res->gatherChunks();
            }

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes nothing, returns nothing. Cb wants nothing returned. OF_OBJECT: takes an object, whose _uwsLeft(object) is
     * called: it stands in the place of a function that the layer of Express would make for each response */
    template <int SSL, bool OF_OBJECT = false>
    static void res_onAborted(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            if constexpr (OF_OBJECT) {
                if (!args[0]->IsObject()) {
                    args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8Literal(isolate, "tellAborted takes an object"))));
                    return;
                }
            } else if (notAFunction(args, 0)) {
                return;
            }
            /* The callback lives in internal field 1 of res, so one global handle per request instead of two */
            args.This()->SetInternalField(1, args[0]);

            /* This is how we capture res (C++ this in invocation of this function) */
            NoexceptPersistent<Object> resObject(isolate, args.This());

            res->onAborted([resObject = std::move(resObject), isolate]() {
                HandleScope hs(isolate);

                Local<Object> resLocal = Local<Object>::New(isolate, resObject.p);

                /* Mark this resObject invalid */
                setInternalPointer(resLocal, nullptr);

                /* With null in its place the object tells why, see FormReader::isAborted() */
                Local<Value> handler = resLocal->GetInternalField(1).As<Value>();
                resLocal->SetInternalField(1, Null(isolate));
                if constexpr (OF_OBJECT) {
                    Local<Value> object = handler;
                    /* (an application may have put something else there, or a getter that throws) */
                    if (object.As<Object>()->Get(isolate->GetCurrentContext(), String::NewFromUtf8Literal(isolate, "_uwsLeft", NewStringType::kInternalized)).ToLocal(&handler) && handler->IsFunction()) {
                        CallJS(isolate, handler.As<Function>(), 1, &object);
                    }
                } else {
                    CallJS(isolate, handler.As<Function>(), 0, nullptr);
                }
            });

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes nothing, returns arraybuffer */
    template <int SSL>
    static void res_getRemoteAddress(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            std::string_view ip = res->getRemoteAddress();

            args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, (void *) ip.data(), ip.length()));
        }
    }

    /* Takes nothing, returns arraybuffer */
    template <int SSL>
    static void res_getRemoteAddressAsText(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            std::string_view ip = res->getRemoteAddressAsText();

            args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, (void *) ip.data(), ip.length()));
        }
    }

    /* Takes nothing, returns integer */
    template <int SSL>
    static void res_getRemotePort(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            unsigned int port = res->getRemotePort();

            args.GetReturnValue().Set(port);
        }
    }

    /* Takes nothing, returns arraybuffer */
    template <int SSL>
    static void res_getProxiedRemoteAddress(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            std::string_view ip = res->getProxiedRemoteAddress();

            args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, (void *) ip.data(), ip.length()));
        }
    }

    /* Takes nothing, returns arraybuffer */
    template <int SSL>
    static void res_getProxiedRemoteAddressAsText(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            std::string_view ip = res->getProxiedRemoteAddressAsText();

            args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, (void *) ip.data(), ip.length()));
        }
    }

    /* Takes nothing, returns number */
    template <int SSL>
    static void res_getProxiedRemotePort(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            unsigned int port = res->getProxiedRemotePort();

            args.GetReturnValue().Set(port);
        }
    }

    template <int PROTOCOL>
    static void res_getX509Certificate(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<PROTOCOL, CONNECTION | OPEN>(args);
        if (res) {
            void* sslHandle = res->getNativeHandle();
            SSL* ssl = static_cast<SSL*>(sslHandle);
            std::string x509cert = extractX509PemCertificate(ssl);
            args.GetReturnValue().Set(String::NewFromUtf8(isolate, x509cert.c_str(), NewStringType::kNormal).ToLocalChecked());
        }
    }

    /* Takes nothing, returns the object of the connection. Returns undefined when it is closed */
    template <int SSL>
    static void res_getConnection(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res && !us_socket_is_closed(SSL, (us_socket_t *) res)) {
            args.GetReturnValue().Set(HttpConnectionWrapper::getObject((PerContextData *) Local<External>::Cast(args.Data())->Value(), res));
        }
    }

    /* Returns the current write offset */
    template <int SSL>
    static void res_getWriteOffset(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            args.GetReturnValue().Set((double) res->getWriteOffset());
        }
    }

    /* Takes function of bool(int), returns this */
    template <int SSL>
    static void res_onWritable(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            if (notAFunction(args, 0)) {
                return;
            }
            /* Noexcept move keeps the 16 byte capture in MoveOnlyFunction's inline storage */
            NoexceptPersistent<Function> p(isolate, Local<Function>::Cast(args[0]));

            res->onWritable([p = std::move(p), isolate](size_t offset) -> bool {
                HandleScope hs(isolate);

                Local<Value> argv[] = {Number::New(isolate, offset)};

                /* We should check if this is really here! */
                MaybeLocal<Value> maybeBoolean = CallJS(isolate, Local<Function>::New(isolate, p.p), 1, argv);
                if (maybeBoolean.IsEmpty()) {
                    std::cerr << "Warning: uWS.HttpResponse.onWritable callback should return Boolean. See documentation for uWS.HttpResponse.onWritable and consult the user manual." << std::endl;
                    /* The default should be true, as it only adds a potential extra send, rather than erroneously avoid it */
                    return true;
                }

                return maybeBoolean.ToLocalChecked()->BooleanValue(isolate);
                /* How important is this return? */
            });

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes string or arraybuffer, returns this */
    template <int SSL>
    static void res_writeStatus(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            bool valid = false;
            if (!withAsciiString(args, args[0], [&](std::string_view status) {
                valid = isStatus(status);
                if (!valid) [[unlikely]] {
                    return;
                }
                assumeCorked();
                if (hasLineBreak(status)) [[unlikely]] {
                    res->writeStatus(withSpaces(status));
                } else {
                    res->writeStatus(status);
                }
            }, true)) {
                return;
            }
            /* Anything else would be no status line */
            if (!valid) [[unlikely]] {
                args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(args.GetIsolate(), "uWS.HttpResponse.writeStatus: the status must begin with a code from 100 to 999, as \"200 OK\".", NewStringType::kNormal).ToLocalChecked())));
                return;
            }

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes number, bool. An undefined length is none, so that a response without a body can still close */
    template <int SSL>
    static void res_endWithoutBody(const FunctionCallbackInfo<Value> &args) {
        /* Read first: a valueOf may end the response */
        std::optional<size_t> reportedContentLength;
        if (!args[0]->IsUndefined()) {
            uint64_t length;
            if (!toLength(args, args[0], length, "uWS.HttpResponse.endWithoutBody: the reported content length must be a whole number from 0 to 2^53 - 1.")) {
                return;
            }
            reportedContentLength = length;
        }
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            bool closeConnection = false;
            if (args.Length() >= 2) {
                closeConnection = args[1]->BooleanValue(args.GetIsolate());
            }

            invalidateResObject(args);
            assumeCorked();
            res->endWithoutBody(reportedContentLength, closeConnection);

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes string or arraybuffer, returns this */
    template <int PROTOCOL>
    static void res_end(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<PROTOCOL>(args);
        if (res) {
            bool closeConnection = args.Length() >= 2 && args[1]->BooleanValue(isolate);
            bool viewAllowed = false;
            if constexpr (PROTOCOL < 2) {
                viewAllowed = !closeConnection && !res->mayClose();
            }
            if (!withAsciiString(args, args[0], [&](std::string_view data) {
                invalidateResObject(args);
                assumeCorked();
                res->end(data, closeConnection);
            }, viewAllowed)) {
                return;
            }

            args.GetReturnValue().Set(args.This());
        }
    }

    /* The status and the header lines of respond(), writeHead() and writeInterim(), copied one after the
     * other into a buffer of the thread that grows to the largest head it was given: both are read before
     * anything is written, so that a value that is not text throws with nothing sent, and no view into the
     * V8 heap is held across a call into it */
    struct Head {
        std::vector<char> bytes = std::vector<char>(4096);
        size_t statusLength = 0;
        size_t linesLength = 0;
        bool hasStatus = false;

        static Head *ofThread() {
            static thread_local Head *cached = nullptr;
            if (!cached) {
                static thread_local Head head;
                cached = &head;
            }
            return cached;
        }

        /* Reads the status (args[0], unless that is something else) and the header lines (args[1]), "Name: value\r\n"
         * each; either may be undefined. False when one is not text, or the lines do not end a line: an exception is
         * thrown then */
        bool read(const FunctionCallbackInfo<Value> &args, bool withStatus = true) {
            Isolate *isolate = args.GetIsolate();
            hasStatus = withStatus && !args[0]->IsUndefined();
            statusLength = 0;
            linesLength = 0;
            const char *error = hasStatus ? append(isolate, args[0], 0, statusLength) : nullptr;
            if (!error && !args[1]->IsUndefined()) {
                error = append(isolate, args[1], statusLength, linesLength);
            }
            std::string_view lines = getLines();
            if (!error && lines.length() && (lines.length() < 2 || lines.substr(lines.length() - 2) != "\r\n")) {
                error = "Header lines must each end with \\r\\n.";
            }
            if (error) {
                args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, error, NewStringType::kNormal).ToLocalChecked())));
                return false;
            }
            /* The lines are the caller's to format; the status is checked, as writeStatus checks it: what is not
             * one would be no status line. CR, LF and NUL in its reason are written as spaces */
            if (hasStatus && !isStatus(getStatus())) {
                args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(isolate, "The status must begin with a code from 100 to 999, as \"200 OK\".", NewStringType::kNormal).ToLocalChecked())));
                return false;
            }
            if (hasStatus && hasLineBreak(getStatus())) [[unlikely]] {
                for (size_t i = 0; i < statusLength; i++) {
                    if (bytes[i] == '\r' || bytes[i] == '\n' || bytes[i] == '\0') {
                        bytes[i] = ' ';
                    }
                }
            }
            return true;
        }

        std::string_view getStatus() {
            return {bytes.data(), statusLength};
        }

        std::string_view getLines() {
            return {bytes.data() + statusLength, linesLength};
        }

        /* Adds the line "<name>: <value>\r\n" behind the lines read */
        void appendLine(std::string_view name, std::string_view value) {
            size_t end = statusLength + linesLength;
            size_t length = name.length() + 2 + value.length() + 2;
            if (end + length > bytes.size()) {
                bytes.resize(std::max(bytes.size() * 2, end + length));
            }
            char *line = bytes.data() + end;
            memcpy(line, name.data(), name.length());
            memcpy(line + name.length(), ": ", 2);
            memcpy(line + name.length() + 2, value.data(), value.length());
            memcpy(line + length - 2, "\r\n", 2);
            linesLength += length;
        }

        /* Makes the head read that of a 304: the lines stay, but for Content-Type, as there is no body */
        void setNotModified() {
            static constexpr std::string_view status = "304 Not Modified";
            if (status.length() + linesLength > bytes.size()) {
                bytes.resize(status.length() + linesLength);
            }
            memmove(bytes.data() + status.length(), bytes.data() + statusLength, linesLength);
            memcpy(bytes.data(), status.data(), status.length());
            statusLength = status.length();
            hasStatus = true;
            size_t start;
            while ((start = findLine(getLines(), "content-type:")) != std::string_view::npos) {
                size_t length = getLines().find("\r\n", start) + 2 - start;
                char *line = bytes.data() + statusLength + start;
                memmove(line, line + length, linesLength - start - length);
                linesLength -= length;
            }
        }

        /* Writes what read() read. When the connection is to close after the response it says so with
         * Connection: close, unless the lines have a Connection field already: uWS does not say it when the
         * request asked for the close, which is said then too, as Node.js does (RFC 9112 9.6) */
        template <class RES>
        void write(RES *res, bool closeConnection) {
            if (hasStatus) {
                res->writeStatus(getStatus());
            }
            res->writeHeaderLines(getLines());
            if (closeConnection || res->closesConnection()) {
                if (findLine(getLines(), "connection:") == std::string_view::npos) {
                    res->writeHeader("Connection", "close");
                }
                res->closeConnectionAfterResponse();
            }
        }

        /* Where the first line begins that begins with name, given in lower case with its colon, in any case; npos for none */
        static size_t findLine(std::string_view lines, std::string_view name) {
            for (size_t start = 0; start + name.length() <= lines.length();) {
                size_t i = 0;
                while (i < name.length() && (lines[start + i] | 0x20) == name[i]) {
                    i++;
                }
                if (i == name.length()) {
                    return start;
                }
                size_t end = lines.find("\r\n", start);
                if (end == std::string_view::npos) {
                    break;
                }
                start = end + 2;
            }
            return std::string_view::npos;
        }

    private:
        /* A string goes one byte per character, Latin-1, as the head of an HTTP/1.1 message is text (Node.js
         * writes it so); one with a character beyond Latin-1 is refused, never cut to the low bytes of its
         * characters (which could make a CR or LF). Bytes, as UTF-8, go as they are. Returns the error, or
         * nullptr */
        const char *append(Isolate *isolate, Local<Value> value, size_t offset, size_t &length) {
            const char *data = nullptr;
            if (value->IsString()) {
                Local<String> string = value.As<String>();
                if (!string->IsOneByte() && !string->ContainsOnlyOneByte()) {
                    return "A status or header lines passed as a String can only have characters up to U+00FF, one byte each: pass other text as bytes, by ArrayBuffer or ArrayBufferView.";
                }
                length = string->Length();
            } else if (value->IsArrayBufferView()) {
                Local<ArrayBufferView> view = value.As<ArrayBufferView>();
                length = view->ByteLength();
                data = (const char *) view->Buffer()->Data() + view->ByteOffset();
            } else if (value->IsArrayBuffer()) {
                length = value.As<ArrayBuffer>()->ByteLength();
                data = (const char *) value.As<ArrayBuffer>()->Data();
            } else {
                return "Status and header lines can only be passed by String, ArrayBuffer or ArrayBufferView.";
            }
            if (offset + length > bytes.size()) {
                bytes.resize(std::max(bytes.size() * 2, offset + length));
            }
            if (!data) {
            #if (V8_MAJOR_VERSION >= 13)
                value.As<String>()->WriteOneByteV2(isolate, 0, (uint32_t) length, (uint8_t *) bytes.data() + offset);
            #else
                value.As<String>()->WriteOneByte(isolate, (uint8_t *) bytes.data() + offset, 0, (int) length, String::NO_NULL_TERMINATION);
            #endif
            } else if (length) {
                memcpy(bytes.data() + offset, data, length);
            }
            return nullptr;
        }
    };

    /* Takes status, header lines, body and closeConnection; all but the status may be undefined, which
     * then is "200 OK", and no body is no body at all (no Content-Length either). Writes the whole response
     * corked, in one call. Returns this */
    template <int SSL>
    static void res_respond(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res || !head->read(args)) {
            return;
        }

        bool hasBody = !args[2]->IsUndefined();
        bool closeConnection = isTruthy(isolate, args[3]);
        if (!withAsciiString(args, args[2], [&](std::string_view body) {
            invalidateResObject(args);
            writeResponse<SSL>(res, head, hasBody, body, closeConnection);
        }, !closeConnection && !res->mayClose())) {
            return;
        }

        args.GetReturnValue().Set(args.This());
    }

    /* Whether an If-None-Match is for a tag, weak or not: "*", or a list, which is split at its commas without the spaces
     * around them, as Express does it */
    static bool isAsked(std::string_view noneMatch, std::string_view tag) {
        if (noneMatch == tag || noneMatch == "*") {
            return true;
        }
        auto strong = [](std::string_view text) { return text.starts_with("W/") ? text.substr(2) : text; };
        for (;;) {
            size_t comma = noneMatch.find(',');
            std::string_view item = noneMatch.substr(0, comma);
            while (item.starts_with(' ')) item.remove_prefix(1);
            while (item.ends_with(' ')) item.remove_suffix(1);
            if (item == tag || item == strong(tag) || strong(item) == tag) {
                return true;
            }
            if (comma == std::string_view::npos) {
                return false;
            }
            noneMatch.remove_prefix(comma + 1);
        }
    }

    /* Takes status, header lines, offset, length and closeConnection: respond() with that part of the bytes that
     * uWS.readFile() lends to its callback, which is running. Returns this */
    template <int SSL>
    static void res_respondWithLent(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res || !head->read(args)) {
            return;
        }
        if (!args[2]->IsNumber() || !args[3]->IsNumber()) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8Literal(isolate, "offset and length must be numbers"))));
            return;
        }
        std::string_view body = FileReader::getLent(args[2].As<Number>()->Value(), args[3].As<Number>()->Value());
        invalidateResObject(args);
        writeResponse<SSL>(res, head, true, body, args[4]->BooleanValue(isolate));
        args.GetReturnValue().Set(args.This());
    }

    /* What respond() and respondWithETag() write, corked: the head read, then the body, or none */
    template <int SSL>
    static void writeResponse(uWS::HttpResponse<SSL != 0> *res, Head *head, bool hasBody, std::string_view body, bool closeConnection) {
        res->cork([&]() {
            if (hasBody && !closeConnection && res->tryEndWhole(head->hasStatus ? head->getStatus() : uWS::HTTP_200_OK, head->getLines(), body)) {
                return;
            }
            head->write(res, closeConnection);
            if (hasBody) {
                res->end(body, closeConnection);
            } else {
                res->endWithoutBody(std::nullopt, closeConnection);
            }
        });
    }

    /* Writes the response of respondWithETag(), a 304 without the body when isAsked says so of the tag. Returns the tag, which
     * is in the room given for it, or nothing after throwing */
    template <int SSL, class F>
    static std::string_view respondTagged(const FunctionCallbackInfo<Value> &args, char (&room)[ENTITY_TAG_MAX], F &&isAsked) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res || !head->read(args)) {
            return {};
        }

        /* NativeString takes undefined for nothing, which is no body to tag */
        std::string_view tag;
        bool weak = isTruthy(isolate, args[3]), fast = isTruthy(isolate, args[5]);
        bool closeConnection = isTruthy(isolate, args[4]);
        withAsciiString(args, args[2]->IsUndefined() ? Local<Value>(Null(isolate)) : args[2], [&](std::string_view body) {
            tag = {room, entityTag(body, weak, fast, room)};
            head->appendLine("ETag", tag);
            bool isNotModified = isAsked(tag);
            if (isNotModified) {
                head->setNotModified();
            }
            invalidateResObject(args);
            writeResponse<SSL>(res, head, !isNotModified, body, closeConnection);
        }, !closeConnection && !res->mayClose());
        return tag;
    }

    /* Takes status, header lines, body, weak, closeConnection and fast: respond() with the ETag of the body, as
     * uWS.etag(body, weak, fast) makes it, as the last of the header lines. The body is read once, for the tag
     * and for the response. Returns the tag. With a seventh argument, the If-None-Match of the request, see below. If that is
     * true the tag is not returned: that is the layer of Express, which keeps a text and makes the tag of it again for the
     * few who ask */
    template <int SSL>
    static void res_respondWithETag(const FunctionCallbackInfo<Value> &args) {
        bool isLate = args[6]->IsTrue();
        if (!isLate && !args[6]->IsUndefined()) {
            return respondConditionally<SSL>(args);
        }
        char room[ENTITY_TAG_MAX];
        std::string_view tag = respondTagged<SSL>(args, room, [](std::string_view) { return false; });
        if (tag.length() && !isLate) {
            args.GetReturnValue().Set(tagString(args, tag));
        }
    }

    static Local<String> tagString(const FunctionCallbackInfo<Value> &args, std::string_view tag) {
        return String::NewFromOneByte(args.GetIsolate(), (const uint8_t *) tag.data(), NewStringType::kNormal, (int) tag.length()).ToLocalChecked();
    }

    /* The same with If-None-Match: a 304 without the body when that asks for the tag. The caller, who has that text, is told
     * so by what is returned: 1 if it is the tag, 2 if it is the tag without its W/, else the tag in an array. The first two
     * are what clients send, and cost no string */
    template <int SSL>
    static void respondConditionally(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        NativeString<true> given(isolate, args[6]);
        if (given.isInvalid(args)) {
            return;
        }
        std::string_view noneMatch = given.getString();
        bool isNotModified = false;
        char room[ENTITY_TAG_MAX];
        std::string_view tag = respondTagged<SSL>(args, room, [&](std::string_view tag) {
            return isNotModified = isAsked(noneMatch, tag);
        });
        if (!tag.length()) {
            return;
        }
        if (!isNotModified) {
            args.GetReturnValue().Set(tagString(args, tag));
        } else if (noneMatch == tag) {
            args.GetReturnValue().Set(1);
        } else if (tag.starts_with("W/") && noneMatch == tag.substr(2)) {
            args.GetReturnValue().Set(2);
        } else {
            Local<Value> asked = tagString(args, tag);
            args.GetReturnValue().Set(Array::New(isolate, &asked, 1));
        }
    }

    /* Takes the last of the body (may be undefined), trailers as header lines and closeConnection. Returns this */
    template <int SSL>
    static void res_endWithTrailers(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res || !head->read(args, false)) {
            return;
        }
        NativeString<true> data(isolate, args[0]);
        if (data.isInvalid(args)) {
            return;
        }
        bool closeConnection = args.Length() > 2 && args[2]->BooleanValue(isolate);

        invalidateResObject(args);
        assumeCorked();
        res->endWithTrailers(data.getString(), head->getLines(), closeConnection);

        args.GetReturnValue().Set(args.This());
    }

    /* Takes nothing, returns this */
    template <int SSL>
    static void res_endShort(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            invalidateResObject(args);
            assumeCorked();
            res->endShort();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes status and header lines, as respond() does, then path, offset, length, closeConnection and a callback.
     * Returns whether the file is sent as the body. When it cannot be, or when this throws, nothing is written */
    template <int SSL>
    static void res_respondWithFile(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        /* Read first: a valueOf may end the response */
        uint64_t offset, length;
        if (!toLength(args, args[3], offset, "uWS.HttpResponse.respondWithFile: the offset must be a whole number from 0 to 2^53 - 1.")
            || !toLength(args, args[4], length, "uWS.HttpResponse.respondWithFile: the length must be a whole number from 0 to 2^53 - 1.")
            || notAFunction(args, 6)) {
            return;
        }
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res || !head->read(args)) {
            return;
        }
        if (us_socket_is_closed(SSL, (us_socket_t *) res) || !res->canSendFile()) {
            args.GetReturnValue().Set(false);
            return;
        }
        int fd = FileSender::open(isolate, args[2], offset + length);
        if (fd < 0) {
            return;
        }
        res->cork([&]() {
            head->write(res, args[5]->BooleanValue(isolate));
            res->sendFile(fd, offset, length, FileSender::onEnd(isolate, args.This(), args[6].As<Function>()));
        });
        args.GetReturnValue().Set(true);
    }

    /* Takes status, header lines and closeConnection; the status and the lines may be undefined. Writes
     * the head of a response whose body follows: with closeConnection, what ends it then closes the
     * connection. Returns this */
    template <int SSL>
    static void res_writeHead(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res || !head->read(args)) {
            return;
        }
        assumeCorked();
        head->write(res, args.Length() > 2 && args[2]->BooleanValue(args.GetIsolate()));
        args.GetReturnValue().Set(args.This());
    }

    /* Takes status, header lines, closeConnection, whether the body ends with the last part, a Uint8Array or undefined, and
     * the parts, each an argument: text or bytes, or where its bytes are in that array, as start * 2^14 + length.
     * writeHead(), unless status and lines are undefined, a write() of each part, and end() with the last if the body ends
     * with it, corked in one call. Returns true for success, false for backpressure */
    template <int SSL>
    static void res_writeParts(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res || !head->read(args)) {
            return;
        }

        bool ok = true;
        auto write = [&]() {
            if (!args[0]->IsUndefined() || !args[1]->IsUndefined()) {
                head->write(res, args[2]->BooleanValue(isolate));
            }
            int last = args[3]->BooleanValue(isolate) ? args.Length() - 1 : args.Length();
            std::string_view bytes;
            if (args[4]->IsUint8Array()) {
                Local<Uint8Array> array = args[4].As<Uint8Array>();
                bytes = {(const char *) array->Buffer()->Data() + array->ByteOffset(), array->ByteLength()};
            }
            for (int i = 5; i < args.Length(); i++) {
                if (args[i]->IsUint32()) {
                    uint32_t place = args[i].As<Uint32>()->Value();
                    ok = res->write(bytes.substr(std::min<size_t>(place >> 14, bytes.length()), place & 0x3fff));
                    continue;
                }
                NativeString<true> part(isolate, args[i]);
                if (part.isInvalid(args)) {
                    return;
                }
                if (i < last) {
                    ok = res->write(part.getString());
                } else {
                    invalidateResObject(args);
                    res->end(part.getString());
                }
            }
        };
        /* A reference, which cork() keeps without an allocation */
        res->cork(std::ref(write));
        args.GetReturnValue().Set(ok);
    }

    /* Takes status and header lines (may be undefined). Writes an interim response (1xx) ahead of the
     * response. Returns this */
    template <int SSL>
    static void res_writeInterim(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL>(args);
        Head *head = Head::ofThread();
        if (!res) {
            return;
        }
        if (args[0]->IsUndefined()) {
            Isolate *isolate = args.GetIsolate();
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "An interim response needs a status, as \"103 Early Hints\".", NewStringType::kNormal).ToLocalChecked())));
            return;
        }
        if (!head->read(args)) {
            return;
        }
        /* 101 ends HTTP on the connection: it is upgrade()'s */
        if (head->getStatus()[0] != '1' || head->getStatus().substr(0, 3) == "101") {
            Isolate *isolate = args.GetIsolate();
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(isolate, "An interim response needs a status from 100 to 199 other than 101, as \"103 Early Hints\".", NewStringType::kNormal).ToLocalChecked())));
            return;
        }
        assumeCorked();
        res->writeInterim(head->getStatus(), head->getLines());
        args.GetReturnValue().Set(args.This());
    }

    /* Takes nothing, returns this */
    template <int SSL>
    static void res_omitDate(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            res->omitDate();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes whole seconds, returns this */
    template <int SSL>
    static void res_setStall(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            if (!args[0]->IsInt32() || args[0].As<Int32>()->Value() < 0) {
                args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(isolate, "setStall takes a whole number of seconds, from 0 to 2^31 - 1.", NewStringType::kNormal).ToLocalChecked())));
                return;
            }
            res->setStall((unsigned int) args[0].As<Int32>()->Value());
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes nothing, returns this */
    template <int SSL>
    static void res_omitKeepAlive(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            res->omitKeepAlive();
            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes data and optionally totalLength, returns true for success, false for backpressure */
    template <int PROTOCOL>
    static void res_tryEnd(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        /* None (undefined, as when left out) is 0: this chunk is all of the body. Read first: a valueOf
         * may end the response, or change the buffer of the data */
        uint64_t totalSize = 0;
        if (!args[1]->IsUndefined() && !toLength(args, args[1], totalSize, "uWS.HttpResponse.tryEnd: the total size must be a whole number from 0 to 2^53 - 1.")) {
            return;
        }
        auto *res = getHttpResponse<PROTOCOL>(args);
        if (res) {
            NativeString<true> data(args.GetIsolate(), args[0]);
            if (data.isInvalid(args)) {
                return;
            }

            assumeCorked();
            auto [ok, hasResponded] = res->tryEnd(data.getString(), totalSize);

            /* Invalidate this object if we responded completely */
            if (hasResponded) {
                invalidateResObject(args);
            }

            /* This is a quick fix, it will need updating in µWS later on */
            Local<Value> elems[] = {Boolean::New(isolate, ok), Boolean::New(isolate, hasResponded)};
            args.GetReturnValue().Set(Array::New(isolate, elems, 2));
        }
    }

    /* Takes data, returns true for success, false for backpressure */
    template <int PROTOCOL>
    static void res_write(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<PROTOCOL>(args);
        if (res) {
            NativeString<true> data(args.GetIsolate(), args[0]);
            if (data.isInvalid(args)) {
                return;
            }
            assumeCorked();
            bool ok = res->write(data.getString());

            args.GetReturnValue().Set(ok);
        }
    }

    /* Begins chunked encoding mode and flushes headers immediately. Takes nothing, returns this */
    template <int SSL>
    static void res_beginWrite(const FunctionCallbackInfo<Value> &args) {
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            /* We assume the user has called cork() or we are inside an implicit corked handler context */
            assumeCorked();
            res->beginWrite();

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Writes the header of writeHeader() from where V8 holds its two strings: a name of at most 64 characters that is a token,
     * and a value of ASCII without a line break, as nearly all are. Returns false, with nothing written, for any other */
    template <class RES>
    static V8_INLINE bool writeAsciiHeader(RES *res, const FunctionCallbackInfo<Value> &args) {
#if (V8_MAJOR_VERSION >= 13)
        if (!args[0]->IsString() || !args[1]->IsString()) {
            return false;
        }
        /* Copied, as making the view of the value may move the name */
        char name[64];
        size_t nameLength;
        {
            String::ValueView view(args.GetIsolate(), Local<String>::Cast(args[0]));
            nameLength = view.length();
            if (!view.is_one_byte() || nameLength > sizeof(name)) {
                return false;
            }
            memcpy(name, view.data8(), nameLength);
        }
        String::ValueView view(args.GetIsolate(), Local<String>::Cast(args[1]));
        if (!view.is_one_byte()) {
            return false;
        }
        std::string_view value((const char *) view.data8(), view.length());
        if (!isToken({name, nameLength}) || !isAscii(value.data(), value.length()) || hasLineBreak(value)) {
            return false;
        }
        assumeCorked();
        res->writeHeader({name, nameLength}, value);
        return true;
#else
        return false;
#endif
    }

    /* Takes key, value. Returns this */
    template <int PROTOCOL>
    static void res_writeHeader(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<PROTOCOL>(args);
        if (res) {
            if (writeAsciiHeader(res, args)) {
                args.GetReturnValue().Set(args.This());
                return;
            }
            NativeString<true> header(isolate, args[0]);
            if (header.isInvalid(args)) {
                return;
            }
            NativeString<true> value(isolate, args[1]);
            if (value.isInvalid(args)) {
                return;
            }
            assumeCorked();
            if (!isToken(header.getString())) [[unlikely]] {
                static thread_local bool warned = false;
                if (!warned) {
                    warned = true;
                    std::cerr << "Warning: uWS.HttpResponse.writeHeader leaves out a header whose name is not a token (RFC 9110 5.1)." << std::endl;
                }
            } else if (hasLineBreak(value.getString())) [[unlikely]] {
                res->writeHeader(header.getString(), withSpaces(value.getString()));
            } else {
                res->writeHeader(header.getString(), value.getString());
            }

            args.GetReturnValue().Set(args.This());
        }
    }

    /* Takes function, returns this */
    template <int SSL>
    static void res_cork(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *res = getHttpResponse<SSL>(args);
        if (res) {
            if (notAFunction(args, 0)) {
                return;
            }

            res->cork([cb = Local<Function>::Cast(args[0]), isolate]() {
                insideCorkCallback++;
                /* This one is called from JS so we don't need CallJS */
                Local<Context> context = isolate->GetCurrentContext();
                cb->Call(context, context->Global(), 0, nullptr).IsEmpty();
                insideCorkCallback--;
            });

            args.GetReturnValue().Set(args.This());
        }
    }

    /* The contexts the upgrade handlers of ws() were given, per kind (0 TCP, 1 TLS): upgrade() takes no other,
     * as any other pointer would be taken for one */
    static std::unordered_set<void *> &upgradeContexts(int ssl) {
        static thread_local std::unordered_set<void *> contexts[2];
        return contexts[ssl];
    }

    /* The user data of upgrade() as the WebSocket gets it, copied first onto a plain object: its own enumerable
     * properties and its symbols, which the open handler copies onto the WebSocket. Its getters run here, where
     * one that throws (or ends the response) leaves nothing done. What is not an object has none */
    static MaybeLocal<Object> copyUserData(Isolate *isolate, Local<Value> value) {
        Local<Context> context = isolate->GetCurrentContext();
        Local<Object> copy = Object::New(isolate);
        if (!value->IsObject()) {
            return copy;
        }
        Local<Object> userData = value.As<Object>();
        for (PropertyFilter filter : {static_cast<PropertyFilter>(ONLY_ENUMERABLE | SKIP_SYMBOLS), static_cast<PropertyFilter>(SKIP_STRINGS)}) {
            Local<Array> keys;
            if (!userData->GetOwnPropertyNames(context, filter, KeyConversionMode::kConvertToString).ToLocal(&keys)) {
                return {};
            }
            for (uint32_t i = 0; i < keys->Length(); i++) {
                Local<Value> key, property;
                if (!keys->Get(context, i).ToLocal(&key) || !userData->Get(context, key).ToLocal(&property)
                    || copy->CreateDataProperty(context, key.As<Name>(), property).IsNothing()) {
                    return {};
                }
            }
        }
        return copy;
    }

    /* Takes UserData, secKey, secProtocol, secExtensions, context. Returns nothing */
    template <int SSL>
    static void res_upgrade(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        Local<Object> userDataCopy;
        if (args.Length() >= 5 && !copyUserData(isolate, args[0]).ToLocal(&userDataCopy)) {
            return;
        }
        auto *res = getHttpResponse<SSL, OPEN>(args);
        if (res) {
            /* We require exactly 5 arguments */
            if (missingArguments(5, args)) {
                return;
            }

            NativeString secWebSocketKey(args.GetIsolate(), args[1]);
            if (secWebSocketKey.isInvalid(args)) {
                return;
            }
            /* The answer to it is made of its 24 bytes */
            if (secWebSocketKey.getString().length() != 24) {
                args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.HttpResponse.upgrade: the key must be the Sec-WebSocket-Key header of the request, 24 characters.", NewStringType::kNormal).ToLocalChecked())));
                return;
            }

            NativeString secWebSocketProtocol(args.GetIsolate(), args[2]);
            if (secWebSocketProtocol.isInvalid(args)) {
                return;
            }

            NativeString secWebSocketExtensions(args.GetIsolate(), args[3]);
            if (secWebSocketExtensions.isInvalid(args)) {
                return;
            }

            if (!args[4]->IsExternal() || !upgradeContexts(SSL).count(args[4].As<External>()->Value())) {
                args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.HttpResponse.upgrade: the context must be the one the upgrade handler of uWS.App.ws was given.", NewStringType::kNormal).ToLocalChecked())));
                return;
            }
            auto *context = (struct us_socket_context_t *) Local<External>::Cast(args[4])->Value();

            invalidateResObject(args);
            /* The socket moves: req.onData() must not find it where it was */
            void *&current = ((PerContextData *) Local<External>::Cast(args.Data())->Value())->resTemplatePointer[SSL];
            if (current == res) {
                current = nullptr;
            }

            /* This releases on return */
            NoexceptPersistent<Object> userData;
            userData.Reset(isolate, userDataCopy);

            /* The protocol is written in the head, as writeHeader writes a value */
            std::string spacedProtocol;
            std::string_view protocol = secWebSocketProtocol.getString();
            if (hasLineBreak(protocol)) [[unlikely]] {
                spacedProtocol = withSpaces(protocol);
                protocol = spacedProtocol;
            }

            /* Immediately calls open handler */
            assumeCorked();
            HttpConnectionWrapper::leave(res, [&]() {
                res->template upgrade<PerSocketData>({
                    std::move(userData)
                }, secWebSocketKey.getString(), protocol,
                    secWebSocketExtensions.getString(), context);
            });

            /* Nothing is returned */
        }
    }

    /* Takes the behavior of the raw socket. Returns nothing */
    template <int SSL>
    static void res_upgradeRaw(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();
        /* First: a getter of the behavior may end the response */
        Local<Object> rawSocketObject;
        if (!RawSocketWrapper::create(isolate, perContextData->rawTemplate[SSL].Get(isolate), args[0], "uWS.HttpResponse.upgradeRaw").ToLocal(&rawSocketObject)) {
            return;
        }
        auto *res = getHttpResponse<SSL, CONNECTION>(args);
        if (res) {
            if (!getInternalPointer(args.This()) || !res->canUpgradeRaw()) {
                args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::Error(String::NewFromUtf8(isolate, "uWS.HttpResponse.upgradeRaw must be called before anything of a response is written, while its connection is open.", NewStringType::kNormal).ToLocalChecked())));
                return;
            }
            /* It may call the open handler right away */
            invalidateResObject(args);
            /* The socket moves: req.onData() must not find it where it was */
            void *&current = perContextData->resTemplatePointer[SSL];
            if (current == res) {
                current = nullptr;
            }
            HttpConnectionWrapper::leave(res, [&]() {
                res->upgradeRaw(new NoexceptPersistent<Object>(isolate, rawSocketObject));
            });
        }
    }

    /* 0 = TCP, 1 = TLS, 2 = QUIC, 3 = CACHE */
    template <int SSL>
    static Local<Object> init(Isolate *isolate, Local<External> perContextData) {
        Local<FunctionTemplate> resTemplateLocal = FunctionTemplate::New(isolate);
        if (SSL == 1) {
            resTemplateLocal->SetClassName(String::NewFromUtf8(isolate, "uWS.SSLHttpResponse", NewStringType::kNormal).ToLocalChecked());
        } else if (SSL == 0) {
            resTemplateLocal->SetClassName(String::NewFromUtf8(isolate, "uWS.HttpResponse", NewStringType::kNormal).ToLocalChecked());
        } else if (SSL == 2) {
            resTemplateLocal->SetClassName(String::NewFromUtf8(isolate, "uWS.Http3Response", NewStringType::kNormal).ToLocalChecked());
        } else if (SSL == 3) {
            resTemplateLocal->SetClassName(String::NewFromUtf8(isolate, "uWS.HttpCacheResponse", NewStringType::kNormal).ToLocalChecked());
        }
        /* Field 0 is the native pointer, field 1 holds the onAborted callback, for field 2 see RES_CONNECTION */
        resTemplateLocal->InstanceTemplate()->SetInternalFieldCount(3);
        /* Called on what is not a res of this kind (a method taken off its object), a method throws a TypeError */
        Local<Signature> signature = Signature::New(isolate, resTemplateLocal);

        /* Register our functions (the most common go here) */
        resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "end", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_end<SSL>, Local<Value>(), signature));
        resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "onAborted", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_onAborted<SSL>, Local<Value>(), signature));
        resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "tellAborted", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_onAborted<SSL, true>, Local<Value>(), signature));
        if constexpr (SSL != 2) {
            resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "cork", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_cork<SSL>, Local<Value>(), signature));
        }

        resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "writeStatus", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_writeStatus<SSL>, Local<Value>(), signature));
        resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "writeHeader", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_writeHeader<SSL>, Local<Value>(), signature));
        resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "close", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_close<SSL>, Local<Value>(), signature));
        if constexpr (SSL != 3) {
            resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "endWithoutBody", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_endWithoutBody<SSL>, Local<Value>(), signature));
            resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "tryEnd", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_tryEnd<SSL>, Local<Value>(), signature));
            resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "write", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_write<SSL>, Local<Value>(), signature));
            resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "onWritable", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_onWritable<SSL>, Local<Value>(), signature));
            resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "onData", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_onData<SSL>, Local<Value>(), signature));
            
            /* QUIC has a lot of functions unimplemented */
            if constexpr (SSL != 2) {
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "respond", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_respond<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "respondWithLent", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_respondWithLent<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "respondWithETag", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_respondWithETag<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "endWithTrailers", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_endWithTrailers<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "endShort", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_endShort<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "respondWithFile", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_respondWithFile<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "writeHead", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_writeHead<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "writeParts", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_writeParts<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "writeInterim", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_writeInterim<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "omitDate", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_omitDate<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "setStall", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_setStall<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "omitKeepAlive", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_omitKeepAlive<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "onDataV2", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_onDataV2<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "collectBody", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_collectBody<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "_readForm", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_readForm<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getWriteOffset", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getWriteOffset<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "beginWrite", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_beginWrite<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getRemoteAddress", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getRemoteAddress<SSL>, Local<Value>(), signature));
                //resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "cork", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_cork<SSL>));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "collect", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_cork<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "upgrade", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_upgrade<SSL>, perContextData, signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "upgradeRaw", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_upgradeRaw<SSL>, perContextData, signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getRemoteAddressAsText", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getRemoteAddressAsText<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getRemotePort", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getRemotePort<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getProxiedRemoteAddress", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getProxiedRemoteAddress<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getProxiedRemoteAddressAsText", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getProxiedRemoteAddressAsText<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getProxiedRemotePort", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getProxiedRemotePort<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getConnection", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getConnection<SSL>, perContextData, signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "pause", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_pause<SSL>, Local<Value>(), signature));
                resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "resume", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_resume<SSL>, Local<Value>(), signature));
            }
        }

        if constexpr (SSL == 1) {
            resTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getX509Certificate", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, res_getX509Certificate<SSL>, Local<Value>(), signature));
        }
        
        /* Create our template */
        Local<Object> resObjectLocal = resTemplateLocal->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
        setInternalPointer(resObjectLocal, nullptr, HttpConnectionWrapper::RES_CONNECTION);

        return resObjectLocal;
    }
};
