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

/* We are only allowed to depend on µWS and V8 in this layer. */
#include "App.h"
#include "Http3App.h"

#include <bit>
#include <iostream>
#include <vector>
#include <type_traits>

#include <v8.h>
using namespace v8;

#include "Utilities.h"
#include "WebSocketWrapper.h"
#include "HttpResponseWrapper.h"
#include "HttpRequestWrapper.h"
#include "AppWrapper.h"
#include "RespConnection.h"

#include <numeric>
#include <functional>

/* Todo: Apps should be freed once the GC says so BUT ALWAYS before freeing the loop */

#include "Multipart.h"
#include "Json.h"
#include "FileReader.h"
#include "Compressor.h"
#include "ProcessorCheck.h"

/* This function is somewhat of a simplifying wrapper that does not follow the C++ library.
 * It takes a POST:ed body and contentType, and returns an array of parts if
 * the request is a multipart request */
void uWS_getParts(const FunctionCallbackInfo<Value> &args) {

    /* Because we mutate the strings, it is important that we get mutable input like
     * ArrayBuffer or Buffer, not String! */
    Isolate *isolate = args.GetIsolate();

    NativeString body(args.GetIsolate(), args[0]);
    if (body.isInvalid(args)) {
        return;
    }

    NativeString contentType(args.GetIsolate(), args[1]);
    if (contentType.isInvalid(args)) {
        return;
    }

    uWS::MultipartParser mp(contentType.getString());
    if (mp.isValid()) {
        mp.setBody(body.getString());

        std::pair<std::string_view, std::string_view> headers[10];

        Local<Array> parts = Array::New(args.GetIsolate(), 0);

        while (true) {
            std::optional<std::string_view> optionalPart = mp.getNextPart(headers);
            if (!optionalPart.has_value()) {
                break;
            }

            std::string_view part = optionalPart.value();

            Local<ArrayBuffer> partArrayBuffer = ArrayBuffer_NewCopy(isolate, (void *) part.data(), part.length());
            /* Map is 30% faster in this case, but a static Object could be faster still */
            Local<Object> partMap = Object::New(isolate);
            partMap->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "data", NewStringType::kNormal).ToLocalChecked(), partArrayBuffer).IsNothing();

            for (int i = 0; headers[i].first.length(); i++) {
                /* We care about content-type and content-disposition */
                if (headers[i].first == "content-type") {
                    partMap->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "type", NewStringType::kNormal).ToLocalChecked(), String::NewFromUtf8(isolate, headers[i].second.data(), NewStringType::kNormal, headers[i].second.length()).ToLocalChecked()).IsNothing();
                } else if (headers[i].first == "content-disposition") {
                    /* Parse the parameters */
                    uWS::ParameterParser pp(headers[i].second);
                    while (true) {
                        auto [key, value] = pp.getKeyValue();
                        if (!key.length()) {
                            break;
                        }

                        // really anything that has both key and value and is not type or data?
                        if (key == "name" || key == "filename") {
                            partMap->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, key.data(), NewStringType::kNormal, key.length()).ToLocalChecked(), String::NewFromUtf8(isolate, value.data(), NewStringType::kNormal, value.length()).ToLocalChecked()).IsNothing();
                        }
                    }
                }
            }

            parts->Set(isolate->GetCurrentContext(), parts->Length(), partMap).IsNothing();
        }

        args.GetReturnValue().Set(parts);
    }

    /* We'll return undefined on error */
}

#include <openssl/sha.h>
#include <openssl/mem.h>
#include <openssl/rand.h>
#include <openssl/siphash.h>

/* Writes a digest in base64 without padding, returns the length. EVP_EncodeBlock takes as long for a SHA-1 as the hash of
 * a small body does: it is made to take the same time whatever the bytes are, which are no secret here */
template <size_t LENGTH>
static size_t encodeDigest(const uint8_t (&digest)[LENGTH], char *out) {
    static constexpr char BASE64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    static_assert(LENGTH % 3 == 2, "the digests of SHA-1 and SHA-256 leave two bytes over");
    char *start = out;
    size_t i = 0;
    for (; i + 3 <= LENGTH; i += 3) {
        uint32_t bits = digest[i] << 16 | digest[i + 1] << 8 | digest[i + 2];
        *out++ = BASE64[bits >> 18];
        *out++ = BASE64[bits >> 12 & 63];
        *out++ = BASE64[bits >> 6 & 63];
        *out++ = BASE64[bits & 63];
    }
    uint32_t bits = digest[i] << 8 | digest[i + 1];
    *out++ = BASE64[bits >> 10];
    *out++ = BASE64[bits >> 4 & 63];
    *out++ = BASE64[bits << 2 & 63];
    return out - start;
}

/* XXH64 with a seed of 0, by its specification (doc/xxhash_spec.md of github.com/Cyan4973/xxHash). Not cryptographic.
 * Bun has the same, as Bun.hash.xxHash64 */
static uint64_t xxHash64(std::string_view data) {
    constexpr uint64_t PRIME_1 = 0x9E3779B185EBCA87, PRIME_2 = 0xC2B2AE3D27D4EB4F, PRIME_3 = 0x165667B19E3779F9,
        PRIME_4 = 0x85EBCA77C2B2AE63, PRIME_5 = 0x27D4EB2F165667C5;
    auto read = [](const char *from) {
        uint64_t lane;
        memcpy(&lane, from, 8);
        return lane;
    };
    auto round = [](uint64_t sum, uint64_t lane) {
        sum = std::rotl(sum + lane * PRIME_2, 31) * PRIME_1;
        /* keeps the lanes in general registers: clang puts the four in one of AVX2, which multiplies no 64 bits, and
         * hashes at half the speed */
        asm("" : "+r"(sum));
        return sum;
    };

    const char *p = data.data(), *end = p + data.length();
    uint64_t hash = PRIME_5;
    if (data.length() >= 32) {
        uint64_t a = PRIME_1 + PRIME_2, b = PRIME_2, c = 0, d = 0 - PRIME_1;
        for (; end - p >= 32; p += 32) {
            a = round(a, read(p));
            b = round(b, read(p + 8));
            c = round(c, read(p + 16));
            d = round(d, read(p + 24));
        }
        hash = std::rotl(a, 1) + std::rotl(b, 7) + std::rotl(c, 12) + std::rotl(d, 18);
        for (uint64_t sum : {a, b, c, d}) {
            hash = (hash ^ round(0, sum)) * PRIME_1 + PRIME_4;
        }
    }
    hash += data.length();
    for (; end - p >= 8; p += 8) {
        hash = std::rotl(hash ^ round(0, read(p)), 27) * PRIME_1 + PRIME_4;
    }
    if (end - p >= 4) {
        uint32_t lane;
        memcpy(&lane, p, 4);
        hash = std::rotl(hash ^ lane * PRIME_1, 23) * PRIME_2 + PRIME_3;
        p += 4;
    }
    for (; p < end; p++) {
        hash = std::rotl(hash ^ (uint8_t) *p * PRIME_5, 11) * PRIME_1;
    }
    hash = (hash ^ hash >> 33) * PRIME_2;
    hash = (hash ^ hash >> 29) * PRIME_3;
    return hash ^ hash >> 32;
}

/* The entity tag Express gives a body: "<length in hex>-<SHA-1 in base64 without its padding>", quoted, W/ before
 * it when weak. With fast the hash is XXH64, in hex. Written to tag (ENTITY_TAG_MAX bytes), returns its length */
size_t entityTag(std::string_view data, bool weak, bool fast, char *tag) {
    static constexpr char HEX[] = "0123456789abcdef";
    size_t length = 0;
    if (weak) {
        tag[length++] = 'W';
        tag[length++] = '/';
    }
    tag[length++] = '"';
    int digits = 1;
    while (digits < 16 && (data.length() >> (4 * digits))) {
        digits++;
    }
    for (int i = digits - 1; i >= 0; i--) {
        tag[length++] = HEX[(data.length() >> (4 * i)) & 15];
    }
    tag[length++] = '-';
    if (fast) {
        uint64_t hash = xxHash64(data);
        /* Without a table, so that the compiler makes all of them at once */
        char hex[16];
        for (int i = 0; i < 16; i++) {
            char digit = (char) ((hash >> (60 - 4 * i)) & 15);
            hex[i] = (char) (digit + (digit < 10 ? '0' : 'a' - 10));
        }
        memcpy(tag + length, hex, sizeof(hex));
        length += sizeof(hex);
    } else {
        uint8_t digest[SHA_DIGEST_LENGTH];
        SHA1(data.length() ? (const uint8_t *) data.data() : (const uint8_t *) "", data.length(), digest);
        length += encodeDigest(digest, tag + length);
    }
    tag[length++] = '"';
    return length;
}

/* Takes data, weak and fast, returns the entity tag of the data. A string is hashed as the UTF-8 that end() sends */
void uWS_etag(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    /* NativeString takes undefined for nothing, which is no body to tag */
    NativeString<true> entity(isolate, args[0].As<Value>()->IsUndefined() ? Local<Value>(Null(isolate)) : args[0]);
    if (entity.isInvalid(args)) {
        return;
    }
    char tag[ENTITY_TAG_MAX];
    size_t length = entityTag(entity.getString(), args[1]->BooleanValue(isolate), args[2]->BooleanValue(isolate), tag);
    args.GetReturnValue().Set(String::NewFromOneByte(isolate, (const uint8_t *) tag, NewStringType::kNormal, (int) length).ToLocalChecked());
}

/* The two hashes of an HMAC-SHA256 once they have read the key, which is half the work for a short text. A program signs with
 * the same key again and again, or checks with it and the one before it, so each thread keeps those of the last two keys, until
 * another comes or the thread ends. A key itself is not kept: it is recognized by two SipHashes, under random secrets of the
 * thread, that no other key is found to have */
struct MacKey {
    uint64_t tags[2];
    SHA256_CTX inner, outer;

    /* Random tags are those of no key */
    MacKey() {
        RAND_bytes((uint8_t *) tags, sizeof(tags));
    }

    ~MacKey() {
        OPENSSL_cleanse(this, sizeof(*this));
    }

    void begin(std::string_view key) {
        uint8_t block[SHA256_CBLOCK] = {};
        if (key.length() > sizeof(block)) {
            SHA256((const uint8_t *) key.data(), key.length(), block);
        } else {
            key.copy((char *) block, key.length());
        }
        for (uint8_t &byte : block) byte ^= 0x36;
        SHA256_Init(&inner);
        SHA256_Update(&inner, block, sizeof(block));
        for (uint8_t &byte : block) byte ^= 0x36 ^ 0x5c;
        SHA256_Init(&outer);
        SHA256_Update(&outer, block, sizeof(block));
        OPENSSL_cleanse(block, sizeof(block));
    }

    void sign(std::string_view data, uint8_t (&digest)[SHA256_DIGEST_LENGTH]) const {
        SHA256_CTX hash = inner;
        SHA256_Update(&hash, data.data(), data.length());
        SHA256_Final(digest, &hash);
        hash = outer;
        SHA256_Update(&hash, digest, sizeof(digest));
        SHA256_Final(digest, &hash);
        OPENSSL_cleanse(&hash, sizeof(hash));
    }
};

struct LastKeys {
    uint64_t secrets[2][2];
    MacKey keys[2];
    int latest = 0;

    LastKeys() {
        RAND_bytes((uint8_t *) secrets, sizeof(secrets));
    }

    ~LastKeys() {
        OPENSSL_cleanse(secrets, sizeof(secrets));
    }

    const MacKey &of(std::string_view key) {
        const uint64_t first = SIPHASH_24(secrets[0], (const uint8_t *) key.data(), key.length());
        const uint64_t second = SIPHASH_24(secrets[1], (const uint8_t *) key.data(), key.length());
        for (int i : {latest, 1 - latest}) {
            if (keys[i].tags[0] != first || keys[i].tags[1] != second) continue;
            latest = i;
            return keys[i];
        }
        MacKey &oldest = keys[latest = 1 - latest];
        oldest.tags[0] = first;
        oldest.tags[1] = second;
        oldest.begin(key);
        return oldest;
    }
};

/* Takes data and key, returns the HMAC-SHA256 of the data in base64 without padding. Strings are taken as UTF-8 */
void uWS_hmac(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    /* NativeString takes undefined for nothing */
    auto given = [&](int i) { return args[i]->IsUndefined() ? Local<Value>(Null(isolate)) : args[i]; };
    NativeString<true> data(isolate, given(0)), key(isolate, given(1));
    if (data.isInvalid(args) || key.isInvalid(args)) {
        return;
    }
    uint8_t digest[SHA256_DIGEST_LENGTH];
    static thread_local LastKeys lastKeys;
    lastKeys.of(key.getString()).sign(data.getString(), digest);
    char text[44];
    args.GetReturnValue().Set(String::NewFromOneByte(isolate, (const uint8_t *) text, NewStringType::kNormal, (int) encodeDigest(digest, text)).ToLocalChecked());
}

/* Whether a value is a promise that is fulfilled. V8 calls the second straight from optimized code */
void uWS_isFulfilled(const FunctionCallbackInfo<Value> &args) {
    args.GetReturnValue().Set(args[0]->IsPromise() && args[0].As<Promise>()->State() == Promise::kFulfilled);
}

static bool uWS_isFulfilledFast(Local<Value> receiver, Local<Value> value) {
    return value->IsPromise() && value.As<Promise>()->State() == Promise::kFulfilled;
}

/* Faster setTimeout, clearTimeout */

//#include "FastTimers.h"

//NoexceptPersistent<Function> timerCallbacksJS[1000];

void uWS_arm(const FunctionCallbackInfo<Value> &args) {

    /* integer */

    uint32_t ms;
    if (!args[0]->Uint32Value(args.GetIsolate()->GetCurrentContext()).To(&ms)) {
        return;
    }


    //unsigned int timer = setTimeout_(nullptr, 1000);
}

void uWS_setTimeout(const FunctionCallbackInfo<Value> &args) {

    /* Function, integer */

    //unsigned int timer = setTimeout_(nullptr, 1000);

    //timerCallbacksJS[timer].Reset(args.GetIsolate(), Local<Function>::Cast(args[0]));

    //args.GetReturnValue().Set(timer);
}

void uWS_clearTimeout(const FunctionCallbackInfo<Value> &args) {

    /* Integer */

    uint32_t timer;
    if (!args[0]->Uint32Value(args.GetIsolate()->GetCurrentContext()).To(&timer)) {
        return;
    }

    //clearTimeout_(timer);

    //timerCallbacksJS[timer].Reset();
}

/* Pass various undocumented configs */
void uWS_cfg(const FunctionCallbackInfo<Value> &args) {
    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }

    int keyCode = std::accumulate(key.getString().begin(), key.getString().end(), 1, std::plus<int>());
    if (keyCode == 656) {
        uWS::Loop::get()->setSilent(true);
    }
}

/* Both of the following take a socket handed to JavaScript as an External; anything else
 * would be cast to a bogus pointer and dereferenced, killing the process */
static inline bool invalidSocket(const FunctionCallbackInfo<Value> &args, const char *message) {
    if (!args[0]->IsExternal()) {
        args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::Error(String::NewFromUtf8(args.GetIsolate(), message, NewStringType::kNormal).ToLocalChecked())));
        return true;
    }
    return false;
}

/* todo: Put this function and all inits of it in its own header */
void uWS_us_listen_socket_close(const FunctionCallbackInfo<Value> &args) {
    // this should take int ssl first
    if (invalidSocket(args, "us_listen_socket_close must be passed the listen socket given by listen.")) {
        return;
    }
    /* One that is closed already is let be */
    if (us_listen_socket_t *listenSocket = ListenSockets::ofThread().find(args[0])) {
        ListenSockets::ofThread().remove(args[0]);
        us_listen_socket_close(0, listenSocket);
    }
}

void uWS_us_socket_local_port(const FunctionCallbackInfo<Value> &args) {
    // this should take int ssl first, but us_socket_local_port doesn't use it so it doesn't matter
    if (invalidSocket(args, "us_socket_local_port must be passed a socket or listen socket.")) {
        return;
    }
    us_listen_socket_t *listenSocket = ListenSockets::ofThread().find(args[0]);
    args.GetReturnValue().Set(listenSocket ? us_socket_local_port(0, (struct us_socket_t *) listenSocket) : -1);
}

/* An open listen socket keeps the loop, and so the process, going unless it is unreferenced, as any handle of Node. The
 * poll handle is uSockets' own: it is the one on the descriptor of the listen socket */
template <bool REF>
void uWS_us_listen_socket_ref(const FunctionCallbackInfo<Value> &args) {
    if (invalidSocket(args, REF ? "us_listen_socket_ref must be passed the listen socket given by listen." : "us_listen_socket_unref must be passed the listen socket given by listen.")) {
        return;
    }
    us_listen_socket_t *listenSocket = ListenSockets::ofThread().find(args[0]);
    if (!listenSocket) {
        return;
    }
    void *descriptor = us_socket_get_native_handle(0, (us_socket_t *) listenSocket);
    uv_walk(node::GetCurrentEventLoop(args.GetIsolate()), [](uv_handle_t *handle, void *descriptor) {
        uv_os_fd_t fd;
        if (handle->type == UV_POLL && !uv_fileno(handle, &fd) && (void *) (uintptr_t) fd == descriptor) {
            REF ? uv_ref(handle) : uv_unref(handle);
        }
    }, descriptor);
}

/* Temporary KV store (doesn't belong here) */
#include <unordered_map>
#include <string>
#include <mutex>

std::unordered_map<std::string, std::unordered_map<std::string, std::string>> kvStoreString;
std::unordered_map<std::string, std::unordered_map<std::string, uint32_t>> kvStoreInteger;
std::mutex kvMutex;

// getString(key, collection)
void uWS_getString(const FunctionCallbackInfo<Value> &args) {
    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }

    NativeString collection(args.GetIsolate(), args[1]);
    if (collection.isInvalid(args)) {
        return;
    }

    std::string value = kvStoreString[std::string(collection.getString())][std::string(key.getString())];

    args.GetReturnValue().Set(String::NewFromUtf8(args.GetIsolate(), value.data(), NewStringType::kNormal, value.length()).ToLocalChecked());
}

void uWS_setString(const FunctionCallbackInfo<Value> &args) {
    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }
    NativeString value(args.GetIsolate(), args[1]);
    if (value.isInvalid(args)) {
        return;
    }

    NativeString collection(args.GetIsolate(), args[2]);
    if (collection.isInvalid(args)) {
        return;
    }

    kvStoreString[std::string(collection.getString())][std::string(key.getString())] = value.getString();
}

void uWS_getInteger(const FunctionCallbackInfo<Value> &args) {
    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }

    NativeString collection(args.GetIsolate(), args[1]);
    if (collection.isInvalid(args)) {
        return;
    }

    uint32_t value = kvStoreInteger[std::string(collection.getString())][std::string(key.getString())];

    args.GetReturnValue().Set(value);
}

void uWS_setInteger(const FunctionCallbackInfo<Value> &args) {
    /* Read before the key is taken: a valueOf may change the buffer it is a view of */
    uint32_t value;
    if (!args[1]->Uint32Value(args.GetIsolate()->GetCurrentContext()).To(&value)) {
        return;
    }

    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }

    NativeString collection(args.GetIsolate(), args[2]);
    if (collection.isInvalid(args)) {
        return;
    }

    kvStoreInteger[std::string(collection.getString())][std::string(key.getString())] = value;
}

void uWS_incInteger(const FunctionCallbackInfo<Value> &args) {
    /* Read before the key is taken: a valueOf may change the buffer it is a view of */
    uint32_t change;
    if (!args[1]->Uint32Value(args.GetIsolate()->GetCurrentContext()).To(&change)) {
        return;
    }

    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }

    NativeString collection(args.GetIsolate(), args[2]);
    if (collection.isInvalid(args)) {
        return;
    }

    uint32_t value = kvStoreInteger[std::string(collection.getString())][std::string(key.getString())] += change;

    args.GetReturnValue().Set(value);
}

/* This one will spike memory usage for large stores */
void uWS_getStringKeys(const FunctionCallbackInfo<Value> &args) {

    NativeString collection(args.GetIsolate(), args[0]);
    if (collection.isInvalid(args)) {
        return;
    }

    auto &keys = kvStoreString[std::string(collection.getString())];

    Local<Array> stringKeys = Array::New(args.GetIsolate(), keys.size());

    int offset = 0;

    for (auto p : keys) {
        stringKeys->Set(args.GetIsolate()->GetCurrentContext(), offset++, String::NewFromUtf8(args.GetIsolate(), p.first.data(), NewStringType::kNormal, p.first.length()).ToLocalChecked()).IsNothing();
    }

    args.GetReturnValue().Set(stringKeys);
}

void uWS_getIntegerKeys(const FunctionCallbackInfo<Value> &args) {

    NativeString collection(args.GetIsolate(), args[0]);
    if (collection.isInvalid(args)) {
        return;
    }

    auto &keys = kvStoreInteger[std::string(collection.getString())];

    Local<Array> integerKeys = Array::New(args.GetIsolate(), keys.size());

    int offset = 0;

    for (auto p : keys) {
        integerKeys->Set(args.GetIsolate()->GetCurrentContext(), offset++, String::NewFromUtf8(args.GetIsolate(), p.first.data(), NewStringType::kNormal, p.first.length()).ToLocalChecked()).IsNothing();
    }

    args.GetReturnValue().Set(integerKeys);
}

void uWS_deleteString(const FunctionCallbackInfo<Value> &args) {

    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }

    NativeString collection(args.GetIsolate(), args[1]);
    if (collection.isInvalid(args)) {
        return;
    }

    kvStoreString[std::string(collection.getString())].erase(std::string(key.getString()));

    //args.GetReturnValue().Set(value);
}

void uWS_deleteInteger(const FunctionCallbackInfo<Value> &args) {

    NativeString key(args.GetIsolate(), args[0]);
    if (key.isInvalid(args)) {
        return;
    }

    NativeString collection(args.GetIsolate(), args[1]);
    if (collection.isInvalid(args)) {
        return;
    }

    kvStoreInteger[std::string(collection.getString())].erase(std::string(key.getString()));

    //args.GetReturnValue().Set(value);
}

void uWS_deleteStringCollection(const FunctionCallbackInfo<Value> &args) {

    NativeString collection(args.GetIsolate(), args[0]);
    if (collection.isInvalid(args)) {
        return;
    }

    kvStoreString.erase(std::string(collection.getString()));

    //args.GetReturnValue().Set(integerKeys);
}

void uWS_deleteIntegerCollection(const FunctionCallbackInfo<Value> &args) {

    NativeString collection(args.GetIsolate(), args[0]);
    if (collection.isInvalid(args)) {
        return;
    }

    kvStoreInteger.erase(std::string(collection.getString()));

    //args.GetReturnValue().Set(integerKeys);
}

void uWS_lock(const FunctionCallbackInfo<Value> &args) {
    kvMutex.lock();
}

void uWS_unlock(const FunctionCallbackInfo<Value> &args) {
    kvMutex.unlock();
}

PerContextData *Main(Isolate *isolate, Local<Object> exports) {

    /* Init the template objects, SSL and non-SSL, store it in per context data */
    PerContextData *perContextData = new PerContextData;
    perContextData->isolate = isolate;

    /* Refer to per context data via External */
    Local<External> externalPerContextData = External::New(isolate, perContextData);

    /* One for all, as the values it keeps are the same */
    Local<External> headerObjects = HttpRequestWrapper::initHeaderObjects(isolate);
    perContextData->headerObjects.Reset(isolate, headerObjects);
    /* uWS.connect takes it without an app. The other templates come with the first app of their kind */
    perContextData->rawTemplate[0].Reset(isolate, RawSocketWrapper::init<false>(isolate));

    perContextData->global.Reset(isolate, isolate->GetCurrentContext()->Global());
    perContextData->insideCork = &insideCorkCallback;

    /* The object whose internal fields hold the res and req a handler hands over when it yields */
    Local<ObjectTemplate> holderTemplate = ObjectTemplate::New(isolate);
    holderTemplate->SetInternalFieldCount(4);
    perContextData->yielded.holder.Reset(isolate, holderTemplate->NewInstance(isolate->GetCurrentContext()).ToLocalChecked());

    /* Once per loop iteration, for what the handlers that yielded in it left to do: nothing of a
     * request is handed over past the iteration it was parsed in, so the objects are let go of,
     * and what use() handlers queued with process.nextTick is run */
    uWS::Loop::get()->addPostHandler(perContextData, [perContextData](uWS::Loop *) {
        if (perContextData->yielded.holds) {
            HandleScope hs(perContextData->isolate);
            dropYielded(perContextData, perContextData->isolate);
        }
        if (perContextData->ticksPending) {
            perContextData->ticksPending = false;
            RunPendingTicks(perContextData->isolate);
        }
    });

    /* uWS namespace */
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "App", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App<uWS::App>, externalPerContextData)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "SSLApp", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App<uWS::SSLApp>, externalPerContextData)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();

    /* H3 experimental */
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "H3App", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_App<uWS::H3App>, externalPerContextData)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();

    /* Temporary KV store */
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "getString", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_getString)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "setString", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_setString)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "getInteger", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_getInteger)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "setInteger", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_setInteger)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "incInteger", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_incInteger)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "lock", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_lock)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "unlock", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_unlock)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "getIntegerKeys", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_getIntegerKeys)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "getStringKeys", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_getStringKeys)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "deleteString", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_deleteString)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "deleteInteger", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_deleteInteger)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "deleteStringCollection", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_deleteStringCollection)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "deleteIntegerCollection", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_deleteIntegerCollection)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();

    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "setTimeout", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_setTimeout)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "clearTimeout", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_clearTimeout)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "arm", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_arm)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();

    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "_cfg", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_cfg)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "getParts", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_getParts)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "json", NewStringType::kNormal).ToLocalChecked(), Json::init(isolate)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "etag", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_etag)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "hmac", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_hmac)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "readFile", NewStringType::kNormal).ToLocalChecked(), FileReader::init(isolate)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "getHeadersObject", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, HttpRequestWrapper::getHeadersObject, headerObjects)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    /* INTERFACE of index.js, which loads no addon of another build */
    exports->Set(isolate->GetCurrentContext(), Symbol::For(isolate, String::NewFromUtf8(isolate, "uWS.interface", NewStringType::kNormal).ToLocalChecked()), Integer::New(isolate, 1)).ToChecked();
    /* For express.compression(), not part of the API */
    exports->Set(isolate->GetCurrentContext(), Symbol::For(isolate, String::NewFromUtf8(isolate, "uWS.compress", NewStringType::kNormal).ToLocalChecked()), Compressor::init(isolate)).ToChecked();
    /* For src/express/http.js only */
    exports->Set(isolate->GetCurrentContext(), Symbol::For(isolate, String::NewFromUtf8(isolate, "uWS.isTellingOfBody", NewStringType::kNormal).ToLocalChecked()), FunctionTemplate::New(isolate, HttpRequestWrapper::isTellingOfBody, External::New(isolate, perContextData))->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), Symbol::For(isolate, String::NewFromUtf8(isolate, "uWS.getField", NewStringType::kNormal).ToLocalChecked()), FunctionTemplate::New(isolate, HttpRequestWrapper::getField)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), Symbol::For(isolate, String::NewFromUtf8(isolate, "uWS.getHeaderList", NewStringType::kNormal).ToLocalChecked()), FunctionTemplate::New(isolate, HttpRequestWrapper::getHeaderList, headerObjects)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    /* For src/express/router-layer.js only */
    static const CFunction isFulfilledFast = CFunction::Make(uWS_isFulfilledFast);
    exports->Set(isolate->GetCurrentContext(), Symbol::For(isolate, String::NewFromUtf8(isolate, "uWS.isFulfilled", NewStringType::kNormal).ToLocalChecked()), FunctionTemplate::New(isolate, uWS_isFulfilled, Local<Value>(), Local<Signature>(), 1, ConstructorBehavior::kThrow, SideEffectType::kHasNoSideEffect, &isFulfilledFast)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    /* For src/express/lib/multipart-native.js only */
    exports->Set(isolate->GetCurrentContext(), Symbol::For(isolate, String::NewFromUtf8(isolate, "uWS.forms", NewStringType::kNormal).ToLocalChecked()), FormReader::init(isolate)).ToChecked();

    /* Connections to others. _resp is for redis.js */
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "connect", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, RawSocketWrapper::connect, externalPerContextData)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    perContextData->respEnvironment = std::make_shared<RespConnection::Environment>();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "_resp", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, RespConnection::init, External::New(isolate, perContextData->respEnvironment.get()))->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();

    /* Expose some µSockets functions directly under uWS namespace */
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "us_listen_socket_close", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_us_listen_socket_close)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "us_listen_socket_ref", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_us_listen_socket_ref<true>)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "us_listen_socket_unref", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_us_listen_socket_ref<false>)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "us_socket_local_port", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, uWS_us_socket_local_port)->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()).ToChecked();

    /* Compression enum */
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DISABLED", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DISABLED)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "SHARED_COMPRESSOR", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::SHARED_COMPRESSOR)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "SHARED_DECOMPRESSOR", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::SHARED_DECOMPRESSOR)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_3KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_3KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_4KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_4KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_8KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_8KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_16KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_16KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_32KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_32KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_64KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_64KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_128KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_128KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_COMPRESSOR_256KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_COMPRESSOR_256KB)).ToChecked();

    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR_32KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR_32KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR_16KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR_16KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR_8KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR_8KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR_4KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR_4KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR_2KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR_2KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR_1KB", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR_1KB)).ToChecked();
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "DEDICATED_DECOMPRESSOR_512B", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, uWS::DEDICATED_DECOMPRESSOR_512B)).ToChecked();

    /* Listen options */
    exports->Set(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, "LIBUS_LISTEN_EXCLUSIVE_PORT", NewStringType::kNormal).ToLocalChecked(), Integer::NewFromUnsigned(isolate, LIBUS_LISTEN_EXCLUSIVE_PORT)).ToChecked();

    return perContextData;
}

/* This is required when building as a Node.js addon */
#ifndef ADDON_IS_HOST
#include <node.h>

/* How often this thread has loaded the addon: more than once where a program empties require.cache or calls process.dlopen */
static thread_local int instances = 0;

extern "C" NODE_MODULE_EXPORT void
NODE_MODULE_INITIALIZER(Local<Object> exports, Local<Value> module, Local<Context> context) {
    Isolate *isolate = Isolate::GetCurrent();
    /* Integrate uSockets with existing libuv loop */
    uWS::Loop::get(node::GetCurrentEventLoop(isolate));
    instances++;
    /* Register vanilla V8 addon */
    PerContextData *perContextData = Main(isolate, exports);

    /* We cannot rely on process.exit or process.beforeExit when it comes to WorkerThreads */
    node::AddEnvironmentCleanupHook(isolate, [](void *arg) {

        PerContextData *perContextData = (PerContextData *) arg;

        /* Freeing apps here, it could be done earlier but not sooner */
        {
            std::lock_guard<std::mutex> lock(appsMutex);
            for (auto &app : perContextData->apps) {
                liveApps[0].erase(app.get());
            }
            for (auto &app : perContextData->sslApps) {
                liveApps[1].erase(app.get());
            }
        }
        /* A thread may end with its apps open: by terminate(), by process.exit(), or on its own when their listen sockets
         * are unreferenced. Node ends the process over a handle that is open then. No handler is called any more */
        for (auto &app : perContextData->apps) {
            app->close().closeRaw();
        }
        for (auto &app : perContextData->sslApps) {
            app->close().closeRaw();
        }
        perContextData->rawClient.reset();
        perContextData->respEnvironment.reset();
        us_internal_free_closed_sockets((us_loop_t *) uWS::Loop::get());
        perContextData->apps.clear();
        perContextData->sslApps.clear();
        /* Freeing the loop here means we give time for our timers to close, etc. The apps of the other instances need it */
        if (--instances) {
            uWS::Loop::get()->removePostHandler(perContextData);
        } else {
            uWS::Loop::get()->free();
        }

        /* We can safely delete this since we no longer can call uWS.free */
        delete perContextData;

    }, perContextData);
}
#endif
