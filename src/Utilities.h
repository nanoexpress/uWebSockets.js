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

#ifndef ADDON_UTILITIES_H
#define ADDON_UTILITIES_H

#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <bit>
#include <map>
#include <memory>
#include <string>
#include <vector>
#include <v8.h>
using namespace v8;

/* NativeString encodes strings itself where its vector code is written (x86-64, unless UWS_NO_SIMD turns
 * it off); elsewhere V8 encodes them */
#if (defined(__SSE2__) || defined(_M_X64)) && !defined(UWS_NO_SIMD)
#define NATIVE_STRING_ENCODER
#include <immintrin.h>
#endif

/* Getting internal pointer is different in recent V8 versions.
 * Static inline: an external function of a shared object may be interposed, so it is called through
 * the PLT and never inlined, while V8's own accessor is a few inline loads */
#if (V8_MAJOR_VERSION == 14)
    static inline void *getInternalPointer(const Local<Object> &holder, int field = 0) {
        return holder->GetAlignedPointerFromInternalField(field, 0);
    }

    static inline void setInternalPointer(const Local<Object> &holder, void *value, int field = 0) {
        holder->SetAlignedPointerInInternalField(field, value, 0);
    }
#else
    static inline void *getInternalPointer(const Local<Object> &holder, int field = 0) {
        return holder->GetAlignedPointerFromInternalField(field);
    }

    static inline void setInternalPointer(const Local<Object> &holder, void *value, int field = 0) {
        holder->SetAlignedPointerInInternalField(field, value);
    }
#endif

/* Unfortunately we _have_ to depend on Node.js crap */
#include <node.h>

MaybeLocal<Value> CallJS(Isolate *isolate, Local<Function> f, int argc, Local<Value> *argv) {
    extern int calledIntoJS;
    extern thread_local int insideCorkCallback;
    /* All calls we do into JS are properly corked, except for res.cork, where we increase the counter explicitly */
    insideCorkCallback++;
    /* Slow path */
    auto ret = node::MakeCallback(isolate, isolate->GetCurrentContext()->Global(), f, argc, argv, {0, 0});
    insideCorkCallback--;
    return ret;
}

/* Runs what process.nextTick and promises have queued, as returning from CallJS does */
static inline void RunPendingTicks(Isolate *isolate) {
    HandleScope hs(isolate);
    node::CallbackScope scope(isolate, isolate->GetCurrentContext()->Global(), {0, 0});
}

/* Whether Node.js has stopped calling into JS on this thread: after worker.terminate(), and after process.exit() or an
 * uncaught exception in a worker thread. Node.js has no function that tells it, but inside a callback scope
 * MakeCallback returns nothing, and calls nothing, when it may not call. Not for the path of a request: it costs a
 * function and a scope */
static inline bool cannotCallJS(Isolate *isolate) {
    HandleScope hs(isolate);
    Local<Context> context = isolate->GetCurrentContext();
    Local<Function> nothing;
    if (!Function::New(context, [](const FunctionCallbackInfo<Value> &) {}).ToLocal(&nothing)) {
        return true;
    }
    node::CallbackScope scope(isolate, context->Global(), {0, 0});
    return node::MakeCallback(isolate, context->Global(), nothing, 0, nullptr, {0, 0}).IsEmpty();
}

Local<v8::ArrayBuffer> ArrayBuffer_New(Isolate *isolate, void *data, size_t length) {
    std::unique_ptr<BackingStore> backingStore = ArrayBuffer::NewBackingStore(data, length, [](void* data, size_t length, void* deleter_data) {}, nullptr);
    return ArrayBuffer::New(isolate, std::shared_ptr<BackingStore>(backingStore.release()));
}

/* The copy overwrites all of it, so no zeroing first; and Data() of the buffer itself, not of a
 * shared_ptr to its backing store made and dropped for it */
Local<v8::ArrayBuffer> ArrayBuffer_NewCopy(Isolate *isolate, void *data, size_t length) {
#if (V8_MAJOR_VERSION >= 13)
    Local<ArrayBuffer> ab = ArrayBuffer::New(isolate, length, BackingStoreInitializationMode::kUninitialized);
#else
    Local<ArrayBuffer> ab = ArrayBuffer::New(isolate, length);
#endif
    if (length) {
        memcpy(ab->Data(), data, length);
    }
    return ab;
}

/* v8::Global's move constructor is not noexcept, so a lambda capturing one fails
 * MoveOnlyFunction's small-object test and heap-allocates. The underlying move is
 * a pointer swap and cannot throw, this wrapper only restores the noexcept */
template <class T>
struct NoexceptPersistent {
    Global<T> p;

    NoexceptPersistent() : p() {}
    NoexceptPersistent(Isolate *isolate, const Local<T> &v) : p(isolate, v) {}
    NoexceptPersistent(NoexceptPersistent &&other) noexcept : p(std::move(other.p)) {}

    NoexceptPersistent& operator=(NoexceptPersistent &&other) noexcept {
        if (this != &other) {
            p = std::move(other.p);
        }
        return *this;
    }

    NoexceptPersistent(const NoexceptPersistent &) = delete;
    NoexceptPersistent &operator=(const NoexceptPersistent &) = delete;

    bool IsEmpty() const { return p.IsEmpty(); }
    void Reset() { p.Reset(); }
    void Reset(Isolate *isolate, const Local<T> &v) { p.Reset(isolate, v); }
    Local<T> Get(Isolate *isolate) const { return p.Get(isolate); }

    operator const Global<T>&() const { return p; }
    operator Global<T>&() { return p; }

    template <typename S>
    bool operator==(const Local<S> &other) const { return p == other; }

    template <typename S>
    bool operator!=(const Local<S> &other) const { return p != other; }
};
static_assert(std::is_nothrow_move_constructible<NoexceptPersistent<Function>>::value, "NoexceptPersistent must be nothrow movable");

struct PerSocketData {
    NoexceptPersistent<Object> socketPf;
};

struct PerContextData {
    Isolate *isolate;
    NoexceptPersistent<Object> reqTemplate[3]; // 0 = non-SSL, 1 = SSL, 2 = Http3
    NoexceptPersistent<Object> resTemplate[4]; // 0 = non-SSL, 1 = SSL, 2 = Http3
    NoexceptPersistent<Object> bodyTemplate[2]; // 0 = non-SSL, 1 = SSL
    NoexceptPersistent<Object> wsTemplate[2];
    NoexceptPersistent<Object> rawTemplate[2]; // 0 = non-SSL, 1 = SSL
    NoexceptPersistent<Object> connectionTemplate[2]; // 0 = non-SSL, 1 = SSL
    /* The internal pointer the template object above has now, which its clones start with. Only compared,
     * but for the one of res while a route handler runs: that is the response of its request, which
     * req.onData() has from here, also when the response is sent. Null where the request has none */
    void *reqTemplatePointer[3] = {};
    void *resTemplatePointer[4] = {};

    /* Looked up once and not per request: the global object every handler is called on, and where
     * this thread counts the cork callbacks it is inside. That is a thread-local, and in an addon
     * the address of one costs a call into the dynamic linker */
    NoexceptPersistent<Object> global;
    int *insideCork = nullptr;

    /* Set while a handler runs that is told that all of a body is here, and gets no part of it */
    bool tellsOfBody = false;

    /* What a handler that yielded leaves for the next handler of the same request: its res and req
     * objects, so that what it put on them is still there. The three pointers only tell the request
     * apart, they are never dereferenced. Nothing is handed over while res is null.
     * The objects sit in internal fields 0 and 1 of holder: writing a field in place costs a
     * fraction of the two global handles it would otherwise take to make and drop per handler.
     * Field 2 is for use(): the abort handler res had before the use() handler being called,
     * field 3 the string of keptHeaders */
    struct Yielded {
        void *res = nullptr;
        void *req = nullptr;
        const char *url = nullptr;
        NoexceptPersistent<Object> holder;
        /* holder still refers to objects: the loop post handler lets go of them */
        bool holds = false;
    } yielded;

    /* The string that expressHeaders() made of the headers of a request, for those behind it in the same read: whoever
     * sends several at once gives them the same headers. The string sits in field 3 of holder above and goes with it, so
     * nothing is kept past the loop iteration. req only tells the read apart, as a handler can start another one */
    struct KeptHeaders {
        static constexpr size_t MAX_COUNT = 32;
        void *req = nullptr;
        uint64_t capitals[MAX_COUNT];
        bool declaresBody;
    } keptHeaders;

    /* A use() handler, and one of a request that others follow in the same read, is called without MakeCallback, which
     * leaves what it queued with process.nextTick waiting. The loop post handler runs that, once for all the requests of the
     * loop iteration */
    bool ticksPending = false;

    /* Set while a use() handler runs: the router goes on routing the request when it returns, and
     * cannot have its routes changed under it */
    bool insideUseHandler = false;

    /* The use() handlers of one pattern: the router has a single handler for them, which enters JS
     * once however many they are. The function, or an array of them once there are more */
    struct UseChain {
        NoexceptPersistent<Value> handlers;
        bool many = false;
    };
    /* By router (an app has one per server name) and pattern */
    std::map<void *, std::map<std::string, UseChain>> useChains;
    /* function (res, req, handlers): calls the handlers of a UseChain in turn, until one of them
     * keeps the request. Made when the first pattern gets a second handler */
    NoexceptPersistent<Function> useRunner;

    /* We hold all apps until free */
    std::vector<std::unique_ptr<uWS::App>> apps;
    std::vector<std::unique_ptr<uWS::SSLApp>> sslApps;

    /* Of uWS.connect, made by the first call */
    std::unique_ptr<uWS::RawClient> rawClient;
    /* A RespConnection::Environment */
    std::shared_ptr<void> respEnvironment;
};

template <class APP>
static constexpr int getAppTypeIndex() {
    /* Returns 1 for SSLApp and 0 for App */
    //return std::is_same<APP, uWS::SSLApp>::value;

    /* Returns 2 for H3App */

    if constexpr (std::is_same<APP, uWS::App>::value) {
        return 0;
    } else if constexpr (std::is_same<APP, uWS::SSLApp>::value) {
        return 1;
    } else if constexpr (std::is_same<APP, uWS::H3App>::value) {
        return 2;
    } else {
        // why does this fail?
        //static_assert(false);
    }
}

static inline bool missingArguments(int length, const FunctionCallbackInfo<Value> &args) {
    if (args.Length() < length) {
        std::string message = "Function requires at least ";
        message += std::to_string(length);
        message += " arguments.";
        args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::Error(String::NewFromUtf8(args.GetIsolate(), message.c_str(), NewStringType::kNormal).ToLocalChecked())));
        return true;
    }
    return false;
}

/* A length, an offset or a count: a number, or what converts to one, that is whole and from 0 to 2^53 - 1.
 * Anything else throws a RangeError; what does not convert (a BigInt, a Symbol) throws its TypeError.
 * Returns false when it threw */
static inline bool toLength(const FunctionCallbackInfo<Value> &args, Local<Value> value, uint64_t &length, const char *message) {
    double number;
    if (!value->NumberValue(args.GetIsolate()->GetCurrentContext()).To(&number)) {
        return false;
    }
    if (!(number >= 0 && number <= 9007199254740991.0 && number == (double) (uint64_t) number)) {
        args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::RangeError(String::NewFromUtf8(args.GetIsolate(), message, NewStringType::kNormal).ToLocalChecked())));
        return false;
    }
    length = (uint64_t) number;
    return true;
}

/* A callback that is not a function would be called as one later, where nothing can catch what that throws
 * (or, for a number, where the process crashes): it is refused when it is passed. Throws and returns true */
static inline bool notAFunction(const FunctionCallbackInfo<Value> &args, int index) {
    if (args[index]->IsFunction()) {
        return false;
    }
    args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(args.GetIsolate(), "Passed callback is not a valid function.", NewStringType::kNormal).ToLocalChecked())));
    return true;
}

/* [name, value, ...] of header or trailer fields, as they came */
static inline Local<Array> fieldsArray(Isolate *isolate, const std::vector<std::pair<std::string_view, std::string_view>> &fields) {
    std::vector<Local<Value>> elements;
    for (auto [name, value] : fields) {
        for (std::string_view text : {name, value}) {
            elements.push_back(String::NewFromOneByte(isolate, (const uint8_t *) text.data(), NewStringType::kNormal, (int) text.length()).ToLocalChecked());
        }
    }
    return Array::New(isolate, elements.data(), elements.size());
}

struct Callback {
    bool invalid = false;
    NoexceptPersistent<Function> f;
    Callback(Isolate *isolate, const Local<Value> &value) {

        if (!value->IsFunction()) {
            invalid = true;
            return;
        }

        f.Reset(isolate, Local<Function>::Cast(value));
    }

    bool isInvalid(const FunctionCallbackInfo<Value> &args) {
        if (invalid) {
            args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(args.GetIsolate(), "Passed callback is not a valid function.", NewStringType::kNormal).ToLocalChecked())));
        }
        return invalid;
    }

    NoexceptPersistent<Function> &&getFunction() {
        return std::move(f);
    }
};

template <bool AllowStringView = false>
class NativeString {
    char *data;
    size_t length;
    bool invalid = false;

    // State shared by all NativeString instances on this thread, in one thread-local read once per
    // string: in an addon every thread-local access is a call into the dynamic linker
    struct Pool {
        std::vector<char> buffer = std::vector<char>(128 * 1024);
        size_t offset = 0;
        int refCount = 0;
    };
    // Reached through a plain pointer: a thread-local with a constructor costs a call to its init
    // function on every access, the trivial pointer only the TLS lookup
    static Pool *threadPool() {
        static thread_local Pool *cached = nullptr;
        if (!cached) {
            static thread_local Pool pool;
            cached = &pool;
        }
        return cached;
    }
    // Only a string uses the pool, binary data never reads it. Null also tells the destructor there
    // is nothing to free
    Pool *pool = nullptr;

    char* alloc(size_t size) {
        // Ensure size is a multiple of 8
        size = (size + 7) & ~7;

        // Fallback for allocations larger than the remaining pool space, or that reach its end:
        // on a full pool 0 bytes would get the end pointer, and free() would pass it to ::free
        if (pool->offset + size >= pool->buffer.size()) {
            // Mark for external cleanup if using instance-based logic
            // (Note: In a pure static alloc, you'd need a way to track this)
            return (char*)std::malloc(size);
        }

        char* ptr = pool->buffer.data() + pool->offset;
        pool->offset += size;
        return ptr;
    }

    // Provided for completeness, though the "pool" doesn't actually free individual slices
    void free(char* ptr) {
        if (ptr < pool->buffer.data() || ptr >= pool->buffer.data() + pool->buffer.size()) {
            ::free(ptr);
        }
    }

#ifdef NATIVE_STRING_ENCODER
    /* UTF-8 as V8 writes it with kReplaceInvalidUtf8: Latin-1 bytes from 0x80 take 2 bytes, a
     * surrogate pair 4 and a lone surrogate the 3 bytes of U+FFFD. Runs of ASCII are copied
     * a vector at a time (V8 goes through two-byte strings one character at a time); the rest is
     * written per character, up to 2 bytes per Latin-1 unit and 3 per two-byte unit */

    /* Copy the leading ASCII units and return how many, exactly: the caller goes on from the first
     * other unit, so a lone non-ASCII character costs about one vector step, not a block of
     * per-character work. Vectors are stored before they are tested: what follows the run is
     * overwritten later, and the output bound of 2 or 3 bytes per unit leaves room for it.
     * For one-byte strings the position comes from the vector's mask; for two-byte strings the scalar
     * loop at the end finds it (measured faster than packing the two halves' masks) */
    static size_t asciiRun(const uint8_t *src, size_t n, char *dst) {
        size_t i = 0;
    #if defined(__AVX2__)
        for (; i + 32 <= n; i += 32) {
            __m256i v = _mm256_loadu_si256((const __m256i *) (src + i));
            _mm256_storeu_si256((__m256i *) (dst + i), v);
            if (unsigned mask = (unsigned) _mm256_movemask_epi8(v)) {
                return i + std::countr_zero(mask);
            }
        }
    #endif
        for (; i + 16 <= n; i += 16) {
            __m128i v = _mm_loadu_si128((const __m128i *) (src + i));
            _mm_storeu_si128((__m128i *) (dst + i), v);
            if (unsigned mask = (unsigned) _mm_movemask_epi8(v)) {
                return i + std::countr_zero(mask);
            }
        }
        for (; i < n && src[i] < 0x80; i++) {
            dst[i] = (char) src[i];
        }
        return i;
    }

    static size_t asciiRun(const uint16_t *src, size_t n, char *dst) {
        size_t i = 0;
        const __m128i high = _mm_set1_epi16((short) 0xFF80);
        for (; i + 16 <= n; i += 16) {
            __m128i a = _mm_loadu_si128((const __m128i *) (src + i)), b = _mm_loadu_si128((const __m128i *) (src + i + 8));
            _mm_storeu_si128((__m128i *) (dst + i), _mm_packus_epi16(a, b));
            if (_mm_movemask_epi8(_mm_cmpeq_epi16(_mm_and_si128(_mm_or_si128(a, b), high), _mm_setzero_si128())) != 0xFFFF) break;
        }
        for (; i < n && src[i] < 0x80; i++) {
            dst[i] = (char) src[i];
        }
        return i;
    }

    template <class T>
    static size_t toUtf8(const T *src, size_t n, char *dst) {
        char *d = dst;
        size_t i = 0;
        while (i < n) {
            size_t run = asciiRun(src + i, n - i, d);
            d += run;
            i += run;
            if (i == n) {
                break;
            }
            /* The characters from here up to the next ASCII one */
            do {
                uint32_t c = src[i++];
                if (c < 0x800) {
                    d[0] = (char) (0xC0 | (c >> 6));
                    d[1] = (char) (0x80 | (c & 0x3F));
                    d += 2;
                } else if ((c & 0xF800) != 0xD800) {
                    d[0] = (char) (0xE0 | (c >> 12));
                    d[1] = (char) (0x80 | ((c >> 6) & 0x3F));
                    d[2] = (char) (0x80 | (c & 0x3F));
                    d += 3;
                } else if (c < 0xDC00 && i < n && (src[i] & 0xFC00) == 0xDC00) {
                    c = 0x10000 + ((c - 0xD800) << 10) + (src[i++] - 0xDC00);
                    d[0] = (char) (0xF0 | (c >> 18));
                    d[1] = (char) (0x80 | ((c >> 12) & 0x3F));
                    d[2] = (char) (0x80 | ((c >> 6) & 0x3F));
                    d[3] = (char) (0x80 | (c & 0x3F));
                    d += 4;
                } else {
                    memcpy(d, "\xEF\xBF\xBD", 3);
                    d += 3;
                }
            } while (i < n && src[i] >= 0x80);
        }
        return d - dst;
    }
#endif

public:
    NativeString(Isolate *isolate, const Local<Value> &value) {
        if (value->IsUndefined()) {
            data = nullptr;
            length = 0;
        } else if (value->IsString()) {
            pool = threadPool();
            if (pool->refCount == 0) {
                pool->offset = 0; // Reset the "stack" when entering the first scope
            }
            pool->refCount++;

            Local<String> string = Local<String>::Cast(value);

        #ifdef NATIVE_STRING_ENCODER
        #if (V8_MAJOR_VERSION >= 13)
            /* Written from the characters in place, in one pass, into room for the most it can take: up to 2 bytes per
             * Latin-1 unit and 3 per two-byte unit. What is left of it in the pool is given back; from malloc, for a long
             * string, it is memory that is never touched. The view lives only while we copy out of it, nothing in that
             * time allocates on the V8 heap */
            {
                String::ValueView view(isolate, string);
                size_t n = view.length();
                size_t offset = pool->offset;
                data = alloc(n * (view.is_one_byte() ? 2 : 3));
                length = view.is_one_byte() ? toUtf8(view.data8(), n, data) : toUtf8(view.data16(), n, data);
                if (pool->offset != offset) {
                    pool->offset = offset + ((length + 7) & ~(size_t) 7);
                }
            }
        #else
            /* Without ValueView the characters are copied out first, behind where their UTF-8 goes: V8 writes Latin-1
             * and two-byte strings as UTF-8 a character at a time. The encoder reads each character before its output
             * gets there */
            {
                size_t n = (size_t) string->Length();
                bool oneByte = string->IsOneByte();
                size_t offset = pool->offset;
                data = alloc(n * (oneByte ? 2 : 3) + 1);
                char *characters = data + n + (n & 1);
                if (oneByte) {
                    string->WriteOneByte(isolate, (uint8_t *) characters, 0, (int) n, String::NO_NULL_TERMINATION);
                    length = toUtf8((const uint8_t *) characters, n, data);
                } else {
                    string->Write(isolate, (uint16_t *) characters, 0, (int) n, String::NO_NULL_TERMINATION);
                    length = toUtf8((const uint16_t *) characters, n, data);
                }
                if (pool->offset != offset) {
                    pool->offset = offset + ((length + 7) & ~(size_t) 7);
                }
            }
        #endif
        #else
            /* One pass: write straight into what is left of the pool and keep the bytes written.
             * When not all characters fit, measure the string and write it again.
             * With more characters than free bytes it can never fit: skip the first write.
             * A two-byte string is slow to write and takes up to 3 bytes per unit: past a third of
             * the free pool it is measured first, so a write that does not fit is never thrown away */
            size_t capacity = pool->buffer.size() - pool->offset;
            bool fits = false;
            /* Should really be string->IsOneByte() ? 2 : 3 but we kept Latin-1 as 1 byte UTF-8 for deliberate reasons */
            if ((size_t) string->Length() * (string->IsOneByte() ? 1 : 3) <= capacity) {
            #if (V8_MAJOR_VERSION == 14)
                size_t processed = 0;
                length = string->WriteUtf8V2(isolate, pool->buffer.data() + pool->offset, capacity, String::WriteFlags::kReplaceInvalidUtf8, &processed);
                fits = capacity && processed == (size_t) string->Length();
            #else
                int processed = 0;
                length = string->WriteUtf8(isolate, pool->buffer.data() + pool->offset, (int) capacity, &processed, String::WriteOptions::NO_NULL_TERMINATION | String::WriteOptions::REPLACE_INVALID_UTF8);
                fits = capacity && processed == string->Length();
            #endif
            }

            if (fits) {
                data = pool->buffer.data() + pool->offset;
                pool->offset += (length + 7) & ~7;
            } else {
                #if (V8_MAJOR_VERSION == 14)
                    length = string->Utf8LengthV2(isolate);
                    data = alloc(length);
                    string->WriteUtf8V2(isolate, data, length, String::WriteFlags::kReplaceInvalidUtf8);
                #else
                    length = string->Utf8Length(isolate);
                    data = alloc(length);
                    string->WriteUtf8(isolate, data, length, nullptr, String::WriteOptions::NO_NULL_TERMINATION | String::WriteOptions::REPLACE_INVALID_UTF8);
                #endif
            }
        #endif
        } else if (value->IsArrayBufferView()) { /* DataView or TypedArray */
            Local<ArrayBufferView> arrayBufferView = Local<ArrayBufferView>::Cast(value);
            length = arrayBufferView->ByteLength();
            data = (char *) arrayBufferView->Buffer()->Data() + arrayBufferView->ByteOffset();
        } else if (value->IsArrayBuffer()) {
            Local<ArrayBuffer> arrayBuffer = Local<ArrayBuffer>::Cast(value);
            length = arrayBuffer->ByteLength();
            data = (char *) arrayBuffer->Data();
        } else if (value->IsSharedArrayBuffer()) {
            Local<SharedArrayBuffer> arrayBuffer = Local<SharedArrayBuffer>::Cast(value);
            length = arrayBuffer->ByteLength();
            data = (char *) arrayBuffer->Data();
        } else {
            invalid = true;
        }
    }

    bool isInvalid(const FunctionCallbackInfo<Value> &args) {
        if (invalid) {
            args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::Error(String::NewFromUtf8(args.GetIsolate(), "Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.", NewStringType::kNormal).ToLocalChecked())));
        }
        return invalid;
    }

    std::string_view getString() {
        return {data, length};
    }

    ~NativeString() {
        if (pool) {
            pool->refCount--;
            free(data);
        }
    }
};

// Utility function to extract raw certificate data
std::string extractX509PemCertificate(SSL* ssl) {
    std::string pemCertificate;

    if (!ssl) {
        return pemCertificate;
    }

    // Get the peer certificate
    X509* peerCertificate = SSL_get_peer_certificate(ssl);
    if (!peerCertificate) {
        // No peer certificate available
        return pemCertificate;
    }

    // Convert X509 certificate to PEM format
    BIO* bio = BIO_new(BIO_s_mem());
    if(bio) {
        if (PEM_write_bio_X509(bio, peerCertificate)) {
            char* buffer;
            long length = BIO_get_mem_data(bio, &buffer);
            pemCertificate.assign(buffer, length);
        }
        BIO_free(bio);
    }

    // Free the peer certificate
    X509_free(peerCertificate);
    return pemCertificate;
}

#endif
