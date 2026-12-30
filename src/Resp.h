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

#ifndef ADDON_RESP_H
#define ADDON_RESP_H

/* Replies of a Redis server, RESP2 and RESP3: where one ends, whether it is valid, and its value in JavaScript. Both
 * are those of Bun's client, whose quirks are kept: what a length or an integer may look like, which error a broken
 * reply is, and when it is found */

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <string_view>
#include <vector>

#include "Utilities.h"

#include <node_buffer.h>
#include <v8.h>
using namespace v8;

namespace Resp {

/* As the codes of the errors of Bun, which src/redis.js has by these numbers */
enum Error { NONE, INCOMPLETE, INVALID_RESPONSE, INVALID_BULK_STRING, INVALID_INTEGER, INVALID_TYPE };

static constexpr int MAX_DEPTH = 128;
static constexpr int64_t MAX_LENGTH = 512 * 1024 * 1024;

/* An optional sign and decimal digits, between which there may be underscores */
static inline bool parseInteger(std::string_view text, int64_t &value) {
    bool negative = text.length() && text[0] == '-';
    if (negative || (text.length() && text[0] == '+')) {
        text.remove_prefix(1);
    }
    if (!text.length() || text.front() == '_' || text.back() == '_') {
        return false;
    }
    uint64_t number = 0, limit = (uint64_t) INT64_MAX + negative;
    for (char c : text) {
        if (c == '_') {
            continue;
        }
        unsigned digit = (unsigned) c - '0';
        if (digit > 9 || number > (limit - digit) / 10) {
            return false;
        }
        number = number * 10 + digit;
    }
    value = (int64_t) (negative ? 0 - number : number);
    return true;
}

/* What is a double for the reader but not for Number() of JavaScript: 0 where it is none of these */
static inline double specialDouble(std::string_view text) {
    bool negative = text.length() && text[0] == '-';
    if (negative || (text.length() && text[0] == '+')) {
        text.remove_prefix(1);
    }
    auto is = [text](std::string_view word) {
        return text.length() == word.length() && std::equal(text.begin(), text.end(), word.begin(), [](char a, char b) {
            return (a | 0x20) == b;
        });
    };
    if (is("inf") || is("infinity")) {
        return negative ? -INFINITY : INFINITY;
    }
    return is("nan") ? NAN : 0;
}

/* The double of at most 15 digits without an exponent: those as an integer and the power of ten below them are both
 * exact, so their quotient is rounded once, as Number() of JavaScript rounds. False for any other text */
static inline bool shortDouble(std::string_view text, double &value) {
    static constexpr double POWERS[] = {1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15};
    /* a sign, a point and 15 digits */
    if (text.length() > 17) {
        return false;
    }
    bool negative = text.length() && text[0] == '-';
    uint64_t digits = 0;
    int count = 0, decimals = -1;
    for (size_t i = negative || (text.length() && text[0] == '+'); i < text.length(); i++) {
        if (text[i] == '.' && decimals < 0) {
            decimals = 0;
            continue;
        }
        unsigned digit = (unsigned) text[i] - '0';
        if (digit > 9 || ++count > 15) {
            return false;
        }
        digits = digits * 10 + digit;
        decimals += decimals >= 0;
    }
    value = (double) digits / POWERS[decimals < 0 ? 0 : decimals];
    value = negative ? -value : value;
    return count;
}

static inline bool isDouble(std::string_view text) {
    size_t i = 0;
    auto digits = [&]() {
        size_t from = i;
        while (i < text.length() && (unsigned) text[i] - '0' <= 9) {
            i++;
        }
        return i - from;
    };
    auto sign = [&]() {
        i += i < text.length() && (text[i] == '-' || text[i] == '+');
    };
    sign();
    size_t mantissa = digits();
    if (i < text.length() && text[i] == '.') {
        i++;
        mantissa += digits();
    }
    if (mantissa && i < text.length() && (text[i] | 0x20) == 'e') {
        i++;
        sign();
        if (!digits()) {
            return false;
        }
    }
    return (mantissa && i == text.length()) || specialDouble(text);
}

static inline bool isAscii(std::string_view text) {
    size_t i = 0;
    uint64_t word, high = 0;
    for (; i + 32 <= text.length() && !high; i += 32) {
        for (size_t j = 0; j < 32; j += 8) {
            memcpy(&word, text.data() + i + j, 8);
            high |= word & 0x8080808080808080;
        }
    }
    for (; i + 8 <= text.length(); i += 8) {
        memcpy(&word, text.data() + i, 8);
        high |= word & 0x8080808080808080;
    }
    for (; i < text.length(); i++) {
        high |= text[i] & 0x80;
    }
    return !high;
}

/* Reads from data, which the caller keeps in place */
struct Reader {
    std::string_view data;
    size_t pos = 0;

    /* The text up to the next CRLF, which is skipped. searched is how much of it is known to have none */
    Error line(std::string_view &text, size_t searched = 0) {
        for (size_t from = pos + searched; from < data.length(); from++) {
            const char *found = (const char *) memchr(data.data() + from, '\r', data.length() - from);
            if (!found) {
                break;
            }
            from = (size_t) (found - data.data());
            if (from + 1 < data.length() && found[1] == '\n') {
                text = data.substr(pos, from - pos);
                pos = from + 2;
                return text.length() > (size_t) MAX_LENGTH ? INVALID_RESPONSE : NONE;
            }
        }
        return data.length() - pos > (size_t) MAX_LENGTH + 1 ? INVALID_RESPONSE : INCOMPLETE;
    }

    Error integer(int64_t &value) {
        /* Nearly all are lengths of a few digits */
        size_t at = pos;
        for (value = 0; at < data.length() && at - pos < 18 && (unsigned) data[at] - '0' <= 9; at++) {
            value = value * 10 + (data[at] - '0');
        }
        if (at > pos && data.length() - at >= 2 && data[at] == '\r' && data[at + 1] == '\n') {
            pos = at + 2;
            return NONE;
        }
        std::string_view text;
        Error error = line(text);
        return error ? error : parseInteger(text, value) ? NONE : INVALID_INTEGER;
    }

    /* Passes over a whole value, and is at fault with the first thing in it that is wrong, also when the value is not
     * all here. INCOMPLETE when nothing is wrong with what is */
    Error check(int depth = 0, bool isPushType = false) {
        if (pos == data.length()) {
            return INCOMPLETE;
        }
        char type = data[pos++];
        std::string_view text;
        int64_t length;
        Error error;
        bool isString = false;
        switch (type) {
        case '+':
            isString = true;
            [[fallthrough]];
        case '-':
        case '(':
            error = line(text);
            break;
        case ':':
            error = integer(length);
            break;
        case '_':
            error = line(text);
            if (!error && text.length()) {
                error = INVALID_RESPONSE;
            }
            break;
        case ',':
            error = line(text);
            if (!error && !isDouble(text)) {
                error = INVALID_RESPONSE;
            }
            break;
        case '#':
            error = line(text);
            if (!error && text != "t" && text != "f") {
                error = INVALID_RESPONSE;
            }
            break;
        case '$':
        case '!':
        case '=':
            if ((error = integer(length))) {
                break;
            }
            if (length < 0 && type == '$') {
                break;
            }
            if (length < 0 || length > MAX_LENGTH) {
                error = type == '$' ? INVALID_BULK_STRING : INVALID_RESPONSE;
                break;
            }
            if (data.length() - pos < (size_t) length) {
                error = INCOMPLETE;
                break;
            }
            isString = type == '$';
            text = data.substr(pos, (size_t) length);
            pos += (size_t) length;
            if (data.length() - pos >= 2 && data[pos] == '\r' && data[pos + 1] == '\n') {
                pos += 2;
            } else {
                std::string_view rest;
                error = line(rest);
                if (!error && rest.length()) {
                    error = type == '$' ? INVALID_BULK_STRING : INVALID_RESPONSE;
                }
            }
            if (!error && type == '=' && (length < 4 || text[3] != ':')) {
                error = INVALID_RESPONSE;
            }
            break;
        case '*':
        case '~':
        case '%':
        case '|':
        case '>':
            if (depth >= MAX_DEPTH) {
                return INVALID_RESPONSE;
            }
            if ((error = integer(length))) {
                break;
            }
            if (length < (type == '>') && type != '*') {
                return INVALID_RESPONSE;
            }
            for (int64_t i = 0; !error && i < length; i++) {
                error = check(depth + 1, type == '>' && !i);
                if (!error && (type == '%' || type == '|')) {
                    error = check(depth + 1);
                }
            }
            if (!error && type == '|') {
                error = check(depth + 1);
            }
            break;
        default:
            return INVALID_TYPE;
        }
        return !error && isPushType && !isString ? INVALID_RESPONSE : error;
    }

    /* Of what has passed check(), with pos behind the first byte: the text of a string or an error */
    std::string_view text(char type) {
        std::string_view text;
        if (type == '$' || type == '!' || type == '=') {
            size_t length = (size_t) number();
            text = data.substr(pos, length);
            pos += length + 2;
            /* A verbatim string begins with its format: txt: */
            return type == '=' ? text.substr(4) : text;
        }
        line(text);
        return text;
    }

    /* An integer, or a length */
    int64_t number() {
        int64_t value = 0;
        integer(value);
        return value;
    }
};

/* Finds the end of a value that comes in parts, without reading any part of it twice. What it is at fault with is only
 * what keeps it from going on: check() is for the rest */
struct Scanner {
    size_t pos = 0;
    /* How much of a line that is not all here has been searched for its end */
    size_t searched = 0;
    /* Where the string that is not all here ends, 0 for anything else */
    size_t end = 0;
    /* Of every aggregate around pos how many values are still to come */
    std::vector<uint64_t> open;

    void reset() {
        pos = searched = end = 0;
        open.clear();
    }

    Error one(Reader &reader, uint64_t &children) {
        if (reader.pos == reader.data.length()) {
            return INCOMPLETE;
        }
        char type = reader.data[reader.pos++];
        std::string_view text;
        int64_t length;
        Error error;
        switch (type) {
        case '+':
        case '-':
        case '(':
        case ':':
        case ',':
        case '#':
        case '_':
            error = reader.line(text, searched);
            searched = error == INCOMPLETE && reader.pos < reader.data.length() ? reader.data.length() - reader.pos - 1 : 0;
            return !error && type == '_' && text.length() ? INVALID_RESPONSE : error;
        case '$':
        case '!':
        case '=': {
            Error invalid = type == '$' ? INVALID_BULK_STRING : INVALID_RESPONSE;
            if ((error = reader.integer(length)) || (length < 0 && type == '$')) {
                return error;
            }
            if (length < 0 || length > MAX_LENGTH) {
                return invalid;
            }
            if (reader.data.length() - reader.pos < (size_t) length + 2) {
                end = reader.pos + (size_t) length + 2;
                return INCOMPLETE;
            }
            reader.pos += (size_t) length + 2;
            return reader.data.substr(reader.pos - 2, 2) == "\r\n" ? NONE : invalid;
        }
        case '*':
        case '~':
        case '%':
        case '|':
        case '>':
            if (open.size() >= (size_t) MAX_DEPTH) {
                return INVALID_RESPONSE;
            }
            if ((error = reader.integer(length))) {
                return error;
            }
            if (length < (type == '>') && type != '*') {
                return INVALID_RESPONSE;
            }
            /* (an int64_t times 2 plus 1 fits) */
            children = length < 0 ? 0 : (uint64_t) length * (type == '%' || type == '|' ? 2 : 1) + (type == '|');
            return NONE;
        }
        return INVALID_TYPE;
    }

    /* data is that of the last time with more behind it */
    Error scan(std::string_view data) {
        end = 0;
        while (true) {
            Reader reader{data, pos};
            uint64_t children = 0;
            if (Error error = one(reader, children)) {
                return error;
            }
            pos = reader.pos;
            if (children) {
                open.push_back(children);
                continue;
            }
            while (open.size() && !--open.back()) {
                open.pop_back();
            }
            if (!open.size()) {
                return NONE;
            }
        }
    }
};

/* Makes the values of what check() has passed. Empty for a string longer than V8 allows, and when V8 threw: a map that is
 * the key of a map does not convert to one */
struct Builder {
    Isolate *isolate;
    Local<Context> context;
    /* function (message): an error in an array, or in what follows an attribute, is a value and not thrown */
    Local<Function> createError;
    /* Strings as Buffers */
    bool buffers;
    /* kInternalized for the keys of a map: as names they are looked up anyway, and so they are not copied first */
    NewStringType stringType = NewStringType::kNormal;

    Local<String> constant(const char *text) {
        return String::NewFromUtf8(isolate, text, NewStringType::kInternalized).ToLocalChecked();
    }

    MaybeLocal<String> string(std::string_view text) {
        return isAscii(text) ? String::NewFromOneByte(isolate, (const uint8_t *) text.data(), stringType, (int) text.length())
            : String::NewFromUtf8(isolate, text.data(), stringType, (int) text.length());
    }

    MaybeLocal<Value> text(std::string_view text) {
        if (buffers) {
            return Local<Value>(node::Buffer::Copy(isolate, text.data(), text.length()).FromMaybe(Local<Object>()));
        }
        Local<String> value;
        return string(text).ToLocal(&value) ? MaybeLocal<Value>(value) : MaybeLocal<Value>();
    }

    MaybeLocal<Value> bigNumber(std::string_view text) {
        std::string_view digits = text.substr(text.length() && text[0] == '-');
        if (buffers || !digits.length() || digits.find_first_not_of("0123456789") != std::string_view::npos) {
            return this->text(text);
        }
        /* V8 converts "-5" to a BigInt, as JavaScript does */
        Local<String> value;
        Local<BigInt> number;
        if (!string(text).ToLocal(&value) || !value->ToBigInt(context).ToLocal(&number)) {
            return {};
        }
        return number;
    }

    MaybeLocal<Value> array(Reader &reader, int64_t length) {
        Local<Array> value;
        if (length <= 16) {
            Local<Value> elements[16];
            for (int64_t i = 0; i < length; i++) {
                if (!build(reader).ToLocal(&elements[i])) {
                    return {};
                }
            }
            return Array::New(isolate, elements, (size_t) length);
        }
        /* V8 puts these in place one by one, with no handle left of any */
        if (!Array::New(context, (size_t) length, [&]() { return build(reader); }).ToLocal(&value)) {
            return {};
        }
        return value;
    }

    MaybeLocal<Value> map(Reader &reader, int64_t length) {
        std::vector<Local<Name>> names((size_t) length);
        std::vector<Local<Value>> values((size_t) length);
        /* (a key is never a Buffer) */
        Builder keys{isolate, context, createError, false, NewStringType::kInternalized};
        for (size_t i = 0; i < names.size(); i++) {
            /* A property of any value, as object[value] = ... makes it */
            Local<Value> key;
            Local<String> name;
            if (!keys.build(reader).ToLocal(&key) || !key->ToString(context).ToLocal(&name) || !build(reader).ToLocal(&values[i])) {
                return {};
            }
            names[i] = name;
        }
        return Object::New(isolate, Null(isolate), names.data(), values.data(), names.size());
    }

    /* The type and the rest of a push, behind its length. The type is a string also where strings are Buffers */
    bool push(Reader &reader, int64_t length, Local<Value> &type, Local<Value> &data) {
        Local<String> name;
        if (!string(reader.text(reader.data[reader.pos++])).ToLocal(&name)) {
            return false;
        }
        type = name;
        return array(reader, length - 1).ToLocal(&data);
    }

    MaybeLocal<Value> error(std::string_view message) {
        Local<Value> argv[1];
        Local<String> text;
        if (!string(message).ToLocal(&text)) {
            return {};
        }
        argv[0] = text;
        return createError->Call(context, Undefined(isolate), 1, argv);
    }

    MaybeLocal<Value> build(Reader &reader) {
        char type = reader.data[reader.pos++];
        switch (type) {
        case '+':
        case '=':
            return text(reader.text(type));
        case '$': {
            int64_t length = reader.number();
            if (length < 0) {
                return Null(isolate);
            }
            std::string_view value = reader.data.substr(reader.pos, (size_t) length);
            reader.pos += (size_t) length + 2;
            return text(value);
        }
        case '-':
        case '!':
            return error(reader.text(type));
        case '(':
            return bigNumber(reader.text(type));
        case ':':
            return Number::New(isolate, (double) reader.number());
        case '_':
            reader.text(type);
            return Null(isolate);
        case '#':
            return Boolean::New(isolate, reader.text(type) == "t");
        case ',': {
            std::string_view text = reader.text(type);
            if (double special = specialDouble(text)) {
                return Number::New(isolate, special);
            }
            double exact;
            if (shortDouble(text, exact)) {
                return Number::New(isolate, exact);
            }
            Local<String> value;
            Local<Number> number;
            if (!string(text).ToLocal(&value) || !value->ToNumber(context).ToLocal(&number)) {
                return {};
            }
            return number;
        }
        }
        int64_t length = reader.number();
        switch (type) {
        case '%':
            return map(reader, length);
        case '|':
            for (int64_t i = 0; i < length * 2; i++) {
                /* (valid already: this passes over it) */
                reader.check();
            }
            return build(reader);
        case '>': {
            Local<Name> names[] = {constant("type"), constant("data")};
            Local<Value> values[2];
            if (!push(reader, length, values[0], values[1])) {
                return {};
            }
            return Object::New(isolate, Null(isolate), names, values, 2);
        }
        }
        if (length < 0) {
            return Null(isolate);
        }
        return array(reader, length);
    }
};

}

#endif
