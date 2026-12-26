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
#include "FormReader.h"
#include "HttpConnectionWrapper.h"

#include <charconv>
#include <v8.h>
using namespace v8;

namespace Json {
static void parseCollected(const FunctionCallbackInfo<Value> &args);
}

/* This one is the same for SSL and non-SSL, but for onData, collectBody and getConnection */
struct HttpRequestWrapper {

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
            if (notAFunction(args, 0)) {
                return;
            }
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
                /* This one is also called from JS so no need for CallJS. What it throws ends the loop */
                if (cb->Call(context, global, 2, argv).IsEmpty()) {
                    return;
                }
            }
        }
    }

    /* The strings of header names, made once and handed out again: getHeaders gives the names that
     * request after request repeats as the same internalized strings, so neither the name nor, where
     * it becomes a property key, the key is looked up in V8's string table again. Open addressing in
     * a table per isolate that is never filled beyond half: a name that finds no place in it any
     * more is made as before. One of them is the data of getHeaders and getHeadersWithCapitals */
    struct HeaderNames {
        static constexpr unsigned SIZE_LOG2 = 8;
        static constexpr unsigned SIZE = 1 << SIZE_LOG2;
        static constexpr size_t MAX_LENGTH = 47;
        /* The names that browsers, proxies and API clients send, put in when the table is made, so that
         * names a client makes up cannot fill it before them. The rest is left to an application's own */
        static constexpr std::string_view common[] = {
            "host", "connection", "user-agent", "accept", "accept-encoding", "accept-language", "cookie", "referer",
            "origin", "cache-control", "pragma", "upgrade-insecure-requests", "sec-fetch-dest", "sec-fetch-mode",
            "sec-fetch-site", "sec-fetch-user", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "priority",
            "dnt", "sec-gpc", "if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "range",
            "if-range", "content-type", "content-length", "authorization", "x-requested-with", "expect",
            "transfer-encoding", "te", "upgrade", "sec-websocket-key", "sec-websocket-version",
            "sec-websocket-extensions", "sec-websocket-protocol", "access-control-request-method",
            "access-control-request-headers", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host",
            "x-forwarded-port", "x-real-ip", "forwarded", "via", "x-request-id", "traceparent", "tracestate", "baggage"
        };
        static_assert(sizeof(common) / sizeof(common[0]) <= SIZE / 4, "half of what the table takes is left to an application");
        struct Entry {
            Global<String> string;
            uint64_t usualCapitals;
            uint8_t length = 0;
            char bytes[MAX_LENGTH];
        };
        Entry entries[SIZE];
        unsigned count = 0;
        /* Set by every name that did not come with the usual capitals */
        uint64_t unusual = 0;
        /* What getCapitals gave last, which the next request of a proxy, or of a client, gets again */
        std::string lastCapitals;
        Global<String> lastCapitalsString;

        /* Content-Type: the capitals that most clients write a name with, as HeaderIterator::capitals() gives them */
        static uint64_t usualCapitals(std::string_view name) {
            uint64_t capitals = 0;
            for (size_t i = 0; i < name.length() && i < 64; i++) {
                if ((!i || name[i - 1] == '-') && name[i] >= 'a' && name[i] <= 'z') {
                    capitals |= (uint64_t) 1 << i;
                }
            }
            return capitals;
        }

        /* The entry of a name, made while there is room, or nullptr */
        Entry *find(Isolate *isolate, std::string_view name) {
            size_t length = name.length();
            /* An empty name counts as too long, so that a length of 0 marks a free entry */
            if (length - 1 >= MAX_LENGTH) {
                return nullptr;
            }
            /* From the first and the last 8 bytes and the length, which tell apart the names that
             * begin alike (sec-fetch-dest, sec-fetch-mode) */
            uint64_t head = 0, tail = 0;
            if (length >= 8) {
                memcpy(&head, name.data(), 8);
                memcpy(&tail, name.data() + length - 8, 8);
            } else {
                memcpy(&head, name.data(), length);
            }
            uint64_t hash = (head ^ (tail * 0xC2B2AE3D27D4EB4Full) ^ length) * 0x9E3779B97F4A7C15ull;
            for (unsigned i = (unsigned) (hash >> (64 - SIZE_LOG2)); ; i = (i + 1) & (SIZE - 1)) {
                Entry &entry = entries[i];
                if (entry.length == length && !memcmp(entry.bytes, name.data(), length)) {
                    return &entry;
                }
                if (!entry.length) {
                    if (count == SIZE / 2) {
                        return nullptr;
                    }
                    count++;
                    entry.length = (uint8_t) length;
                    entry.usualCapitals = usualCapitals(name);
                    memcpy(entry.bytes, name.data(), length);
                    entry.string.Reset(isolate, newUtf8String(isolate, name, NewStringType::kInternalized));
                    return &entry;
                }
            }
        }

        Local<String> get(Isolate *isolate, std::string_view name, uint64_t capitals) {
            if (Entry *entry = find(isolate, name)) {
                unusual |= capitals ^ entry->usualCapitals;
                return entry->string.Get(isolate);
            }
            unusual |= capitals ^ usualCapitals(name);
            return newUtf8String(isolate, name, NewStringType::kInternalized);
        }

        /* The capitals of all names of a request: 8 characters for each, or none at all if no name has any */
        UWS_HTTP_NOINLINE Local<String> getCapitals(Isolate *isolate, uWS::HttpRequest *req) {
            uint64_t capitals[UWS_HTTP_MAX_HEADERS_COUNT];
            uint64_t any = 0;
            size_t length = 0;
            for (auto header = req->begin(); header != req->end(); ++header) {
                any |= capitals[length++] = header.capitals();
            }
            if (!any) {
                return String::Empty(isolate);
            }
            std::string_view characters((char *) capitals, length * sizeof(capitals[0]));
            if (characters != lastCapitals) {
                lastCapitals = characters;
                lastCapitalsString.Reset(isolate, String::NewFromOneByte(isolate, (const uint8_t *) characters.data(), NewStringType::kNormal, (int) characters.length()).ToLocalChecked());
            }
            return lastCapitalsString.Get(isolate);
        }
    };

    /* The Content-Type, if any, and the Content-Length of a request whose headers say no more of its body: it has each of the
     * two once, and no Transfer-Encoding, Content-Encoding or Expect. Else the length is -1 */
    struct DeclaredBody {
        std::string_view type;
        double length = -1;
    };

    template <typename Request>
    static DeclaredBody getDeclaredBody(Request *req) {
        DeclaredBody declared;
        std::string_view length;
        for (auto header = req->begin(); header != req->end(); ++header) {
            auto [name, value] = *header;
            if (name == "content-type" || name == "content-length") {
                std::string_view &field = name == "content-type" ? declared.type : length;
                if (field.data()) {
                    return {};
                }
                field = value;
            } else if (name == "transfer-encoding" || name == "content-encoding" || name == "expect") {
                return {};
            }
        }
        /* So many digits are exact in a double */
        if (length.empty() || length.length() > 15) {
            return {};
        }
        declared.length = 0;
        for (char c : length) {
            declared.length = declared.length * 10 + (c - '0');
        }
        return declared;
    }

    /* Takes nothing, returns all headers in one array: [key0, value0, key1, value1, ...] in the order
     * they came, with the keys forEach gives. The values are Latin-1, one character per byte, as Node.js
     * gives them in http: a copy, where forEach decodes UTF-8. With capitals, there is one more item where
     * a key did not come with the usual ones, what getCapitals gives */
    template <int QUIC, bool WITH_CAPITALS>
    static void req_getHeaders(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            HeaderNames *names = (HeaderNames *) Local<External>::Cast(args.Data())->Value();
            auto newValue = [isolate](std::string_view value) {
                return String::NewFromOneByte(isolate, (const uint8_t *) value.data(), NewStringType::kNormal, (int) value.length()).ToLocalChecked();
            };
            /* Room for what requests have, and for their capitals: the headers of a rare one with more are added one by one */
            Local<Value> elements[201];
            uint32_t length = 0;
            names->unusual = 0;
            auto header = req->begin();
            for (; length < 200 && header != req->end(); ++header) {
                elements[length++] = names->get(isolate, (*header).first, header.capitals());
                elements[length++] = newValue((*header).second);
            }
            bool isWhole = !(header != req->end());
            if (WITH_CAPITALS && isWhole && names->unusual) {
                elements[length++] = names->getCapitals(isolate, req);
            }
            Local<Array> headers = Array::New(isolate, elements, length);
            if (!isWhole) [[unlikely]] {
                Local<Context> context = isolate->GetCurrentContext();
                for (; header != req->end(); ++header) {
                    headers->Set(context, length++, names->get(isolate, (*header).first, header.capitals())).Check();
                    headers->Set(context, length++, newValue((*header).second)).Check();
                }
                if (WITH_CAPITALS && names->unusual) {
                    headers->Set(context, length, names->getCapitals(isolate, req)).Check();
                }
            }
            args.GetReturnValue().Set(headers);
        }
    }

    /* Takes nothing, returns the items of getHeaders() joined into one string with NUL between them:
     * "key0\0value0\0key1\0value1...", "" for no header. One string, where getHeaders() makes one per key
     * and value, for headers that are kept in case they are read later. uWS takes no NUL in a key or a
     * value, so split('\0') gives the items back. With capitals, the items are behind the number of keys in
     * two characters, the lower one first, and the capitals of each key in 8. The two highest bits of the number tell
     * whether a key begins with if-, as those of a conditional request do (0x80 of the second character), and whether one
     * is content-length or transfer-encoding, as of a request with a body (0x40) */
    template <bool WITH_CAPITALS, class REQ>
    static Local<String> joinedHeaders(Isolate *isolate, REQ *req) {
        /* the length first, then the items into a buffer on the stack, or for headers of more than 4 kB (uWS
         * takes up to 16 kB, UWS_HTTP_MAX_HEADERS_SIZE) one on the heap */
        size_t length = 0, count = 0;
        for (auto header = req->begin(); header != req->end(); ++header) {
            length += (length != 0) + (*header).first.length() + 1 + (*header).second.length();
            count++;
        }
        size_t prefix = WITH_CAPITALS ? 2 + 8 * count : 0;
        length += prefix;
        char stack[4096];
        std::string heap;
        char *joined = stack;
        if (length > sizeof(stack)) {
            heap.resize(length);
            joined = heap.data();
        }
        char *at = joined + prefix;
        char *capitals = joined + 2;
        BodyAndConditions has;
        for (auto header = req->begin(); header != req->end(); ++header) {
            if (at != joined + prefix) {
                *at++ = '\0';
            }
            if constexpr (WITH_CAPITALS) {
                uint64_t ofName = header.capitals();
                memcpy(capitals, &ofName, 8);
                capitals += 8;
                has.look((*header).first);
            }
            memcpy(at, (*header).first.data(), (*header).first.length());
            at += (*header).first.length();
            *at++ = '\0';
            memcpy(at, (*header).second.data(), (*header).second.length());
            at += (*header).second.length();
        }
        if constexpr (WITH_CAPITALS) {
            joined[0] = (char) count;
            joined[1] = (char) (count >> 8 | has.flags());
        }
        return String::NewFromOneByte(isolate, (const uint8_t *) joined, NewStringType::kNormal, (int) length).ToLocalChecked();
    }

    /* What the number of the keys tells of them, see joinedHeaders() */
    struct BodyAndConditions {
        bool isConditional = false, hasBody = false;

        void look(std::string_view name) {
            isConditional |= name.length() > 3 && !memcmp(name.data(), "if-", 3);
            hasBody |= name == "content-length" || name == "transfer-encoding";
        }

        unsigned flags() const {
            return (isConditional ? 0x80 : 0) | (hasBody ? 0x40 : 0);
        }
    };

    /* The same for the layer of Express, which gets it with every request and reads it for few: behind the number of the keys
     * and their capitals are the lines of the headers in one piece, as they lie in the buffer they came in, the names in
     * lower case. 0x20 of the second character tells these from the items, and 0x40 also stands for an Expect */
    static Local<String> expressHeaders(Isolate *isolate, uWS::HttpRequest *req, bool *declaresBody = nullptr) {
        static_assert(UWS_HTTP_MAX_HEADERS_COUNT < 0x1000);
        uint64_t capitals[UWS_HTTP_MAX_HEADERS_COUNT];
        size_t count = 0;
        const char *lines = (*req->begin()).first.data(), *end = lines;
        BodyAndConditions has;
        for (auto header = req->begin(); header != req->end(); ++header) {
            auto [name, value] = *header;
            capitals[count++] = header.capitals();
            end = value.data() + value.length();
            has.look(name);
            has.hasBody |= name == "expect";
        }
        if (declaresBody) {
            *declaresBody = has.hasBody;
        }
        const size_t prefix = 2 + sizeof(uint64_t) * count, length = prefix + (end - lines);
        char stack[4096];
        std::string heap;
        char *joined = stack;
        if (length > sizeof(stack)) {
            heap.resize(length);
            joined = heap.data();
        }
        joined[0] = (char) count;
        joined[1] = (char) (count >> 8 | 0x20 | has.flags());
        if (count) {
            memcpy(joined + 2, capitals, prefix - 2);
            memcpy(joined + prefix, lines, end - lines);
        }
        return String::NewFromOneByte(isolate, (const uint8_t *) joined, NewStringType::kNormal, (int) length).ToLocalChecked();
    }

    template <int QUIC, bool WITH_CAPITALS>
    static void req_getJoinedHeaders(const FunctionCallbackInfo<Value> &args) {
        if (auto *req = getHttpRequest<QUIC>(args)) {
            args.GetReturnValue().Set(joinedHeaders<WITH_CAPITALS>(args.GetIsolate(), req));
        }
    }

    /* (the headers of HTTP/3 do not come as lines) */
    template <int QUIC>
    static void req_getExpressHeaders(const FunctionCallbackInfo<Value> &args) {
        if (auto *req = getHttpRequest<QUIC>(args)) {
            if constexpr (QUIC == 2) {
                args.GetReturnValue().Set(joinedHeaders<true>(args.GetIsolate(), req));
            } else {
                args.GetReturnValue().Set(expressHeaders(args.GetIsolate(), req));
            }
        }
    }

    /* The objects that getHeadersObject() makes. The requests of a client, and of all clients of a kind, have the same keys
     * in the same order: each such list is kept with a template of V8, which makes an object that has them in one go,
     * where adding them one by one takes twice as long as the strings of the values. Open addressing in a table per
     * isolate, never filled beyond half, as HeaderNames, which tells the keys apart */
    struct HeaderObjects {
        static constexpr unsigned SIZE_LOG2 = 8;
        static constexpr unsigned SIZE = 1 << SIZE_LOG2;
        static constexpr size_t MAX_KEYS = 64;
        struct Kind {
            Global<DictionaryTemplate> object;
            uint8_t length = 0;
            /* By their entries in names */
            uint8_t keys[MAX_KEYS];
        };
        /* The names whose values most requests have in common, whoever sends them, and which tell nothing secret: no other value
         * is kept behind its request */
        static constexpr std::string_view repeating[] = {
            "host", "connection", "user-agent", "accept", "accept-encoding", "accept-language", "content-type", "cache-control",
            "pragma", "upgrade-insecure-requests", "priority", "te", "dnt", "sec-gpc", "sec-fetch-dest", "sec-fetch-mode",
            "sec-fetch-site", "sec-fetch-user", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "x-forwarded-proto"
        };
        static constexpr size_t MAX_VALUE_LENGTH = 256;
        struct Value {
            Global<String> string;
            std::string bytes;
            /* How many others came */
            uint8_t others = 0;
        };
        HeaderNames names;
        /* By the entry in names: which of values, from 1, or 0 */
        uint8_t valueOf[HeaderNames::SIZE] = {};
        Value values[sizeof(repeating) / sizeof(repeating[0])];
        Kind kinds[SIZE];
        unsigned count = 0;

        HeaderObjects(Isolate *isolate) {
            for (size_t i = 0; i < sizeof(repeating) / sizeof(repeating[0]); i++) {
                valueOf[names.find(isolate, repeating[i]) - names.entries] = (uint8_t) (i + 1);
            }
            for (std::string_view name : HeaderNames::common) {
                names.find(isolate, name);
            }
        }

        /* The value of a header, Latin-1. The string of a repeating one is handed out again for the same bytes. Keeping one
         * costs more than making it, so of the values that differ only one in 16 takes its place */
        Local<String> getValue(Isolate *isolate, uint8_t key, std::string_view bytes) {
            Value *value = valueOf[key] ? &values[valueOf[key] - 1] : nullptr;
            if (value && bytes.length() && bytes == value->bytes) {
                return value->string.Get(isolate);
            }
            Local<String> string = String::NewFromOneByte(isolate, (const uint8_t *) bytes.data(), NewStringType::kNormal, (int) bytes.length()).ToLocalChecked();
            if (value && bytes.length() <= MAX_VALUE_LENGTH && value->others++ % 16 == 0) {
                value->bytes = bytes;
                value->string.Reset(isolate, string);
            }
            return string;
        }

        /* Whether an object has these keys each once and in this order: an index of an array goes in front of others, and
         * __proto__ is no property. Node.js makes an array of set-cookie */
        bool isPlain(const uint8_t *keys, size_t length) {
            bool seen[HeaderNames::SIZE] = {};
            for (size_t i = 0; i < length; i++) {
                HeaderNames::Entry &entry = names.entries[keys[i]];
                std::string_view key(entry.bytes, entry.length);
                if (seen[keys[i]] || (key[0] >= '0' && key[0] <= '9') || key == "__proto__" || key == "set-cookie") {
                    return false;
                }
                seen[keys[i]] = true;
            }
            return true;
        }

        /* The template for a list of keys, made while there is room, or nullptr */
        Global<DictionaryTemplate> *find(Isolate *isolate, const uint8_t *keys, size_t length, uint64_t hash) {
            for (unsigned i = (unsigned) (hash >> (64 - SIZE_LOG2)); ; i = (i + 1) & (SIZE - 1)) {
                Kind &kind = kinds[i];
                if (kind.length == length && !memcmp(kind.keys, keys, length)) {
                    return &kind.object;
                }
                if (!kind.length) {
                    if (count == SIZE / 2 || !isPlain(keys, length)) {
                        return nullptr;
                    }
                    std::string_view texts[MAX_KEYS];
                    for (size_t k = 0; k < length; k++) {
                        HeaderNames::Entry &entry = names.entries[keys[k]];
                        texts[k] = std::string_view(entry.bytes, entry.length);
                    }
                    count++;
                    kind.length = (uint8_t) length;
                    memcpy(kind.keys, keys, length);
                    kind.object.Reset(isolate, DictionaryTemplate::New(isolate, MemorySpan<const std::string_view>(texts, length)));
                    return &kind.object;
                }
            }
        }
    };

    /* Returns the headers that next(key, value) gives one after another, until it returns false, as an object, { key: value }
     * in the order they came. Or undefined, where there are none, more than 64 or one that the object would not have as it
     * came, and for one more list of keys than there is room for */
    template <class NEXT>
    static void returnHeadersObject(const FunctionCallbackInfo<Value> &args, NEXT &&next) {
        Isolate *isolate = args.GetIsolate();
        HeaderObjects *objects = (HeaderObjects *) Local<External>::Cast(args.Data())->Value();
        MaybeLocal<Value> values[HeaderObjects::MAX_KEYS];
        uint8_t keys[HeaderObjects::MAX_KEYS];
        uint64_t hash = 0;
        size_t count = 0;
        for (std::string_view key, value; next(key, value); count++) {
            HeaderNames::Entry *entry = count < HeaderObjects::MAX_KEYS ? objects->names.find(isolate, key) : nullptr;
            if (!entry) {
                return;
            }
            keys[count] = (uint8_t) (entry - objects->names.entries);
            hash = (hash ^ keys[count]) * 0x9E3779B97F4A7C15ull;
            values[count] = objects->getValue(isolate, keys[count], value);
        }
        if (Global<DictionaryTemplate> *object = !count ? nullptr : objects->find(isolate, keys, count, hash)) {
            args.GetReturnValue().Set(object->Get(isolate)->NewInstance(isolate->GetCurrentContext(), MemorySpan<MaybeLocal<Value>>(values, count)));
        }
    }

    /* The headers of a request, one after another as next(key, value) */
    template <class REQUEST>
    static auto headersOf(REQUEST *req) {
        return [req, header = req->begin()](std::string_view &key, std::string_view &value) mutable {
            if (!(header != req->end())) {
                return false;
            }
            std::tie(key, value) = *header;
            ++header;
            return true;
        };
    }

    template <int QUIC>
    static void req_getHeadersObject(const FunctionCallbackInfo<Value> &args) {
        if (auto *req = getHttpRequest<QUIC>(args)) {
            returnHeadersObject(args, headersOf(req));
        }
    }

    /* The same of what getJoinedHeadersWithCapitals or getExpressHeaders returned, for when the request is gone. None where it
     * is no such string */
    struct JoinedHeaders {
        char stack[4096];
        std::string heap;
        char *bytes = stack;
        size_t length = 0, at = 0, count = 0;
        bool isLines = false;
        /* Of lines the one name to stop at, if any */
        std::string_view wanted;

        JoinedHeaders(Isolate *isolate, Local<Value> value) {
            if (!value->IsString() || !value.As<String>()->IsOneByte() || value.As<String>()->Length() < 2) {
                return;
            }
            Local<String> joined = value.As<String>();
            length = joined->Length();
            if (length > sizeof(stack)) {
                heap.resize(length);
                bytes = heap.data();
            }
#if (V8_MAJOR_VERSION >= 13)
            joined->WriteOneByteV2(isolate, 0, (uint32_t) length, (uint8_t *) bytes);
#else
            joined->WriteOneByte(isolate, (uint8_t *) bytes, 0, (int) length, String::NO_NULL_TERMINATION);
#endif
            const unsigned flags = (uint8_t) bytes[1];
            isLines = flags & 0x20;
            count = (uint8_t) bytes[0] | (flags & 0x0f) << 8;
            at = 2 + sizeof(uint64_t) * count;
        }

        bool operator()(std::string_view &key, std::string_view &value) {
            if (isLines) {
                return nextLine(key, value);
            }
            /* Each item up to the next NUL, the last one up to the end */
            const char *keyEnd = at < length ? (const char *) memchr(bytes + at, 0, length - at) : nullptr;
            if (!keyEnd) {
                return false;
            }
            key = std::string_view(bytes + at, keyEnd - bytes - at);
            at = keyEnd - bytes + 1;
            const char *valueEnd = (const char *) memchr(bytes + at, 0, length - at);
            size_t end = valueEnd ? valueEnd - bytes : length;
            value = std::string_view(bytes + at, end - at);
            at = end + 1;
            return true;
        }

        /* A name up to the ":", and the value without the blanks around it, as uWS gives them */
        bool nextLine(std::string_view &key, std::string_view &value) {
            if (wanted.length()) {
                while (at + wanted.length() < length && (memcmp(bytes + at, wanted.data(), wanted.length()) || bytes[at + wanted.length()] != ':')) {
                    const char *lineEnd = (const char *) memchr(bytes + at, '\r', length - at);
                    at = lineEnd ? lineEnd - bytes + 2 : length;
                }
            }
            const char *colon = at < length ? (const char *) memchr(bytes + at, ':', length - at) : nullptr;
            if (!colon) {
                return false;
            }
            const char *from = colon + 1, *end = bytes + length;
            const char *lineEnd = (const char *) memchr(from, '\r', end - from);
            const char *to = lineEnd ? lineEnd : end;
            key = std::string_view(bytes + at, colon - bytes - at);
            at = std::min<size_t>(to - bytes + 2, length);
            while (from < to && (unsigned char) *from < 33) {
                from++;
            }
            while (from < to && (unsigned char) to[-1] < 33) {
                to--;
            }
            value = std::string_view(from, to - from);
            return true;
        }
    };

    static void getHeadersObject(const FunctionCallbackInfo<Value> &args) {
        returnHeadersObject(args, JoinedHeaders(args.GetIsolate(), args[0]));
    }

    /* Of the same string, [key, value, ...] in the order they came, with true the keys as they came. Undefined of what is no
     * string */
    static void getHeaderList(const FunctionCallbackInfo<Value> &args) {
        if (!args[0]->IsString()) {
            return;
        }
        Isolate *isolate = args.GetIsolate();
        HeaderNames &names = ((HeaderObjects *) Local<External>::Cast(args.Data())->Value())->names;
        const bool isSpelled = args[1]->BooleanValue(isolate);
        JoinedHeaders headers(isolate, args[0]);
        std::vector<Local<Value>> elements;
        elements.reserve(2 * headers.count);
        for (std::string_view key, value; elements.size() < 2 * headers.count && headers(key, value); ) {
            uint64_t capitals;
            memcpy(&capitals, headers.bytes + 2 + sizeof(capitals) * (elements.size() / 2), sizeof(capitals));
            if (isSpelled) {
                std::string spelled(key);
                for (size_t i = 0; i < spelled.length() && i < 64; i++) {
                    spelled[i] ^= (char) ((capitals >> i & 1) << 5);
                }
                elements.push_back(newUtf8String(isolate, spelled));
            } else {
                elements.push_back(names.get(isolate, key, capitals));
            }
            elements.push_back(String::NewFromOneByte(isolate, (const uint8_t *) value.data(), NewStringType::kNormal, (int) value.length()).ToLocalChecked());
        }
        args.GetReturnValue().Set(Array::New(isolate, elements.data(), elements.size()));
    }

    /* The data of the functions that make those objects */
    static Local<External> initHeaderObjects(Isolate *isolate) {
        HeaderObjects *objects = new HeaderObjects(isolate);
        node::AddEnvironmentCleanupHook(isolate, [](void *objects) {
            delete (HeaderObjects *) objects;
        }, objects);
        return External::New(isolate, objects);
    }

    template <int QUIC>
    static void req_getFullUrl(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            args.GetReturnValue().Set(newUtf8String(isolate, req->getFullUrl()));
        }
    }

    /* Takes nothing, returns whether this is an HTTP/1.0 request */
    template <int QUIC>
    static void req_isAncient(const FunctionCallbackInfo<Value> &args) {
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            args.GetReturnValue().Set(req->isAncient());
        }
    }

    /* Copies a body into a TypedArray or DataView. Returns false, with nothing copied, when it does not fit */
    static bool copyBody(Local<ArrayBufferView> target, std::string_view body) {
        if (body.length() > target->ByteLength()) {
            return false;
        }
        if (body.length()) {
            memcpy((char *) target->Buffer()->Data() + target->ByteOffset(), body.data(), body.length());
        }
        return true;
    }

    /* Takes nothing, returns the whole body as a new ArrayBuffer when all of it came in with the head
     * (an empty one for a request without a body), else undefined: when it is chunked or some of it
     * is still to come, onData is the way to it. Takes a TypedArray or DataView to copy the body into
     * instead, and returns its length then, or undefined, with nothing copied, when it is not all here
     * or does not fit: a new ArrayBuffer costs more than the copy of a small body does */
    template <int QUIC>
    static void req_getBody(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<QUIC>(args);
        if (req) {
            if (args.Length() > 0 && !args[0]->IsUndefined()) {
                if (!args[0]->IsArrayBufferView()) {
                    args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.HttpRequest.getBody takes a TypedArray or DataView to copy the body into, or nothing.", NewStringType::kNormal).ToLocalChecked())));
                    return;
                }
                std::optional<std::string_view> body = req->getBody();
                if (body && copyBody(args[0].As<ArrayBufferView>(), *body)) {
                    args.GetReturnValue().Set((double) body->length());
                }
                return;
            }
            std::optional<std::string_view> body = req->getBody();
            if (body) {
                args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, (void *) body->data(), body->length()));
            }
        }
    }

    /* What req.collectBody() has put together of a body: the parts before the last, and during the call that says that all of
     * it is here the last one, where it is still the only one */
    struct CollectedBody {
        std::string parts;
        std::string_view last;
        bool isWhole = false;
        bool isHeld = false;

        bool hasOnlyAscii() const {
            /* Stop at the first group with a non-ASCII byte. */
            for (size_t i = 0; i < parts.length(); i += 4096) {
                if (!isAscii(parts.data() + i, std::min<size_t>(4096, parts.length() - i))) {
                    return false;
                }
            }
            return true;
        }

        void add(std::string_view data, uint64_t remaining) {
            isWhole = !remaining;
            if (!remaining && parts.empty()) {
                last = data;
                return;
            }
            size_t length = parts.length() + data.length();
            if (length > parts.capacity()) {
                /* At most twice what is here, and never more than is declared: that may be much, and never come */
                parts.reserve((size_t) std::min<uint64_t>(2 * length, length + remaining));
            }
            parts.append(data);
        }
    };

    /* Internal field 2 of what req.onData() and req.collectBody() return */
    static CollectedBody *getCollected(const Local<Object> &body) {
        return (CollectedBody *) getInternalPointer(body, 2);
    }

    static void dropCollected(const Local<Object> &body) {
        CollectedBody *collected = getCollected(body);
        if (collected && !collected->isHeld) {
            setInternalPointer(body, nullptr, 2);
            delete collected;
        }
    }

    /* Calls a handler that is told that all of a body is here */
    static void tellOfBody(PerContextData *perContextData, Local<Function> handler) {
        perContextData->tellsOfBody = true;
        CallJS(perContextData->isolate, handler, 0, nullptr);
        perContextData->tellsOfBody = false;
    }

    /* For the layer of Express: whether such a handler runs, or what it left. What is answered meanwhile is sent after it */
    static void isTellingOfBody(const FunctionCallbackInfo<Value> &args) {
        args.GetReturnValue().Set(((PerContextData *) Local<External>::Cast(args.Data())->Value())->tellsOfBody);
    }

    /* What req.onData() and req.collectBody() have uWS call: gives the parts to the handler in internal field 1 of the object
     * that these returned, or collects them, and takes the response out of its field 0 when there is no more to come, or the
     * connection is gone. 16 bytes that move without throwing: MoveOnlyFunction stores them inline */
    template <int SSL>
    struct BodyReceiver {
        NoexceptPersistent<Object> bodyObject;
        PerContextData *perContextData;

        BodyReceiver(PerContextData *perContextData, Local<Object> bodyObject) : bodyObject(perContextData->isolate, bodyObject), perContextData(perContextData) {}
        BodyReceiver(BodyReceiver &&) noexcept = default;
        ~BodyReceiver() {
            if (!bodyObject.IsEmpty()) {
                Isolate *isolate = perContextData->isolate;
                HandleScope hs(isolate);
                Local<Object> body = bodyObject.Get(isolate);
                setInternalPointer(body, nullptr);
                dropCollected(body);
            }
        }

        void operator()(std::string_view data, uint64_t maxRemainingBodyLength) {
            Isolate *isolate = perContextData->isolate;
            HandleScope hs(isolate);

            Local<Object> body = bodyObject.Get(isolate);
            if (CollectedBody *collected = getCollected(body)) {
                collected->add(data, maxRemainingBodyLength);
                if (!maxRemainingBodyLength) {
                    /* The receiver may be destroyed by the callback. */
                    PerContextData *context = perContextData;
                    Local<Function> handler = body->GetInternalField(1).As<Value>().As<Function>();
                    tellOfBody(context, handler);
                    collected = getCollected(body);
                    if (collected && collected->isHeld) {
                        /* Where nextTick did not run in the first call, settle the body now. */
                        tellOfBody(context, handler);
                        if (CollectedBody *held = getCollected(body)) {
                            held->isHeld = false;
                        }
                    }
                    /* The last part is in the memory of uWS, which reads on into it */
                    dropCollected(body);
                }
                return;
            }

            Local<ArrayBuffer> dataArrayBuffer = ArrayBuffer_New(isolate, (void *) data.data(), data.length());

            Local<Value> argv[3] = {dataArrayBuffer, Boolean::New(isolate, maxRemainingBodyLength == 0)};
            int argc = 2;
            if (maxRemainingBodyLength == 0) {
                if (auto *trailers = ((uWS::HttpResponse<SSL> *) getInternalPointer(body))->getTrailers()) {
                    argv[argc++] = fieldsArray(isolate, *trailers);
                }
            }
            CallJS(isolate, body->GetInternalField(1).As<Value>().As<Function>(), argc, argv);

            dataArrayBuffer->Detach();
        }
    };

    /* Has uWS give the body to handler, or collect it for it. Returns the object for it. No call comes when the connection is
     * closed or was upgraded */
    template <int SSL>
    static void receiveBody(const FunctionCallbackInfo<Value> &args, Local<Value> handler, bool collects) {
        Isolate *isolate = args.GetIsolate();
        PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();
        Local<Object> bodyObject = perContextData->bodyTemplate[SSL].Get(isolate)->Clone();
        auto *res = (uWS::HttpResponse<SSL> *) perContextData->resTemplatePointer[SSL];
        if (res && !us_socket_is_closed(SSL, (us_socket_t *) res)) {
            setInternalPointer(bodyObject, res);
            bodyObject->SetInternalField(1, handler);
            if (collects) {
                setInternalPointer(bodyObject, new CollectedBody, 2);
            }
            res->onDataV2(BodyReceiver<SSL>(perContextData, bodyObject));
        }
        args.GetReturnValue().Set(bodyObject);
    }

    /* Takes a function, which gets the body as with res.onData, also when the response is sent
     * already. Returns an object to pause and resume the body with, which the end of the response does not
     * invalidate */
    template <int SSL>
    static void req_onData(const FunctionCallbackInfo<Value> &args) {
        if (getHttpRequest<false>(args) && !notAFunction(args, 0)) {
            receiveBody<SSL>(args, args[0], false);
        }
    }

    /* Takes a number of bytes and a function. Returns an object as req.onData() does, and calls the function, without
     * arguments, when the whole body can be taken from that (take), however many parts it came in. Returns undefined, and does
     * nothing, unless the request has a Content-Length, of no more than that number */
    template <int SSL>
    static void req_collectBody(const FunctionCallbackInfo<Value> &args) {
        /* Read first: a valueOf may do anything */
        double maxSize;
        if (!args[0]->NumberValue(args.GetIsolate()->GetCurrentContext()).To(&maxSize)) {
            return;
        }
        auto *req = getHttpRequest<false>(args);
        if (!req || notAFunction(args, 1)) {
            return;
        }
        /* The parser has checked that it is digits, of a number that fits */
        std::string_view contentLength = req->getHeader("content-length");
        uint64_t length = 0;
        std::from_chars(contentLength.data(), contentLength.data() + contentLength.length(), length);
        if (contentLength.length() && (double) length <= maxSize) {
            receiveBody<SSL>(args, args[1], true);
        }
    }

    /* For the layer of Express. Takes the length of the body, a TypedArray or DataView to copy it into or undefined for a new
     * ArrayBuffer, and a function, which is called without arguments when onData would have got the last part. Returns the
     * body, or undefined, with nothing done, when it is not all here or of another length */
    template <int SSL>
    static void req_takeBody(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        auto *req = getHttpRequest<false>(args);
        if (!req || notAFunction(args, 2)) {
            return;
        }
        std::optional<std::string_view> body = req->getBody();
        if (!body || !args[0]->IsNumber() || (double) body->length() != args[0].As<Number>()->Value()) {
            return;
        }
        if (!args[1]->IsArrayBufferView()) {
            args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, (void *) body->data(), body->length()));
        } else if (copyBody(args[1].As<ArrayBufferView>(), *body)) {
            args.GetReturnValue().Set(args[1]);
        } else {
            return;
        }
        PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();
        auto *res = (uWS::HttpResponse<SSL> *) perContextData->resTemplatePointer[SSL];
        if (res && !us_socket_is_closed(SSL, (us_socket_t *) res)) {
            /* 16 bytes that move without throwing: MoveOnlyFunction stores them inline */
            res->onDataV2([handler = NoexceptPersistent<Function>(isolate, args[2].As<Function>()), perContextData](std::string_view, uint64_t maxRemainingBodyLength) {
                if (!maxRemainingBodyLength) {
                    HandleScope hs(perContextData->isolate);
                    tellOfBody(perContextData, handler.Get(perContextData->isolate));
                }
            });
        }
    }

    /* Takes nothing, returns the object of the connection as res.getConnection() does, also when the response is sent
     * already. Returns undefined when the connection is closed or was upgraded */
    template <int SSL>
    static void req_getConnection(const FunctionCallbackInfo<Value> &args) {
        if (!getHttpRequest<false>(args)) {
            return;
        }
        PerContextData *perContextData = (PerContextData *) Local<External>::Cast(args.Data())->Value();
        auto *res = (uWS::HttpResponse<SSL> *) perContextData->resTemplatePointer[SSL];
        if (res && !us_socket_is_closed(SSL, (us_socket_t *) res)) {
            args.GetReturnValue().Set(HttpConnectionWrapper::getObject(perContextData, res));
        }
    }

    /* Takes nothing, returns this. Does nothing when the last part has come or the connection is gone */
    template <int SSL>
    static void body_pause(const FunctionCallbackInfo<Value> &args) {
        auto *res = (uWS::HttpResponse<SSL> *) getInternalPointer(args.This());
        if (res) {
            res->pause();
        }
        args.GetReturnValue().Set(args.This());
    }

    /* As body_pause */
    template <int SSL>
    static void body_resume(const FunctionCallbackInfo<Value> &args) {
        auto *res = (uWS::HttpResponse<SSL> *) getInternalPointer(args.This());
        if (res) {
            res->resume();
        }
        args.GetReturnValue().Set(args.This());
    }

    /* Takes what was collected since the last call: returns it as an ArrayBuffer, or copies it into the TypedArray or DataView
     * given and returns its length. Returns undefined, and leaves it, when it does not fit, and when nothing is collected */
    static void body_take(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        bool hasTarget = args.Length() > 0 && !args[0]->IsUndefined();
        if (hasTarget && !args[0]->IsArrayBufferView()) {
            args.GetReturnValue().Set(isolate->ThrowException(v8::Exception::TypeError(String::NewFromUtf8(isolate, "uWS.HttpRequestBody.take takes a TypedArray or DataView to copy the body into, or nothing.", NewStringType::kNormal).ToLocalChecked())));
            return;
        }
        CollectedBody *collected = getCollected(args.This());
        if (!collected) {
            return;
        }
        std::string &parts = collected->parts;
        if (hasTarget) {
            std::string_view body = parts.empty() ? collected->last : parts;
            if (!copyBody(args[0].As<ArrayBufferView>(), body)) {
                return;
            }
            args.GetReturnValue().Set((double) body.length());
            parts.clear();
        } else if (parts.empty()) {
            args.GetReturnValue().Set(ArrayBuffer_NewCopy(isolate, (void *) collected->last.data(), collected->last.length()));
        } else {
            /* The ArrayBuffer gets the memory itself */
            auto *memory = new std::string(std::move(parts));
            args.GetReturnValue().Set(ArrayBuffer::New(isolate, ArrayBuffer::NewBackingStore(memory->data(), memory->length(), [](void *, size_t, void *memory) {
                delete (std::string *) memory;
            }, memory)));
            parts.clear();
        }
        collected->last = {};
        collected->isHeld = false;
    }

    /* Keep a complete body in its own memory through the final callback, even if the connection closes.
     * A body that came in one part is a view of memory owned by uWS and cannot be held. */
    static void body_hold(const FunctionCallbackInfo<Value> &args) {
        CollectedBody *collected = getCollected(args.This());
        if (collected && collected->isWhole && !collected->parts.empty() && args[0]->IsNumber() &&
            (double) collected->parts.length() == args[0].As<Number>()->Value() && (!args[1]->IsTrue() || collected->hasOnlyAscii())) {
            collected->isHeld = true;
            args.GetReturnValue().Set(true);
        }
    }

    /* Give a reader the size of the buffered parts and release their memory when the client has gone. */
    static void body_drop(const FunctionCallbackInfo<Value> &args) {
        CollectedBody *collected = getCollected(args.This());
        if (collected && args[0]->IsNumber() && (double) collected->parts.length() >= args[0].As<Number>()->Value()) {
            args.GetReturnValue().Set((double) collected->parts.length());
            std::string().swap(collected->parts);
        }
    }

    /* Decode as Buffer.toString() does, optionally leaving non-ASCII bytes to the Buffer path. */
    static void body_text(const FunctionCallbackInfo<Value> &args) {
        Isolate *isolate = args.GetIsolate();
        CollectedBody *collected = getCollected(args.This());
        if (!collected || collected->parts.empty() || collected->parts.length() > (size_t) String::kMaxLength ||
            (args[0]->IsTrue() && !collected->hasOnlyAscii())) {
            return;
        }
        const std::string &body = collected->parts;
#if V8_MAJOR_VERSION >= 13
        Local<Value> text;
        if (node::TryEncode(isolate, body.data(), body.length(), node::UTF8).ToLocal(&text)) {
            args.GetReturnValue().Set(text);
            collected->isHeld = false;
        }
#else
        args.GetReturnValue().Set(node::Encode(isolate, body.data(), body.length(), node::UTF8));
        collected->isHeld = false;
#endif
    }

    /* Takes a function, which gets the parts from now on, as with req.onData(). What was collected and not taken is dropped */
    static void body_onData(const FunctionCallbackInfo<Value> &args) {
        if (notAFunction(args, 0)) {
            return;
        }
        dropCollected(args.This());
        args.This()->SetInternalField(1, args[0]);
        args.GetReturnValue().Set(args.This());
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
                /* The usual index is read without the conversion a number in general needs. One past what
                 * getParameter(unsigned short) takes has none, where it would wrap around */
                uint32_t index = Local<Uint32>::Cast(args[0])->Value();
                parameter = index <= 0xffff ? req->getParameter((unsigned short) index) : std::string_view();
            } else if (args[0]->IsNumber()) {
                uint32_t index = args[0]->Uint32Value(isolate->GetCurrentContext()).FromMaybe(0);
                parameter = index <= 0xffff ? req->getParameter((unsigned short) index) : std::string_view();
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

    /* Returns the value of the header with the name in args[0], in lower case, of those that next(key, value) gives: as Node.js
     * has it for most names, the values of one that came more than once joined with ", ", and undefined where there is none.
     * Of If-Modified-Since Node.js takes the first */
    template <class NEXT>
    static void returnField(const FunctionCallbackInfo<Value> &args, NEXT &&next) {
        std::string_view value;
        std::string joined;
        bool isKey = withKey(args, [&](std::string_view name) {
            if constexpr (requires { next.wanted; }) {
                next.wanted = name;
            }
            for (std::string_view key, each; next(key, each); ) {
                if (key != name) {
                    continue;
                }
                if (!value.data()) {
                    value = each;
                    if (name == "if-modified-since") {
                        break;
                    }
                } else {
                    joined = std::string(value).append(", ").append(each);
                    value = joined;
                }
            }
        });
        if (isKey && value.data()) {
            args.GetReturnValue().Set(String::NewFromOneByte(args.GetIsolate(), (const uint8_t *) value.data(), NewStringType::kNormal, (int) value.length()).ToLocalChecked());
        }
    }

    template <int QUIC>
    static void req_getField(const FunctionCallbackInfo<Value> &args) {
        if (auto *req = getHttpRequest<QUIC>(args)) {
            returnField(args, headersOf(req));
        }
    }

    /* For req.fresh of Express: the value of If-None-Match where it came once, without If-Modified-Since and without a
     * Cache-Control that has "no-cache" in it, the only one that fresh() heeds (a reload sends max-age=0); else undefined */
    template <int QUIC>
    static void req_getLoneNoneMatch(const FunctionCallbackInfo<Value> &args) {
        if (auto *req = getHttpRequest<QUIC>(args)) {
            auto next = headersOf(req);
            std::string_view noneMatch;
            for (std::string_view key, value; next(key, value); ) {
                if (key == "if-none-match" && !noneMatch.data()) {
                    noneMatch = value;
                } else if (key == "if-none-match" || key == "if-modified-since"
                    || (key == "cache-control" && value.find("no-cache") != std::string_view::npos)) {
                    return;
                }
            }
            if (noneMatch.data()) {
                args.GetReturnValue().Set(String::NewFromOneByte(args.GetIsolate(), (const uint8_t *) noneMatch.data(), NewStringType::kNormal, (int) noneMatch.length()).ToLocalChecked());
            }
        }
    }

    /* The same of what getJoinedHeadersWithCapitals or getExpressHeaders returned, in args[1] */
    static void getField(const FunctionCallbackInfo<Value> &args) {
        returnField(args, JoinedHeaders(args.GetIsolate(), args[1]));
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
            /* Lower-cased in a copy: HttpRequest::getMethod() does it in place, where the router and
             * getCaseSensitiveMethod() read the method as it came */
            std::string method(req->getCaseSensitiveMethod());
            for (char &c : method) {
                if (c >= 'A' && c <= 'Z') {
                    c |= 32;
                }
            }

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
            /* Decode a short query on the stack. For a long one, copy only the value that needs decoding. */
            char shortCopy[1024];
            std::string longCopy;

            /* Do we have a key argument? */
            if (args.Length() == 1) {
                if (!withKey(args, [&](std::string_view key) {
                    std::string_view rawQuery = req->getQuery();
                    /* no query, and memcpy() takes no null pointer */
                    if (!rawQuery.data()) {
                        return;
                    }
                    /* from the '?' */
                    rawQuery = {rawQuery.data() - 1, rawQuery.length() + 1};
                    if (rawQuery.length() <= sizeof(shortCopy)) {
                        memcpy(shortCopy, rawQuery.data(), rawQuery.length());
                        query = uWS::getDecodedQueryValue(key, {shortCopy, rawQuery.length()});
                    } else {
                        query = uWS::getDecodedQueryValue(key, rawQuery, &longCopy);
                    }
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

    /* Returns a clonable object for req.onData() and req.collectBody() to return, without a response */
    template <int SSL>
    static Local<Object> initBody(Isolate *isolate) {
        Local<FunctionTemplate> bodyTemplateLocal = FunctionTemplate::New(isolate);
        bodyTemplateLocal->SetClassName(String::NewFromUtf8(isolate, SSL ? "uWS.SSLHttpRequestBody" : "uWS.HttpRequestBody", NewStringType::kNormal).ToLocalChecked());
        /* Field 0 is the response, field 1 the handler, field 2 what is collected */
        bodyTemplateLocal->InstanceTemplate()->SetInternalFieldCount(3);
        Local<Signature> signature = Signature::New(isolate, bodyTemplateLocal);
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "pause", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, body_pause<SSL>, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "resume", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, body_resume<SSL>, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "take", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, body_take, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "onData", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, body_onData, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "_hold", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, body_hold, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "_drop", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, body_drop, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "_text", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, body_text, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "_parse", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, Json::parseCollected, Local<Value>(), signature));
        bodyTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "_readForm", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, FormReader::readForm<SSL>, Local<Value>(), signature));
        Local<Object> bodyObjectLocal = bodyTemplateLocal->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
        setInternalPointer(bodyObjectLocal, nullptr);
        setInternalPointer(bodyObjectLocal, nullptr, 2);
        return bodyObjectLocal;
    }

    /* Returns a clonable object wrapping an HttpRequest. PROTOCOL is 0 = TCP, 1 = TLS, 2 = QUIC */
    template <int PROTOCOL>
    static Local<Object> init(Isolate *isolate, Local<External> perContextData, Local<External> headerObjects) {
        static constexpr bool QUIC = PROTOCOL == 2;
        /* We do clone every request object, we could share them, they are illegal to use outside the function anyways */
        Local<FunctionTemplate> reqTemplateLocal = FunctionTemplate::New(isolate);
        reqTemplateLocal->SetClassName(String::NewFromUtf8(isolate, QUIC ? "uWS.Http3Request" : "uWS.HttpRequest", NewStringType::kNormal).ToLocalChecked());
        reqTemplateLocal->InstanceTemplate()->SetInternalFieldCount(1);
        /* Called on what is not a req (a method taken off its object), a method throws a TypeError */
        Local<Signature> signature = Signature::New(isolate, reqTemplateLocal);

        /* Register our functions */
        reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getHeader", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getHeader<QUIC>, Local<Value>(), signature));
        
        if constexpr (!QUIC) {
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getParameter", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getParameter<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getUrl", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getUrl<QUIC>, Local<Value>(), signature));
            MethodStrings *methods = new MethodStrings;
            for (size_t i = 0; i < sizeof(MethodStrings::names) / sizeof(MethodStrings::names[0]); i++) {
                /* internalized, as the same text in JavaScript is: a comparison with it is one of addresses */
                methods->strings[i].Set(isolate, newUtf8String(isolate, MethodStrings::names[i], NewStringType::kInternalized));
            }
            node::AddEnvironmentCleanupHook(isolate, [](void *methods) {
                delete (MethodStrings *) methods;
            }, methods);
            Local<External> methodsData = External::New(isolate, methods);
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getMethod", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getMethod<QUIC>, methodsData, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getCaseSensitiveMethod", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getCaseSensitiveMethod<QUIC>, methodsData, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getHeadersObject", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getHeadersObject<QUIC>, headerObjects, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getField", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getField<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getLoneNoneMatch", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getLoneNoneMatch<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getQuery", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getQuery<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "forEach", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_forEach<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "setYield", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_setYield<QUIC>, Local<Value>(), signature));
            HeaderNames *names = new HeaderNames;
            for (std::string_view name : HeaderNames::common) {
                names->get(isolate, name, 0);
            }
            node::AddEnvironmentCleanupHook(isolate, [](void *names) {
                delete (HeaderNames *) names;
            }, names);
            Local<External> namesData = External::New(isolate, names);
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getHeaders", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getHeaders<QUIC, false>, namesData, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getHeadersWithCapitals", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getHeaders<QUIC, true>, namesData, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getJoinedHeaders", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getJoinedHeaders<QUIC, false>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getJoinedHeadersWithCapitals", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getJoinedHeaders<QUIC, true>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getExpressHeaders", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getExpressHeaders<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getFullUrl", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getFullUrl<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "isAncient", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_isAncient<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getBody", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getBody<QUIC>, Local<Value>(), signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "onData", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_onData<PROTOCOL>, perContextData, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "collectBody", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_collectBody<PROTOCOL>, perContextData, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "takeBody", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_takeBody<PROTOCOL>, perContextData, signature));
            reqTemplateLocal->PrototypeTemplate()->Set(String::NewFromUtf8(isolate, "getConnection", NewStringType::kNormal).ToLocalChecked(), FunctionTemplate::New(isolate, req_getConnection<PROTOCOL>, perContextData, signature));
        }


        /* Create the template */
        Local<Object> reqObjectLocal = reqTemplateLocal->GetFunction(isolate->GetCurrentContext()).ToLocalChecked()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();

        return reqObjectLocal;
    }
};
