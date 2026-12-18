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

#ifndef SQLITE_VALUES_H
#define SQLITE_VALUES_H

/* Values of SQL as values of JavaScript and back */

#include <bit>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>

#include <v8.h>

#include "sqlite3.h"

namespace Sqlite {

using namespace v8;

static inline void throwError(Isolate *isolate, Local<Value> (*type)(Local<String>, Local<Value>), const std::string &message) {
    isolate->ThrowException(type(String::NewFromUtf8(isolate, message.data(), NewStringType::kNormal, (int) message.length()).ToLocalChecked(), {}));
}

static inline bool isAscii(const uint8_t *text, size_t length) {
    uint8_t bits = 0;
    for (size_t i = 0; i < length; i++) bits |= text[i];
    return bits < 0x80;
}

/* UTF-8 to UTF-16, which takes no more units than there are bytes. What is not UTF-8 becomes U+FFFD: one for each longest
 * start of a character, and one for each other byte. V8 does the same at a quarter of the speed. Returns the units */
static inline size_t decode(const uint8_t *from, size_t length, uint16_t *to) {
    const uint8_t *end = from + length;
    uint16_t *start = to;
    while (from < end) {
        if (end - from >= 8) {
            uint64_t word, high = 0;
            memcpy(&word, from, 8);
            for (int i = 0; i < 8; i++) to[i] = from[i];
            high = word & 0x8080808080808080u;
            int ascii = high ? std::countr_zero(high) / 8 : 8;
            from += ascii;
            to += ascii;
            if (!high) continue;
        } else if (*from < 0x80) {
            *to++ = *from++;
            continue;
        }
        do {
            uint32_t lead = *from++, point;
            /* what is left to come, and where the first of it may be: no longer forms, no surrogates, nothing past U+10FFFF */
            int more = 0;
            uint8_t low = 0x80, high = 0xbf;
            if (lead >= 0xc2 && lead <= 0xdf) more = 1, point = lead & 0x1f;
            else if (lead >= 0xe0 && lead <= 0xef) more = 2, point = lead & 0x0f, low = lead == 0xe0 ? 0xa0 : 0x80, high = lead == 0xed ? 0x9f : 0xbf;
            else if (lead >= 0xf0 && lead <= 0xf4) more = 3, point = lead & 0x07, low = lead == 0xf0 ? 0x90 : 0x80, high = lead == 0xf4 ? 0x8f : 0xbf;
            else point = 0xfffd;
            for (; more; more--, low = 0x80, high = 0xbf) {
                if (from == end || *from < low || *from > high) {
                    point = 0xfffd;
                    break;
                }
                point = point << 6 | (*from++ & 0x3f);
            }
            if (point > 0xffff) *to++ = (uint16_t) (0xd7c0 + (point >> 10)), point = 0xdc00 | (point & 0x3ff);
            *to++ = (uint16_t) point;
        } while (from < end && *from >= 0x80);
    }
    return to - start;
}

/* Text of SQLite, which is not checked to be UTF-8. Empty when it threw */
static inline MaybeLocal<String> toString(Isolate *isolate, const char *text, size_t length) {
    if (!text || !length) return String::Empty(isolate);
    if (length > (size_t) String::kMaxLength) {
        throwError(isolate, Exception::RangeError, "Invalid string length");
        return {};
    }
    if (isAscii((const uint8_t *) text, length)) return String::NewFromOneByte(isolate, (const uint8_t *) text, NewStringType::kNormal, (int) length);
    uint16_t inside[1024];
    std::unique_ptr<uint16_t[]> outside;
    uint16_t *units = inside;
    if (length > std::size(inside)) {
        outside.reset(new uint16_t[length]);
        units = outside.get();
    }
    return String::NewFromTwoByte(isolate, units, NewStringType::kNormal, (int) decode((const uint8_t *) text, length, units));
}

static inline MaybeLocal<String> toString(Isolate *isolate, const char *text) {
    return toString(isolate, text, text ? strlen(text) : 0);
}

/* A buffer, whose bytes are not set where V8 can leave them. Empty when it threw */
static inline MaybeLocal<ArrayBuffer> createBuffer(Isolate *isolate, size_t length) {
    Local<ArrayBuffer> buffer;
#if (V8_MAJOR_VERSION >= 13)
    if (ArrayBuffer::MaybeNew(isolate, length, BackingStoreInitializationMode::kUninitialized).ToLocal(&buffer)) return buffer;
#else
    /* V8 12 collects its young objects after 32 MB of buffers that it allocated itself, and after 64 MB of all its whole
     * heap. Only a long one is allocated here: ArrayBuffer::New ends the process when the memory is not there */
    if (length <= 1 << 20) return ArrayBuffer::New(isolate, length);
    void *bytes = malloc(length);
    if (bytes) return ArrayBuffer::New(isolate, ArrayBuffer::NewBackingStore(bytes, length, [](void *data, size_t, void *) { free(data); }, nullptr));
#endif
    throwError(isolate, Exception::RangeError, "Array buffer allocation failed");
    return {};
}

/* A Uint8Array with a buffer of its own that holds the bytes and nothing else. Empty when it threw */
static inline MaybeLocal<Value> toBytes(Isolate *isolate, const void *bytes, size_t length) {
    if (!bytes) length = 0;
    Local<ArrayBuffer> buffer;
    if (!createBuffer(isolate, length).ToLocal(&buffer)) return {};
    if (length) memcpy(buffer->Data(), bytes, length);
    return Uint8Array::New(buffer, 0, length);
}

/* Blobs of rows that share a buffer, as what Buffer.from() returns does: to make one for each takes V8 longer than all the
 * rest. JavaScript makes the arrays (lib/rows.js), which is faster than from here */
struct SharedBlobs {
    static const int MAX_LENGTH = 8192, BUFFER_LENGTH = 65536;
    /* Whether a buffer can be kept from being transferred, which would take the blobs of all others along. V8 12 ends the
     * process when somebody tries. There JavaScript marks it */
    static const bool CAN_LOCK = V8_MAJOR_VERSION >= 13;

    Global<ArrayBuffer> buffer;
    uint8_t *bytes;
    /* Too much even for an empty blob, until there is a buffer */
    int used = BUFFER_LENGTH + 1;
    /* For each blob the index of its value, where it begins in the buffer, and its length */
    int32_t *places;
    int count = 0;

    /* What stands for the value until then: the buffer where that is not the one of the blob before, else null */
    MaybeLocal<Value> add(Isolate *isolate, const void *blob, int length, int index) {
        bool isNew = used + length > BUFFER_LENGTH || (!CAN_LOCK && buffer.Get(isolate)->WasDetached());
        if (isNew) {
            Local<ArrayBuffer> next;
            if (!createBuffer(isolate, BUFFER_LENGTH).ToLocal(&next)) return {};
            if (CAN_LOCK) next->SetDetachKey(Symbol::New(isolate));
            buffer.Reset(isolate, next);
            bytes = (uint8_t *) next->Data();
            /* blob.buffer shows what is between and after the blobs: not bytes of freed memory (V8 12 has cleared it) */
            if (V8_MAJOR_VERSION >= 13) memset(bytes, 0, BUFFER_LENGTH);
            used = 0;
        }
        if (length) memcpy(bytes + used, blob, length);
        int32_t *place = places + 3 * count++;
        place[0] = index, place[1] = used, place[2] = length;
        /* Aligned for an array of any type */
        used += (length + 7) & ~7;
        if (isNew || count == 1) return buffer.Get(isolate).As<Value>();
        return Null(isolate);
    }
};

static inline MaybeLocal<Value> toBytes(Isolate *isolate, const void *bytes, int length, SharedBlobs *sharedBlobs, int index) {
    if (sharedBlobs && length <= SharedBlobs::MAX_LENGTH) return sharedBlobs->add(isolate, bytes, length, index);
    return toBytes(isolate, bytes, length);
}

/* A value of a row or an argument of a function. The functions sqlite3_value_* take a value of a row as long as one thread
 * uses the connection, and spare the checks that each sqlite3_column_* repeats */
template <bool SAFE_INTEGERS>
static inline MaybeLocal<Value> toValue(Isolate *isolate, sqlite3_value *value, SharedBlobs *sharedBlobs = nullptr, int index = 0) {
    switch (sqlite3_value_type(value)) {
    case SQLITE_INTEGER: {
        int64_t integer = sqlite3_value_int64(value);
        if (SAFE_INTEGERS) return BigInt::New(isolate, integer);
        if (integer >= INT32_MIN && integer <= INT32_MAX) return Integer::New(isolate, (int32_t) integer);
        return Number::New(isolate, (double) integer);
    }
    case SQLITE_FLOAT:
        return Number::New(isolate, sqlite3_value_double(value));
    case SQLITE_TEXT: {
        /* before its length: it may be converted from UTF-16 */
        const char *text = (const char *) sqlite3_value_text(value);
        return toString(isolate, text, sqlite3_value_bytes(value)).FromMaybe(Local<String>());
    }
    case SQLITE_BLOB: {
        const void *blob = sqlite3_value_blob(value);
        return toBytes(isolate, blob, sqlite3_value_bytes(value), sharedBlobs, index);
    }
    default:
        return Null(isolate);
    }
}

/* The bytes a value has, whatever its type, for raw() */
static inline MaybeLocal<Value> toRawBytes(Isolate *isolate, sqlite3_value *value, SharedBlobs *sharedBlobs, int index) {
    switch (sqlite3_value_type(value)) {
    case SQLITE_INTEGER: {
        int64_t integer = sqlite3_value_int64(value);
        return toBytes(isolate, &integer, sizeof(integer), sharedBlobs, index);
    }
    case SQLITE_FLOAT: {
        double real = sqlite3_value_double(value);
        return toBytes(isolate, &real, sizeof(real), sharedBlobs, index);
    }
    case SQLITE_TEXT: {
        const void *text = sqlite3_value_text(value);
        return toBytes(isolate, text, sqlite3_value_bytes(value), sharedBlobs, index);
    }
    case SQLITE_BLOB: {
        const void *blob = sqlite3_value_blob(value);
        return toBytes(isolate, blob, sqlite3_value_bytes(value), sharedBlobs, index);
    }
    default:
        return Null(isolate);
    }
}

/* The UTF-8 of a string with a zero after it, a lone surrogate as U+FFFD */
class Utf8 {
    char inside[1024];
    std::unique_ptr<char[]> outside;

public:
    char *data = inside;
    size_t length;

    Utf8(Isolate *isolate, Local<String> string) {
        /* a unit takes three bytes at most: only a string that may not fit is measured first */
        size_t capacity = (size_t) string->Length() * 3;
        if (capacity >= sizeof(inside)) {
#if (V8_MAJOR_VERSION >= 13)
            capacity = string->Utf8LengthV2(isolate);
#else
            capacity = string->Utf8Length(isolate);
#endif
            if (capacity >= sizeof(inside)) {
                outside.reset(new char[capacity + 1]);
                data = outside.get();
            }
        }
#if (V8_MAJOR_VERSION >= 13)
        length = string->WriteUtf8V2(isolate, data, capacity, String::WriteFlags::kReplaceInvalidUtf8);
#else
        length = string->WriteUtf8(isolate, data, (int) capacity, nullptr, String::WriteOptions::NO_NULL_TERMINATION | String::WriteOptions::REPLACE_INVALID_UTF8);
#endif
        data[length] = 0;
    }

    Utf8(const Utf8 &) = delete;

    bool hasNul() const {
        return memchr(data, 0, length) != nullptr;
    }
};

/* Where a value of JavaScript goes: a parameter of a statement or the result of a function. SQLite copies text and
 * blobs. A null pointer would be NULL and not the empty blob */
struct Parameter {
    sqlite3_stmt *stmt;
    int index;

    int null() { return sqlite3_bind_null(stmt, index); }
    int integer(int64_t value) { return sqlite3_bind_int64(stmt, index, value); }
    int real(double value) { return sqlite3_bind_double(stmt, index, value); }
    int text(const char *text, size_t length) { return sqlite3_bind_text64(stmt, index, text, length, SQLITE_TRANSIENT, SQLITE_UTF8); }
    int blob(const void *bytes, size_t length) { return sqlite3_bind_blob64(stmt, index, bytes ? bytes : "", length, SQLITE_TRANSIENT); }
};

/* A text or a blob that is too large is an error of the statement that called the function */
struct Result {
    sqlite3_context *context;

    int null() { return sqlite3_result_null(context), SQLITE_OK; }
    int integer(int64_t value) { return sqlite3_result_int64(context, value), SQLITE_OK; }
    int real(double value) { return sqlite3_result_double(context, value), SQLITE_OK; }
    int text(const char *text, size_t length) { return sqlite3_result_text64(context, text, length, SQLITE_TRANSIENT, SQLITE_UTF8), SQLITE_OK; }
    int blob(const void *bytes, size_t length) { return sqlite3_result_blob64(context, bytes ? bytes : "", length, SQLITE_TRANSIENT), SQLITE_OK; }
};

/* What setValue() returns besides a result code of SQLite: the value has no type in SQL, or an exception was thrown */
static const int UNSUPPORTED = -1, THROWN = -2;

template <class Target>
static int setValue(Isolate *isolate, Target target, Local<Value> value, bool safeIntegers) {
    if (value->IsInt32()) return target.integer(value.As<Int32>()->Value());
    if (value->IsString()) {
        Local<String> string = value.As<String>();
#if (V8_MAJOR_VERSION >= 13)
        {
            /* ASCII goes to SQLite from where it is */
            String::ValueView view(isolate, string);
            if (view.is_one_byte() && isAscii(view.data8(), view.length())) return target.text((const char *) view.data8(), view.length());
        }
#endif
        Utf8 utf8(isolate, string);
        return target.text(utf8.data, utf8.length);
    }
    if (value->IsNumber()) {
        double number = value.As<Number>()->Value();
        /* a whole number is an INTEGER, up to where each has a number of its own. -0 is a REAL, which keeps its sign */
        if (number >= -9007199254740991.0 && number <= 9007199254740991.0 && number == (double) (int64_t) number && (number != 0 || !std::signbit(number))) return target.integer((int64_t) number);
        return target.real(number);
    }
    if (value->IsNullOrUndefined()) return target.null();
    if (value->IsBoolean()) return target.integer(value.As<Boolean>()->Value());
    if (value->IsBigInt()) {
        bool whole;
        int64_t integer = value.As<BigInt>()->Int64Value(&whole);
        /* without safeIntegers its low 64 bits are taken, as of an unsigned hash */
        if (!whole && safeIntegers) {
            Local<String> digits;
            if (value->ToString(isolate->GetCurrentContext()).ToLocal(&digits)) {
                throwError(isolate, Exception::RangeError, std::string("BigInt value '") + Utf8(isolate, digits).data + "' is out of range");
            }
            return THROWN;
        }
        return target.integer(integer);
    }
    if (value->IsArrayBufferView()) {
        Local<ArrayBufferView> view = value.As<ArrayBufferView>();
        size_t length = view->ByteLength();
        /* a short array is in the heap of V8: Buffer() would move it out for good */
        char inside[64];
        if (length <= sizeof(inside)) {
            view->CopyContents(inside, length);
            return target.blob(inside, length);
        }
        return target.blob((const char *) view->Buffer()->Data() + view->ByteOffset(), length);
    }
    if (value->IsArrayBuffer()) return target.blob(value.As<ArrayBuffer>()->Data(), value.As<ArrayBuffer>()->ByteLength());
    if (value->IsSharedArrayBuffer()) return target.blob(value.As<SharedArrayBuffer>()->Data(), value.As<SharedArrayBuffer>()->ByteLength());
    return UNSUPPORTED;
}

}

#endif
