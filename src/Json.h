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

#ifndef ADDON_JSON_H
#define ADDON_JSON_H

/* uWS.json where the bytes are: the value of a text (Builder), validation, validation by a compiled JSON Schema, and
 * values read by JSON Pointer, the last three without making a JavaScript value of anything else. src/json.js has the
 * same functions for Bun.
 *
 * Stage 1 of simdjson (SIMD, its kernel chosen for the processor at run time) finds the structure of the text: where
 * each bracket, colon and comma is and where each string, number and literal starts; it also checks the UTF-8 and the
 * control characters in strings. The rest is checked here with the rules of JSON.parse, which takes what stage 2 of
 * simdjson refuses: integers past 64 bits, numbers past the range of a double, escaped lone surrogates, any depth.
 * Stage 1 runs unpadded and every offset read here is checked against the length: the input is read where it is,
 * never past its end */

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstring>
#include <map>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include <node.h>
#include <v8.h>

/* Node.js has a simdjson of its own and exports its symbols: hidden, as simdjson.cpp is compiled, the names of this one
 * bind to the code in the addon, not to that of another version. All that follows is the addon's own */
#if defined(__GNUC__) && !defined(_WIN32)
#pragma GCC visibility push(hidden)
#endif
#include "simdjson.h"
#include "JsonPattern.h"

namespace Json {

using namespace v8;

/* The types of JSON Schema, as bits */
enum : uint8_t { NULL_TYPE = 1, BOOLEAN_TYPE = 2, OBJECT_TYPE = 4, ARRAY_TYPE = 8, NUMBER_TYPE = 16, INTEGER_TYPE = 32, STRING_TYPE = 64 };
/* a number whose type only its value tells */
static constexpr uint8_t TYPE_BY_VALUE = 128;

/* A validation fails past MAX_DEPTH values validated inside one another, and past a number of steps that grows with
 * the text: enough for a schema that looks at each value a bounded number of times, an end to one that would take
 * exponential time (anyOf in a recursive schema). A step is a value validated, a member or an item passed, or 64
 * characters of a string or bytes of a key: no step takes longer with the text. src/json.js counts the same, but for
 * what it does not see: keys that repeat, the digits of a long number and how many bytes a key has */
static constexpr uint32_t MAX_DEPTH = 1024;
static constexpr int64_t MIN_STEPS = 1000000, STEPS_PER_BYTE = 64;
/* How many bytes the URI of a schema may have: it can take in those of all the schemas around it */
static constexpr size_t MAX_URI = 4096;

static inline bool isSpace(uint8_t c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

static inline bool isDigit(uint8_t c) {
    return c >= '0' && c <= '9';
}

static inline int hexDigit(uint8_t c) {
    if (c >= '0' && c <= '9') return c - '0';
    c |= 0x20;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

/* The code unit of the four hex digits at p, or -1 */
static inline int hex4(const uint8_t *p) {
    int a = hexDigit(p[0]), b = hexDigit(p[1]), c = hexDigit(p[2]), d = hexDigit(p[3]);
    return (a | b | c | d) < 0 ? -1 : (a << 12) | (b << 8) | (c << 4) | d;
}

/* The first backslash in [p, end), or null. Keys and most strings are short: 8 bytes at a time in a word, memchr only
 * for long ones */
static inline const uint8_t *findBackslash(const uint8_t *p, const uint8_t *end) {
    if (end - p > 64) return (const uint8_t *) memchr(p, '\\', end - p);
    constexpr uint64_t ONES = 0x0101010101010101ull, HIGHS = 0x8080808080808080ull, BACKSLASHES = ONES * '\\';
    if (end - p >= 8) {
        /* the last word overlaps the one before it */
        for (const uint8_t *last = end - 8;; p = std::min(p + 8, last)) {
            uint64_t word;
            memcpy(&word, p, 8);
            word ^= BACKSLASHES;
            if (const uint64_t found = (word - ONES) & ~word & HIGHS) return p + std::countr_zero(found) / 8;
            if (p == last) return nullptr;
        }
    }
    for (; p < end; p++) {
        if (*p == '\\') return p;
    }
    return nullptr;
}

/* A JSON text and its structure: the offsets of its structural characters and tokens, and for each opening bracket
 * the index of the one that closes it, so that a value is passed over in one step (and for each number its type) */
struct Text {
    const uint8_t *buf = nullptr;
    size_t len = 0;
    /* idx[n] is len */
    const uint32_t *idx = nullptr;
    uint32_t n = 0;
    /* at an opening bracket, the index of the one that closes it; at a string, where it ends; at a number, its type
     * (numberGrammar); at the colon after the first key of an object, the number of its shape if that is known (Shape),
     * or 0 */
    uint32_t *close = nullptr;
    /* false when there is no backslash in the text, as in most: then no string is searched for one (scan()) */
    bool escapes = false;
    /* whether all of the text is known to be ASCII without a backslash: then a string has as many characters as bytes */
    bool plain = false;

    uint8_t at(uint32_t i) const {
        return buf[idx[i]];
    }

    /* The end of the token at i: the next structural index, less the whitespace before it, which may be long. Only the
     * grammar looks for it */
    size_t tokenEnd(uint32_t i) const {
        size_t end = idx[i + 1];
        while (end > idx[i] && isSpace(buf[end - 1])) end--;
        return end;
    }

    /* The index after the value at i */
    uint32_t after(uint32_t i) const {
        uint8_t c = at(i);
        return (c == '{' || c == '[') ? close[i] + 1 : i + 1;
    }

    /* The index of the member or item after the value at i, or of the bracket that closes the container */
    uint32_t next(uint32_t i) const {
        uint32_t j = after(i);
        return at(j) == ',' ? j + 1 : j;
    }

    double number(uint32_t i) const {
        return simdjson::internal::from_chars((const char *) buf + idx[i], (const char *) buf + idx[i + 1]);
    }

    /* findBackslash() in a string of the text */
    const uint8_t *backslash(const uint8_t *p, const uint8_t *end) const {
        return escapes ? findBackslash(p, end) : nullptr;
    }

    /* The content of the string at i, between its quotes, as it is in the text */
    std::string_view raw(uint32_t i) const {
        return {(const char *) buf + idx[i] + 1, close[i] - idx[i] - 2};
    }
};

static void appendUtf8(std::string &out, uint32_t cp) {
    if (cp < 0x80) {
        out += (char) cp;
    } else if (cp < 0x800) {
        out += (char) (0xC0 | (cp >> 6));
        out += (char) (0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
        out += (char) (0xE0 | (cp >> 12));
        out += (char) (0x80 | ((cp >> 6) & 0x3F));
        out += (char) (0x80 | (cp & 0x3F));
    } else {
        out += (char) (0xF0 | (cp >> 18));
        out += (char) (0x80 | ((cp >> 12) & 0x3F));
        out += (char) (0x80 | ((cp >> 6) & 0x3F));
        out += (char) (0x80 | (cp & 0x3F));
    }
}

/* The string at i with its escapes decoded, as UTF-8. A lone surrogate keeps its three-byte form (WTF-8), so two
 * strings are equal here exactly when JSON.parse makes them equal. A string without escapes is not copied */
static std::string_view decode(const Text &t, uint32_t i, std::string &out) {
    std::string_view raw = t.raw(i);
    const char *p = raw.data(), *end = p + raw.size();
    const char *backslash = (const char *) t.backslash((const uint8_t *) p, (const uint8_t *) end);
    if (!backslash) {
        return raw;
    }
    out.assign(p, backslash - p);
    p = backslash;
    while (p < end) {
        if (*p != '\\') {
            const char *q = (const char *) findBackslash((const uint8_t *) p, (const uint8_t *) end);
            if (!q) q = end;
            out.append(p, q - p);
            p = q;
            continue;
        }
        char c = p[1];
        p += 2;
        switch (c) {
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'u': {
            uint32_t cp = (uint32_t) hex4((const uint8_t *) p);
            p += 4;
            if (cp >= 0xD800 && cp <= 0xDBFF && end - p >= 6 && p[0] == '\\' && p[1] == 'u') {
                int low = hex4((const uint8_t *) p + 2);
                if (low >= 0xDC00 && low <= 0xDFFF) {
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
                    p += 6;
                }
            }
            appendUtf8(out, cp);
            break;
        }
        default: out += c;
        }
    }
    return out;
}

/* The length of the string at i as JSON Schema counts it, in code points: a lone surrogate counts one */
static uint64_t codePoints(const Text &t, uint32_t i) {
    std::string_view raw = t.raw(i);
    if (t.plain) return raw.size();
    uint64_t count = 0;
    for (unsigned char c : raw) {
        count += (c & 0xC0) != 0x80;
    }
    /* each byte of an escape was counted: count it once, and a surrogate pair of two escapes once */
    const uint8_t *p = (const uint8_t *) raw.data(), *end = p + raw.size();
    while ((p = t.backslash(p, end))) {
        if (p[1] != 'u') {
            count -= 1;
            p += 2;
            continue;
        }
        int unit = hex4(p + 2);
        p += 6;
        if (unit >= 0xD800 && unit <= 0xDBFF && end - p >= 6 && p[0] == '\\' && p[1] == 'u') {
            int low = hex4(p + 2);
            if (low >= 0xDC00 && low <= 0xDFFF) {
                count -= 6;
                p += 6;
            }
        }
        count -= 5;
    }
    return count;
}

/* A number as JSON.parse reads it: -?(0|[1-9][0-9]*)(.[0-9]+)?([eE][+-]?[0-9]+)? and nothing after it. 0 for what
 * is not one; else its JSON Schema type where its characters tell it, as they do for up to 15 characters without an
 * exponent (with that few significant digits a fraction does not round to a whole number, nor a number to Infinity):
 * NUMBER_TYPE, with INTEGER_TYPE when the fraction is zeros. TYPE_BY_VALUE for the others */
static uint8_t numberGrammar(const uint8_t *p, const uint8_t *end) {
    if (p < end && *p == '-') p++;
    const uint8_t *digits = p;
    if (p == end) return 0;
    if (*p == '0') {
        p++;
    } else if (isDigit(*p)) {
        do p++; while (p < end && isDigit(*p));
    } else {
        return 0;
    }
    bool whole = true;
    if (p < end && *p == '.') {
        p++;
        if (p == end || !isDigit(*p)) return 0;
        do whole &= *p++ == '0'; while (p < end && isDigit(*p));
    }
    if (p < end && (*p == 'e' || *p == 'E')) {
        p++;
        if (p < end && (*p == '+' || *p == '-')) p++;
        if (p == end || !isDigit(*p)) return 0;
        do p++; while (p < end && isDigit(*p));
        return p == end ? TYPE_BY_VALUE : 0;
    }
    if (p != end) return 0;
    if (end - digits > 15) return TYPE_BY_VALUE;
    return whole ? NUMBER_TYPE | INTEGER_TYPE : NUMBER_TYPE;
}

/* numberGrammar() that reads the value as well */
static uint8_t readNumber(const uint8_t *p, const uint8_t *end, double &value) {
    const uint8_t *start = p;
    const bool negative = *p == '-';
    p += negative;
    const uint8_t *digits = p;
    uint64_t mantissa = 0;
    while (p < end && isDigit(*p)) mantissa = mantissa * 10 + (*p++ - '0');
    if (p == digits || (*digits == '0' && p - digits > 1)) return 0;
    uint8_t type = end - digits > 15 ? TYPE_BY_VALUE : NUMBER_TYPE | INTEGER_TYPE;
    /* how many digits the mantissa has: past 19 it may have overflowed */
    ptrdiff_t count = p - digits;
    if (p == end && count <= 19) {
        value = negative ? -(double) mantissa : (double) mantissa;
        return type;
    }
    int64_t power = 0;
    if (p < end && *p == '.') {
        const uint8_t *fraction = ++p;
        uint8_t zeros = '0';
        while (end - p >= 8 && simdjson::builtin::numberparsing::is_made_of_eight_digits_fast(p)) {
            const uint32_t eight = simdjson::builtin::numberparsing::parse_eight_digits_unrolled(p);
            zeros |= eight != 0;
            mantissa = mantissa * 100000000 + eight;
            p += 8;
        }
        while (p < end && isDigit(*p)) {
            zeros |= *p;
            mantissa = mantissa * 10 + (*p++ - '0');
        }
        if (p == fraction) return 0;
        if (zeros != '0') type &= ~INTEGER_TYPE;
        power = fraction - p;
        count += p - fraction;
    }
    if (p < end && (*p == 'e' || *p == 'E')) {
        p++;
        const bool below = p < end && *p == '-';
        if (p < end && (*p == '+' || *p == '-')) p++;
        if (p == end || !isDigit(*p)) return 0;
        int64_t exponent = 0;
        do exponent = std::min<int64_t>(exponent * 10 + (*p++ - '0'), 1000000); while (p < end && isDigit(*p));
        power += below ? -exponent : exponent;
        type = TYPE_BY_VALUE;
    }
    if (p != end) return 0;
    /* zeros before the first other digit do not count */
    for (p = digits; count > 19 && (*p == '0' || *p == '.'); p++) count -= *p == '0';
    if (count > 19 || power < simdjson::internal::smallest_power || power > simdjson::internal::largest_power ||
        !simdjson::builtin::numberparsing::compute_float_64(power, mantissa, negative, value)) {
        value = simdjson::internal::from_chars((const char *) start, (const char *) end);
    }
    return type;
}

/* The escapes of a string, as JSON.parse takes them: an escaped lone surrogate is valid. Stage 1 has checked the
 * quotes, the control characters and the UTF-8 */
static bool isString(const Text &t, uint32_t i) {
    size_t start = t.idx[i], end = t.tokenEnd(i);
    if (end < start + 2 || t.buf[end - 1] != '"') return false;
    const uint8_t *p = t.buf + start + 1, *last = t.buf + end - 1;
    while ((p = t.backslash(p, last))) {
        if (last - p < 2) return false;
        switch (p[1]) {
        case '"': case '\\': case '/': case 'b': case 'f': case 'n': case 'r': case 't':
            p += 2;
            break;
        case 'u':
            if (last - p < 6 || hex4(p + 2) < 0) return false;
            p += 6;
            break;
        default:
            return false;
        }
    }
    t.close[i] = (uint32_t) end;
    return true;
}

static bool isLiteral(const Text &t, uint32_t i) {
    const char *p = (const char *) t.buf + t.idx[i];
    size_t length = t.tokenEnd(i) - t.idx[i];
    return (length == 4 && (!memcmp(p, "true", 4) || !memcmp(p, "null", 4))) || (length == 5 && !memcmp(p, "false", 5));
}

struct Node;

/* What the calls on one thread share: stage 1 of simdjson and the arrays the structure is kept in. A thread keeps room
 * for texts up to RETAINED bytes; the room a larger one takes is given back when the call ends */
struct Scratch {
    static constexpr size_t RETAINED = 1 << 20;
    std::unique_ptr<simdjson::internal::dom_parser_implementation> stage1;
    std::unique_ptr<uint32_t[]> close;
    size_t closeCapacity = 0;
    /* the containers open while the grammar is checked */
    std::vector<uint32_t> open;
    /* a string argument, written out as UTF-8, or shared memory copied */
    std::string copy;
    /* the values of the properties of the objects being validated, and their other members */
    std::vector<uint32_t> slots;
    std::vector<uint32_t> others;
    /* the members that a plan has for them, each with its schema (Plan) */
    std::vector<std::pair<uint32_t, const Node *>> checks;
    /* the hash table that finds repeated keys among those */
    std::vector<uint32_t> table;
    /* the one that finds repeated items, each by its hash, its structural index (0 for none) and its place */
    struct Item {
        uint64_t hash;
        uint32_t at, index;
    };
    std::vector<Item> items;
    /* the tokens of the JSON Pointers of json.get(), and where each ends */
    std::string pointer, tokens;
    std::vector<uint32_t> tokenEnds, pointerEnds;
    /* for a value made by json.parse(): the members and items of the containers that are open, the keys of an object,
     * a string with its escapes decoded */
    std::vector<MaybeLocal<Value>> values;
    std::vector<Local<Name>> names;
    std::vector<uint16_t> units;

    /* Finds the structure of buf and checks it with the grammar of JSON.parse */
    bool structure(const uint8_t *buf, size_t len, Text &t) {
        uint32_t i = 0;
        return scan(buf, len, t) && grammar(t, i) && i == t.n;
    }

    /* Finds the tokens of buf, with no check of their order */
    bool scan(const uint8_t *buf, size_t len, Text &t) {
        t.buf = buf;
        t.len = len;
        if (!stage1) {
            if (simdjson::get_active_implementation()->create_dom_parser_implementation(RETAINED, 1, stage1) != simdjson::SUCCESS) {
                throw std::bad_alloc();
            }
            stage1->_unpadded = true;
        }
        /* past 4 GB there is no room for the offsets */
        if (len > stage1->capacity() && stage1->set_capacity(len) != simdjson::SUCCESS) return false;
        if (len == 0 || stage1->stage1(buf, len, simdjson::stage1_mode::regular) != simdjson::SUCCESS) return false;
        t.idx = stage1->structural_indexes.get();
        t.n = stage1->n_structural_indexes;
        if (closeCapacity < t.n) {
            closeCapacity = std::max<size_t>(t.n, 1024);
            close.reset(new uint32_t[closeCapacity]);
        }
        t.close = close.get();
        t.escapes = memchr(buf, '\\', len);
        t.plain = false;
        return true;
    }

    /* Gives back the room taken by a text larger than RETAINED */
    void release() {
        if (stage1 && stage1->capacity() > RETAINED) {
            (void) stage1->set_capacity(RETAINED);
        }
        if (closeCapacity > RETAINED) {
            close.reset();
            closeCapacity = 0;
        }
        if (copy.capacity() > RETAINED) std::string().swap(copy);
        if (open.capacity() > RETAINED) std::vector<uint32_t>().swap(open);
        if (others.capacity() > RETAINED) std::vector<uint32_t>().swap(others);
        if (checks.capacity() > RETAINED) std::vector<std::pair<uint32_t, const Node *>>().swap(checks);
        if (table.capacity() > RETAINED) std::vector<uint32_t>().swap(table);
        if (values.capacity() > RETAINED) std::vector<MaybeLocal<Value>>().swap(values);
        if (names.capacity() > RETAINED) std::vector<Local<Name>>().swap(names);
        if (units.capacity() > RETAINED) std::vector<uint16_t>().swap(units);
        if (items.capacity() > RETAINED / 4) std::vector<Item>().swap(items);
    }

    /* The grammar of JSON.parse for the value at i, which is moved past it. Without recursion: any depth is checked */
    bool grammar(const Text &t, uint32_t &i) {
        const uint32_t n = t.n;
        open.clear();
    value:
        if (i >= n) return false;
        switch (t.at(i)) {
        case '{':
            if (i + 1 < n && t.at(i + 1) == '}') {
                t.close[i] = i + 1;
                i += 2;
                goto next;
            }
            if (i + 2 < n) t.close[i + 2] = 0;
            open.push_back(i++);
            goto key;
        case '[':
            if (i + 1 < n && t.at(i + 1) == ']') {
                t.close[i] = i + 1;
                i += 2;
                goto next;
            }
            open.push_back(i++);
            goto value;
        case '"':
            if (!isString(t, i)) return false;
            i++;
            goto next;
        case 't': case 'f': case 'n':
            if (!isLiteral(t, i)) return false;
            i++;
            goto next;
        default: {
            /* close[i] of a number keeps its type, for a validation by a schema */
            uint8_t type = numberGrammar(t.buf + t.idx[i], t.buf + t.tokenEnd(i));
            if (!type) return false;
            t.close[i++] = type;
            goto next;
        }
        }
    key:
        if (i >= n || t.at(i) != '"' || !isString(t, i)) return false;
        if (++i >= n || t.at(i) != ':') return false;
        i++;
        goto value;
    next:
        if (open.empty()) return true;
        if (i >= n) return false;
        {
            uint8_t c = t.at(i), container = t.at(open.back());
            if (c == ',') {
                i++;
                if (container == '{') goto key;
                goto value;
            }
            if (c != (container == '{' ? '}' : ']')) return false;
            t.close[open.back()] = i++;
            open.pop_back();
        }
        goto next;
    }
};

struct Shape;

/* Where objects are found in the texts: in the value of one member, or at the top */
struct Place {
    /* the first member of the object met there last */
    Shape *first = nullptr;
    /* how many objects of unknown shapes were met since one of a known shape */
    uint32_t strangers = 0;
};

/* An object shape that json.parse() knows: the keys from the root of the tree of shapes to here, in order. JSON.parse
 * finds the hidden class of an object member by member; a template has it ready and makes the object in one call */
struct Shape {
    /* the last key as the text has it, with its quotes and the colon */
    std::string key;
    /* empty while no object of just these keys was learned, or when one of them is not ASCII, as a template wants them.
     * Then there is an object to copy, and its keys */
    Global<DictionaryTemplate> object;
    Global<Object> example;
    Global<Array> names;
    /* the shapes of one more member, by its key, and the one of them met last */
    std::map<std::string_view, std::unique_ptr<Shape>> longer;
    Shape *next = nullptr;
    /* the objects in the value of the last member */
    Place inner;
    /* counted from 1, for Shapes::plans */
    uint32_t number = 0;
};

/* What a schema has left to check in an object of a known shape, as the keys of all of them are the same: some of the
 * values, in this order */
struct Plan {
    struct Member {
        /* null when the value is not looked at */
        const Node *schema = nullptr;
        uint32_t rank = 0;
    };
    /* the id of the node of the schema */
    uint64_t node = 0;
    /* made when the node meets the shape again; fits when the keys pass */
    bool made = false, fits = false;
    uint32_t checks = 0;
    int64_t steps = 0;
    /* one for each member of the object */
    std::vector<Member> members = {};
};

/* A string value of up to 8 characters that was met before, its bytes in one word, with V8's string once it was met
 * twice: "EUR" and "active" come again and again, and JSON.parse has one string for them all as well */
struct Word {
    uint64_t bytes = 0;
    Global<String> string;
};

/* The shapes of one thread. They are learned from what is sent to a server, so there is an end to them: learning one
 * takes from room what it may take of memory, here and in V8, and nothing gives it back, as V8 keeps some of it for
 * good. One is learned when it is met a second time: keys that are data seldom repeat */
struct Shapes {
    Shape root;
    Place text;
    size_t room = 4 << 20;
    /* the hashes of shapes met, each at its own place */
    size_t met[1024] = {};
    /* for each shape, the plans of the nodes that met it last */
    std::vector<std::array<Plan, 4>> plans;
    /* how many nodes were made */
    uint64_t nodes = 0;
};

/* The bodies of requests with their structure, as it was when their values were made: for the middleware that validates
 * them, which may come after others were read. A text has a number. Its place is taken by another when its number is
 * given back, and at the latest after PLACES others, or when all take more than WORDS: there is an end to what the
 * senders of bodies can make this keep */
struct Kept {
    static constexpr size_t PLACES = 1024, WORDS = 4 << 20;
    struct Place {
        uint64_t number = 0;
        Text text;
        /* idx, close and the bytes of the text */
        std::unique_ptr<uint32_t[]> words;
        size_t capacity = 0;
    };
    std::vector<Place> places;
    uint64_t texts = 0;
    size_t oldest = 0, words = 0;

    Place *find(uint64_t number) {
        Place *place = places.empty() ? nullptr : &places[number % PLACES];
        return number && place && place->number == number ? place : nullptr;
    }

    /* Keeps a copy of t, best in the place of a text that is not needed any more. 0 when it is too large */
    uint64_t add(const Text &t, uint64_t spare) {
        const size_t size = 2 * (size_t) t.n + 1 + (t.len + 3) / 4;
        if (size > WORDS / 4) return 0;
        if (places.empty()) places.resize(PLACES);
        Place *place = find(spare);
        if (!place) place = &places[oldest++ % PLACES];
        if (place->capacity < size) {
            words += size - place->capacity;
            place->words.reset(new uint32_t[size]);
            place->capacity = size;
            for (Place &other : places) {
                if (words <= WORDS) break;
                if (&other == place) continue;
                words -= other.capacity;
                other = Place();
            }
        }
        uint32_t *idx = place->words.get(), *close = idx + t.n + 1;
        memcpy(idx, t.idx, (t.n + 1) * sizeof(uint32_t));
        memcpy(close, t.close, t.n * sizeof(uint32_t));
        memcpy(close + t.n, t.buf, t.len);
        place->text = {(const uint8_t *) (close + t.n), t.len, idx, t.n, close, t.escapes, t.plain};
        return place->number = ++texts * PLACES + (uint64_t) (place - places.data());
    }
};

/* How the texts begin, up to their first digit, that were left to JSON.parse for the keys in them, and how many more
 * are left to it unseen before one is looked at again */
struct Left {
    uint64_t start = 0;
    uint32_t texts = 0;
};

/* A value of enum or const */
struct Constant {
    uint8_t type = NULL_TYPE;
    bool boolean = false;
    double number = 0;
    std::string string;
    /* the key of a member */
    std::string name;
    /* the items of an array, or the members of an object sorted by name */
    std::vector<Constant> items;
};

/* A pattern of a schema: an automaton, with another for each lookahead at its start, or where those do not do a RegExp
 * of the engine. The schemas of a thread share it: Zod writes the same few into each schema, of some kB each */
struct Pattern {
    std::vector<PatternCompiler::Part> parts;
    Global<RegExp> regexp;
    /* its key in State::patterns; that of a format has none */
    std::string_view source;
    /* how many schemas have it */
    size_t schemas = 0;
};

/* Formats that are not a pattern. WHOLE and INT32 are of numbers, the others of strings */
enum class Format : uint8_t { NONE, PATTERN, DATE_TIME, DATE, TIME, UUID, HOSTNAME, REGEX, WHOLE, INT32 };

/* The keywords of a schema, by the type of value they are about: a schema has those it uses only */
struct NumberKeywords {
    double maximum = INFINITY, minimum = -INFINITY, exclusiveMaximum = INFINITY, exclusiveMinimum = -INFINITY;
    /* 0 for none */
    double multipleOf = 0;
    Format format = Format::NONE;
};

struct StringKeywords {
    uint64_t minLength = 0, maxLength = UINT64_MAX;
    const Pattern *pattern = nullptr, *formatPattern = nullptr;
    Format format = Format::NONE;
    std::string formatName;
};

struct ArrayKeywords {
    uint64_t minItems = 0, maxItems = UINT64_MAX, minContains = 1, maxContains = UINT64_MAX;
    std::vector<Node *> prefixItems;
    Node *items = nullptr, *contains = nullptr, *unevaluatedItems = nullptr;
    bool uniqueItems = false;
    /* the types that items has, when none is array or object: see Validation::unique() */
    uint8_t itemTypes = 0;
    /* whether there is items or contains, or unevaluatedItems: no item is left for an unevaluatedItems outside */
    bool evaluatesAll = false, evaluatesRest = false;
};

struct Property {
    std::string name;
    /* null for a name that is looked for but not in properties: one required, or one that others depend on */
    Node *schema;
};

struct PatternProperty {
    const Pattern *pattern;
    Node *schema;
};

/* What has to hold when a property is there: an entry of dependentRequired, or with a schema of dependentSchemas */
struct Dependent {
    uint32_t property;
    std::vector<uint32_t> required;
    Node *schema;
};

struct ObjectKeywords {
    uint64_t minProperties = 0, maxProperties = UINT64_MAX;
    std::vector<Property> properties;
    /* when there are too many properties to look through: the place in properties, and one more, of each name, at its
     * hash or the next that was free */
    std::vector<uint32_t> table;
    std::vector<uint32_t> required;
    std::vector<PatternProperty> patternProperties;
    std::vector<Dependent> dependentRequired, dependentSchemas;
    Node *additionalProperties = nullptr, *propertyNames = nullptr, *unevaluatedProperties = nullptr;
    /* whether there is additionalProperties, or unevaluatedProperties: no member is left for an unevaluatedProperties
     * outside */
    bool evaluatesAll = false, evaluatesRest = false;
    /* whether all the members are looked at again, or those outside properties, and whether there are keywords that few
     * schemas have: see Validation::members(). Set by Compiler::simplify() */
    bool needsAll = false, needsOthers = false, hasMore = false;
    /* how many looks the names and patterns take in each object: see Validation::look(). Set by Compiler::simplify() */
    size_t looks = 0;

    /* The index of the property, or -1. Members mostly come in the order of the schema: next, the one after the last
     * found, is looked at first */
    int find(std::string_view name, uint32_t next = 0) const {
        auto is = [&](const Property &property) { return property.name.size() == name.size() && !memcmp(property.name.data(), name.data(), name.size()); };
        if (next < properties.size() && is(properties[next])) return (int) next;
        if (!table.empty()) {
            for (size_t h = std::hash<std::string_view>()(name);; h++) {
                const uint32_t k = table[h & (table.size() - 1)];
                if (!k || is(properties[k - 1])) return (int) k - 1;
            }
        }
        for (size_t k = 0; k < properties.size(); k++) {
            if (is(properties[k])) return (int) k;
        }
        return -1;
    }

    void add(std::string name, Node *schema) {
        properties.push_back({std::move(name), schema});
        if (properties.size() <= 8) return;
        size_t k = properties.size() - 1;
        if (2 * k >= table.size()) {
            table.assign(std::bit_ceil(4 * k), 0);
            k = 0;
        }
        for (; k < properties.size(); k++) {
            size_t h = std::hash<std::string_view>()(properties[k].name);
            while (table[h & (table.size() - 1)]) h++;
            table[h & (table.size() - 1)] = (uint32_t) k + 1;
        }
    }
};

/* The order of the strings of an enum: most are told apart by their length */
static bool isBefore(std::string_view a, std::string_view b) {
    return a.size() != b.size() ? a.size() < b.size() : a < b;
}

/* Those about a value of any type */
struct AnyKeywords {
    Node *ref = nullptr;
    /* how many schemas that are only another $ref it has passed on the way to that */
    uint32_t passed = 0;
    std::unique_ptr<Constant> constValue;
    /* const and enum as they are in the schema, for errors */
    std::string constText, enumText;
    /* the strings of enum, where they are in enumText, the shorter first, and what else is in it, with the strings that
     * have escapes */
    std::vector<std::string_view> enumStrings;
    std::vector<Constant> enumValues;
    std::vector<Node *> allOf, anyOf, oneOf;
    Node *notSchema = nullptr, *ifSchema = nullptr, *thenSchema = nullptr, *elseSchema = nullptr;
};

/* A compiled schema. A subschema is compiled once for each path that Ajv gives it in errors */
struct Node {
    /* no other node of this thread has it: for Plan */
    uint64_t id;
    /* its place in the schema, as a URI fragment, for errors: that of the schema it is in, then where in that. The root
     * and a schema that a $ref leads to are in none, and have "#" or the $ref */
    const Node *parent = nullptr;
    std::string step;
    /* Ajv makes a function of the root and of a schema that a $ref leads to and that has a $ref inside: the paths in
     * its errors start at # again */
    bool isFunction = false;
    bool never = false;
    /* no keyword but type: checked without going through the rest; or only a $ref */
    bool onlyType = true, onlyRef = false;
    /* whether another took its place: see Compiler::simplify() */
    bool replaced = false;
    uint8_t types = 0;
    /* the type, when there is one only and keywords for it: see Validation::wrongType() */
    uint8_t lateType = 0;
    /* for Compiler::visit(): its structural index in the schema, and the most schemas that follow each other for one
     * value from it on, itself the first; 0 until that is known */
    uint32_t at = 0, chain = 0;
    /* the schema that takes its place where it is only a $ref; of functions one stays, for Validation::inFunction */
    Node *end = nullptr;
    /* as it is in the schema, for errors */
    std::string typeText;
    std::unique_ptr<AnyKeywords> any;
    std::unique_ptr<NumberKeywords> number;
    std::unique_ptr<StringKeywords> string;
    std::unique_ptr<ArrayKeywords> array;
    std::unique_ptr<ObjectKeywords> object;

    void addPath(std::string &path) const {
        if (parent) parent->addPath(path);
        path += step;
    }
};

/* A compiled schema, with the function that validates by it */
struct Schema {
    std::vector<std::unique_ptr<Node>> nodes;
    /* those it has of State::patterns */
    std::unordered_set<Pattern *> patterns;
    Node *root = nullptr;
    ~Schema();
    /* A compact array of flat records can be built straight into a template. Every
     * declared key must occur exactly once and in order on this path. Other inputs
     * still go through the ordinary builder (including optional and repeated keys). */
    Global<DictionaryTemplate> records;
    std::vector<std::string> keys;
    static constexpr size_t MAX_FIELDS = 16;

    void prepareRecords(Isolate *isolate) {
        if (root->never || root->any || root->types != ARRAY_TYPE || !root->array) return;
        const auto &a = *root->array;
        const Node *item = a.items;
        if (!a.prefixItems.empty() || a.contains || a.uniqueItems || a.unevaluatedItems ||
            !item || item->never || item->any || item->types != OBJECT_TYPE || !item->object) return;
        const auto &o = *item->object;
        const size_t n = o.properties.size();
        if (!n || n > MAX_FIELDS || n < o.minProperties || n > o.maxProperties || o.propertyNames || o.hasMore) return;
        std::array<std::string_view, MAX_FIELDS> names;
        for (size_t j = 0; j < n; j++) {
            const auto &p = o.properties[j];
            const Node *v = p.schema;
            if (!v || v->never || v->any || p.name.empty() || isDigit(p.name[0])) return;
            for (unsigned char c : p.name) if (c < 32 || c >= 127 || c == '"' || c == 92) return;
            if (v->types == STRING_TYPE) {
                if (v->string && (v->string->pattern || v->string->formatPattern || v->string->format != Format::NONE)) return;
            } else if (v->types == INTEGER_TYPE || v->types == (NUMBER_TYPE | INTEGER_TYPE)) {
                if (v->number && (v->number->multipleOf || v->number->format != Format::NONE)) return;
            } else if (v->types != BOOLEAN_TYPE) return;
            names[j] = p.name;
        }
        for (const auto &p : o.properties) keys.push_back("\"" + p.name + "\":");
        records.Reset(isolate, DictionaryTemplate::New(isolate, MemorySpan<const std::string_view>(names.data(), n)));
    }
    /* all the errors are wanted, not only the first: up to maxErrors of them */
    bool allErrors = false;
    uint32_t maxErrors = 1000;
    Global<Function> function;
    /* errors is set on the function only when it changes: to null again after a failure */
    bool hasErrors = false;
};

/* The regular expressions of the engine, for the patterns that are not automata and for the format "regex". They run in
 * the middle of a validation, which reads a buffer and what the thread keeps: no code of the application may run then,
 * such as a RegExp.prototype.exec it has replaced. So they have a context of their own, which nothing else can reach.
 * It takes a millisecond and 150 kB, and is made for the first of them */
struct Engine {
    Global<Context> context;
    Global<Function> test;

    Local<Context> enter(Isolate *isolate) {
        if (context.IsEmpty()) {
            Local<Context> own = Context::New(isolate);
            auto member = [&](Local<Value> object, const char *name) {
                return object.As<Object>()->Get(own, String::NewFromUtf8(isolate, name).ToLocalChecked()).ToLocalChecked();
            };
            test.Reset(isolate, member(member(member(own->Global(), "RegExp"), "prototype"), "test").As<Function>());
            context.Reset(isolate, own);
        }
        return context.Get(isolate);
    }
};

struct TestedPattern;

/* What one thread keeps, made when the addon is loaded on it and freed when its environment is torn down: no
 * destructor of a thread_local runs at exit */
struct State {
    Scratch scratch;
    Shapes shapes;
    Word words[256];
    Left left[64];
    Kept kept;
    /* the compiled schemas whose functions are still alive */
    std::unordered_set<Schema *> schemas;
    /* the patterns of json.pattern() whose functions are */
    std::unordered_set<TestedPattern *> tested;
    /* the patterns of those schemas, by source */
    std::unordered_map<std::string, Pattern> patterns;
    /* the formats that compiled schemas have used, by name */
    std::unordered_map<std::string, Pattern> formats;
    Engine engine;
    /* what an error of a validator is made by */
    Global<DictionaryTemplate> error;
};

static thread_local State *threadState = nullptr;

Schema::~Schema() {
    for (Pattern *pattern : patterns) {
        if (!--pattern->schemas) threadState->patterns.erase(threadState->patterns.find(std::string(pattern->source)));
    }
}

static void appendWtf8(Isolate *isolate, Local<String> string, std::string &out, bool replaceLoneSurrogates) {
    size_t start = out.size();
#if V8_MAJOR_VERSION >= 13
    out.resize(start + string->Utf8LengthV2(isolate));
    string->WriteUtf8V2(isolate, out.data() + start, out.size() - start, replaceLoneSurrogates ? String::WriteFlags::kReplaceInvalidUtf8 : String::WriteFlags::kNone);
#else
    out.resize(start + string->Utf8Length(isolate));
    string->WriteUtf8(isolate, out.data() + start, (int) (out.size() - start), nullptr, String::NO_NULL_TERMINATION | (replaceLoneSurrogates ? String::REPLACE_INVALID_UTF8 : 0));
#endif
}

/* The bytes of a JSON text. An ArrayBuffer or a view of one is read in place. A string is written out as UTF-8 first,
 * a lone surrogate in it as U+FFFD; shared memory is copied first, as another thread may write to it meanwhile */
static bool bytesOf(Isolate *isolate, Local<Value> value, std::string &copy, const uint8_t *&buf, size_t &len) {
    bool shared = false;
    if (value->IsArrayBufferView()) {
        Local<ArrayBufferView> view = value.As<ArrayBufferView>();
        Local<ArrayBuffer> buffer = view->Buffer();
        len = view->ByteLength();
        buf = (const uint8_t *) buffer->Data() + view->ByteOffset();
        shared = buffer->IsSharedArrayBuffer();
    } else if (value->IsArrayBuffer()) {
        len = value.As<ArrayBuffer>()->ByteLength();
        buf = (const uint8_t *) value.As<ArrayBuffer>()->Data();
    } else if (value->IsSharedArrayBuffer()) {
        len = value.As<SharedArrayBuffer>()->ByteLength();
        buf = (const uint8_t *) value.As<SharedArrayBuffer>()->Data();
        shared = true;
    } else if (value->IsString()) {
        copy.clear();
        appendWtf8(isolate, value.As<String>(), copy, true);
        buf = (const uint8_t *) copy.data();
        len = copy.size();
    } else {
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "JSON is passed as a String, an ArrayBuffer or an ArrayBufferView.")));
        return false;
    }
    if (shared) {
        copy.assign((const char *) buf, len);
        buf = (const uint8_t *) copy.data();
    }
    if (!len) buf = (const uint8_t *) "";
    return true;
}

/* The tokens of the JSON Pointer, appended to tokens, with where each ends; false when it is not one */
static bool appendTokens(std::string_view pointer, std::string &tokens, std::vector<uint32_t> &ends) {
    size_t p = 0;
    while (p < pointer.size()) {
        if (pointer[p++] != '/') return false;
        while (p < pointer.size() && pointer[p] != '/') {
            char c = pointer[p++];
            if (c == '~') {
                if (p == pointer.size() || (pointer[p] != '0' && pointer[p] != '1')) return false;
                c = pointer[p++] == '0' ? '~' : '/';
            }
            tokens += c;
        }
        ends.push_back((uint32_t) tokens.size());
    }
    return true;
}

/* One token of a JSON Pointer */
static std::string pointerToken(std::string_view name) {
    std::string token;
    for (char c : name) {
        if (c == '~') token += "~0";
        else if (c == '/') token += "~1";
        else token += c;
    }
    return token;
}

/* The structural index of the member of the object at i with that key, the last if there are several (JSON.parse keeps
 * the last), or of the item of the array at i at that index; n when there is none */
static uint32_t child(const Text &t, uint32_t i, std::string_view token, std::string &decoded) {
    uint32_t found = t.n;
    if (t.at(i) == '{') {
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            /* a key is at least as long as its decoded form */
            if (t.raw(j).size() >= token.size() && decode(t, j, decoded) == token) found = j + 2;
        }
    } else if (t.at(i) == '[') {
        /* an index is written without leading zeros */
        if (token.empty() || token.size() > 10 || (token.size() > 1 && token[0] == '0')) return t.n;
        uint64_t index = 0;
        for (char c : token) {
            if (!isDigit(c)) return t.n;
            index = index * 10 + (c - '0');
        }
        uint64_t k = 0;
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j), k++) {
            if (k == index) return j;
        }
    }
    return found;
}

/* The JSON Pointer of the value at structural index target; a key stands for its object */
static std::string instancePath(const Text &t, uint32_t target) {
    std::string path, decoded;
    uint32_t i = 0;
    while (i != target) {
        uint8_t c = t.at(i);
        if ((c != '{' && c != '[') || target > t.close[i]) break;
        uint32_t found = UINT32_MAX, k = 0;
        for (uint32_t j = i + 1; t.at(j) != (c == '{' ? '}' : ']'); j = t.next(c == '{' ? j + 2 : j), k++) {
            if (c == '{' && target == j) return path;
            uint32_t value = c == '{' ? j + 2 : j;
            if (target >= value && target < t.after(value)) {
                path += "/" + (c == '{' ? pointerToken(decode(t, j, decoded)) : std::to_string(k));
                found = value;
                break;
            }
        }
        if (found == UINT32_MAX) break;
        i = found;
    }
    return path;
}

/* s is WTF-8, as decode() makes it: a lone surrogate, which V8 does not take in UTF-8, stays one */
static Local<String> v8String(Isolate *isolate, std::string_view s) {
    size_t lone = 0;
    while ((lone = s.find('\xED', lone)) != std::string_view::npos && (uint8_t) s[lone + 1] < 0xA0) lone++;
    if (lone == std::string_view::npos) {
        return String::NewFromUtf8(isolate, s.data(), NewStringType::kNormal, (int) s.size()).ToLocalChecked();
    }
    std::vector<uint16_t> units;
    for (size_t p = 0; p < s.size();) {
        uint8_t c = (uint8_t) s[p++];
        int more = c < 0xC0 ? 0 : c < 0xE0 ? 1 : c < 0xF0 ? 2 : 3;
        uint32_t cp = more ? c & (0x3F >> more) : c;
        for (; more; more--) cp = (cp << 6) | ((uint8_t) s[p++] & 0x3F);
        if (cp >= 0x10000) {
            units.push_back((uint16_t) (0xD7C0 + (cp >> 10)));
            cp = 0xDC00 + (cp & 0x3FF);
        }
        units.push_back((uint16_t) cp);
    }
    return String::NewFromTwoByte(isolate, units.data(), NewStringType::kNormal, (int) units.size()).ToLocalChecked();
}

static const char *const TYPE_NAMES[] = {"null", "boolean", "object", "array", "number", "integer", "string"};

/* Keywords that say something about a value without refusing any: those of JSON Schema, then those of OpenAPI, where
 * also any keyword that starts with x- is one */
static const std::unordered_set<std::string_view> ANNOTATIONS = {"title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly", "$comment",
    "contentEncoding", "contentMediaType", "contentSchema", "example", "externalDocs", "xml", "discriminator"};

/* The place of a name in a URI fragment, as Ajv writes it: what encodeURIComponent makes of the token of a JSON Pointer */
static std::string fragmentToken(std::string_view name) {
    std::string out;
    const std::string token = pointerToken(name);
    for (size_t k = 0; k < token.size(); k++) {
        uint8_t c = (uint8_t) token[k];
        if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c && strchr("-_.!~*'()", c))) {
            out += (char) c;
        } else if (c == 0xED && (uint8_t) token[k + 1] >= 0xA0) {
            /* a lone surrogate, as U+FFFD */
            out += "%EF%BF%BD";
            k += 2;
        } else {
            out += '%';
            out += "0123456789ABCDEF"[c >> 4];
            out += "0123456789ABCDEF"[c & 15];
        }
    }
    return out;
}

/* A URI in its parts, of one without a fragment. A part that is there has its colon, slashes or question mark */
struct Uri {
    std::string_view scheme, authority, path, query;

    Uri(std::string_view uri) {
        const size_t colon = uri.find_first_of(":/?");
        if (colon != std::string_view::npos && colon && uri[colon] == ':') scheme = cut(uri, colon + 1);
        if (uri.substr(0, 2) == "//") authority = cut(uri, std::min(uri.find_first_of("/?", 2), uri.size()));
        path = cut(uri, std::min(uri.find('?'), uri.size()));
        query = uri;
    }

private:
    static std::string_view cut(std::string_view &uri, size_t size) {
        std::string_view part = uri.substr(0, size);
        uri.remove_prefix(size);
        return part;
    }
};

/* The URI that a reference stands for where base is the URI, as RFC 3986 (5.2) has it: neither has a fragment */
static std::string resolveUri(std::string_view base, std::string_view reference) {
    Uri uri(reference);
    const Uri from(base);
    std::string path(uri.path);
    if (uri.scheme.empty()) {
        uri.scheme = from.scheme;
        if (uri.authority.empty()) {
            uri.authority = from.authority;
            if (path.empty()) {
                path = from.path;
                if (uri.query.empty()) uri.query = from.query;
            } else if (path[0] != '/') {
                /* in front of it, in place: one allocation, as a long base is copied for each $id and $ref */
                path.insert(0, from.authority.size() && from.path.empty() ? std::string_view("/") : from.path.substr(0, from.path.rfind('/') + 1));
            }
        }
    }
    const bool absolute = path.size() && path[0] == '/';
    std::vector<std::string_view> segments;
    for (size_t start = 0, end; start <= path.size(); start = end + 1) {
        end = std::min(path.find('/', start), path.size());
        const std::string_view segment = std::string_view(path).substr(start, end - start);
        if (segment != "." && segment != "..") {
            segments.push_back(segment);
            continue;
        }
        if (segment == ".." && segments.size() > absolute) segments.pop_back();
        if (end == path.size()) segments.push_back("");
    }
    std::string out;
    out.reserve(uri.scheme.size() + uri.authority.size() + path.size() + 1 + uri.query.size());
    out.append(uri.scheme).append(uri.authority);
    for (size_t k = 0; k < segments.size(); k++) {
        if (k) out += '/';
        out.append(segments[k]);
    }
    out.append(uri.query);
    return out;
}

/* Whether a reference has a fragment. None for Ajv is an empty one, and /, which would be a member named "" */
static bool hasFragment(std::string_view reference) {
    const size_t hash = reference.find('#');
    return hash != std::string_view::npos && reference.substr(hash) != "#" && reference.substr(hash) != "#/";
}

/* Compiles the JSON text of a schema. A keyword outside the subset, or a value the meta-schema of draft 2020-12 (or
 * Ajv) refuses, is an error; annotations are left out */
class Compiler {
    Isolate *isolate;
    const Text &t;
    Schema &schema;
    State &state;
    /* the formats the application knows, that are not checked */
    const std::unordered_set<std::string> &knownFormats;
    /* the root, the schemas that a $ref leads to, and the members of $defs that none does, by structural index and path */
    std::map<std::pair<uint32_t, std::string>, Node *> starts;
    /* those of them to be compiled after the one at hand: a chain of references is no recursion here */
    std::vector<Node *> waiting;
    /* the members of $defs */
    std::vector<uint32_t> definitions;
    /* how many tokens the schemas may take that a $ref leads to: one is compiled again for each other path it has */
    int64_t room;
    /* what is left of the work that its patterns may take: those past that are the engine's */
    int64_t patternWork = 4 * PatternCompiler::MAX_WORK;
    /* whether what is compiled is kept: the patterns and formats of a definition that nothing refers to are not made */
    bool keeping = true;
    /* where a schema leads that is only a $ref, past others like it, and how many those are with itself */
    struct Chain {
        uint32_t end, length;
    };
    std::unordered_map<uint32_t, Chain> chains;
    /* What findReferences() finds, at the first $ref: for each object the innermost schema with an $id around it, or the
     * root; the URI of each of those; the keys in order that are a $ref; and the schemas by their URI, t.n for one that
     * is given twice */
    std::vector<uint32_t> resources, references;
    std::unordered_map<uint32_t, std::string> uris;
    std::unordered_map<std::string, uint32_t> ids;
    /* the members by key, or the items by index, of what is too large to be looked through for each pointer */
    std::unordered_map<uint32_t, std::unordered_map<std::string, uint32_t>> children;
    std::string decoded;
    int depth = 1;

public:
    std::string error;

    Compiler(Isolate *isolate, const Text &t, Schema &schema, State &state, const std::unordered_set<std::string> &knownFormats)
        : isolate(isolate), t(t), schema(schema), state(state), knownFormats(knownFormats), room(16 * ((int64_t) t.n + 1000)) {}

    bool compile() {
        schema.root = start(0, "#");
        if (!compileWaiting()) return false;
        /* a definition that nothing refers to is checked, not kept */
        const size_t used = schema.nodes.size();
        keeping = false;
        for (size_t k = 0; k < definitions.size(); k++) {
            auto it = starts.lower_bound({definitions[k], ""});
            if (it != starts.end() && it->first.first == definitions[k]) continue;
            start(definitions[k], "#");
            if (!compileWaiting()) return false;
        }
        for (auto &node : schema.nodes) {
            if (!visit(node.get(), 0)) return false;
        }
        schema.nodes.resize(used);
        for (auto &node : schema.nodes) simplify(*node);
        std::erase_if(schema.nodes, [](const auto &node) { return node->replaced; });
        schema.nodes.shrink_to_fit();
        return true;
    }

private:
    Node *add(uint32_t i, const Node *parent, std::string step) {
        schema.nodes.push_back(std::make_unique<Node>());
        Node *node = schema.nodes.back().get();
        node->id = ++state.shapes.nodes;
        node->at = i;
        node->parent = parent;
        node->step = std::move(step);
        return node;
    }

    /* The schema at i, whose place in its parent is step; null on error */
    Node *compile(uint32_t i, const Node *parent, std::string step) {
        if (depth >= 256) return fail(i, "is nested too deep");
        Node *node = add(i, parent, std::move(step));
        depth++;
        bool ok = fill(node, i);
        depth--;
        return ok ? node : nullptr;
    }

    /* The schema at i, where a path starts: it is compiled later, with what is in it */
    Node *start(uint32_t i, const std::string &path) {
        Node *&node = starts[{i, path}];
        if (!node) {
            node = add(i, nullptr, path);
            node->isFunction = path == "#";
            waiting.push_back(node);
        }
        return node;
    }

    bool compileWaiting() {
        while (waiting.size()) {
            Node *node = waiting.back();
            waiting.pop_back();
            if (!fill(node, node->at)) return false;
        }
        return true;
    }

    /* The place of what is at i in the schema is found only for an error */
    Node *fail(uint32_t i, const std::string &message) {
        if (error.empty()) error = "schema at #" + instancePath(t, i) + " " + message;
        return nullptr;
    }

    /* Follows $ref and the keywords that apply a schema to the same value, from a node that level others lead to. A cycle
     * of them would never end, and no text would pass a chain longer than MAX_DEPTH */
    bool visit(Node *node, uint32_t level) {
        constexpr uint32_t OPEN = UINT32_MAX;
        if (node->chain == OPEN) return fail(node->at, "refers to itself without going into the value");
        if (level + std::max(node->chain, 1u) > MAX_DEPTH) return fail(node->at, "is nested too deep");
        if (node->chain) return true;
        node->chain = OPEN;
        node->end = node;
        uint32_t chain = 1;
        auto next = [&](Node *schema, uint32_t passed = 0) {
            if (!schema) return true;
            if (!visit(schema, level + 1 + passed)) return false;
            chain = std::max(chain, 1 + passed + schema->chain);
            return true;
        };
        if (node->any) {
            AnyKeywords &any = *node->any;
            if (!next(any.ref, any.passed)) return false;
            if (node->onlyRef && !any.ref->never && (!node->isFunction || any.ref->end->isFunction)) node->end = any.ref->end;
            for (Node *schema : {any.notSchema, any.ifSchema, any.thenSchema, any.elseSchema}) {
                if (!next(schema)) return false;
            }
            for (auto *list : {&any.allOf, &any.anyOf, &any.oneOf}) {
                for (Node *schema : *list) {
                    if (!next(schema)) return false;
                }
            }
        }
        if (node->object) {
            for (Dependent &dependent : node->object->dependentSchemas) {
                if (!next(dependent.schema)) return false;
            }
        }
        node->chain = chain;
        return true;
    }

    /* Takes the schema that a $ref leads to in place of one that is only the $ref, but for a false, which is no
     * keyword's own then, and leaves out those that every value passes. As Ajv it also leaves out an if without a then
     * or an else that says something */
    static void simplify(Node &node) {
        constexpr uint8_t ANY = NULL_TYPE | BOOLEAN_TYPE | OBJECT_TYPE | ARRAY_TYPE | NUMBER_TYPE | INTEGER_TYPE | STRING_TYPE;
        auto follow = [](Node *&schema) {
            if (!schema || schema->end == schema) return;
            schema->replaced = true;
            schema = schema->end;
        };
        auto drop = [&](Node *&schema, uint8_t types) {
            follow(schema);
            if (schema && schema->onlyType && (!schema->types || (schema->types & types) == types)) schema = nullptr;
        };
        if (node.any) {
            for (Node **schema : {&node.any->thenSchema, &node.any->elseSchema}) {
                if (*schema && (*schema)->onlyType && !(*schema)->types) *schema = nullptr;
            }
            if (!node.any->thenSchema && !node.any->elseSchema) node.any->ifSchema = nullptr;
        }
        if (node.array) {
            if (node.array->items && !(node.array->items->types & (ARRAY_TYPE | OBJECT_TYPE))) node.array->itemTypes = node.array->items->types;
            for (Node *&schema : node.array->prefixItems) follow(schema);
            follow(node.array->contains);
            drop(node.array->items, ANY);
            drop(node.array->unevaluatedItems, ANY);
        }
        if (node.object) {
            ObjectKeywords &o = *node.object;
            o.properties.shrink_to_fit();
            for (Property &property : o.properties) follow(property.schema);
            for (PatternProperty &property : o.patternProperties) follow(property.schema);
            drop(o.additionalProperties, ANY);
            drop(o.unevaluatedProperties, ANY);
            if (o.propertyNames && o.propertyNames->onlyType && (!o.propertyNames->types || (o.propertyNames->types & STRING_TYPE))) o.propertyNames = nullptr;
            o.needsAll = o.propertyNames || o.patternProperties.size() || o.unevaluatedProperties;
            o.needsOthers = o.needsAll || o.additionalProperties || o.minProperties || o.maxProperties != UINT64_MAX;
            o.hasMore = o.patternProperties.size() || o.dependentRequired.size() || o.dependentSchemas.size() || o.unevaluatedProperties;
            o.looks = o.properties.size() + o.required.size() + o.patternProperties.size() + o.dependentSchemas.size();
            for (const Dependent &dependent : o.dependentRequired) o.looks += 1 + dependent.required.size();
            o.looks *= 4;
        }
    }

    std::string key(uint32_t i) {
        return std::string(decode(t, i, decoded));
    }

    /* the JSON text of the value at i */
    std::string text(uint32_t i) {
        uint8_t c = t.at(i);
        size_t end = c == '"' ? t.close[i] : c == '{' || c == '[' ? t.idx[t.close[i]] + 1 : t.tokenEnd(i);
        return std::string((const char *) t.buf + t.idx[i], end - t.idx[i]);
    }

    bool isNumberToken(uint32_t i) {
        uint8_t c = t.at(i);
        return c == '-' || isDigit(c);
    }

    bool count(uint32_t i, uint64_t &out) {
        double d = isNumberToken(i) ? t.number(i) : -1;
        if (!(d >= 0) || d != std::floor(d) || std::isinf(d)) {
            fail(i, "must be a non-negative integer");
            return false;
        }
        out = d >= 1.8446744073709552e19 ? UINT64_MAX : (uint64_t) d;
        return true;
    }

    bool schemaArray(uint32_t i, const Node *parent, const std::string &step, std::vector<Node *> &out) {
        if (t.at(i) != '[' || t.at(i + 1) == ']') {
            fail(i, "must be a non-empty array of schemas");
            return false;
        }
        int k = 0;
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
            Node *node = compile(j, parent, step + "/" + std::to_string(k++));
            if (!node) return false;
            out.push_back(node);
        }
        return true;
    }

    /* The slots of the names in the array at i */
    bool names(uint32_t i, ObjectKeywords &object, std::vector<uint32_t> &slots) {
        bool valid = t.at(i) == '[';
        for (uint32_t k = i + 1; valid && t.at(k) != ']'; k = t.next(k)) {
            valid = t.at(k) == '"';
            if (valid) slots.push_back(slotOf(object, key(k)));
        }
        if (!valid) {
            fail(i, "must be an array of strings");
            return false;
        }
        std::vector<uint32_t> sorted = slots;
        std::sort(sorted.begin(), sorted.end());
        if (std::adjacent_find(sorted.begin(), sorted.end()) != sorted.end()) {
            fail(i, "must not repeat a name");
            return false;
        }
        return true;
    }

    /* False when it is nested deeper than a value may be that is validated */
    bool constant(uint32_t i, Constant &c, uint32_t level = 0) {
        switch (t.at(i)) {
        case 'n': c.type = NULL_TYPE; break;
        case 't': case 'f': c.type = BOOLEAN_TYPE; c.boolean = t.at(i) == 't'; break;
        case '"': c.type = STRING_TYPE; c.string = key(i); break;
        case '[':
            if (level == MAX_DEPTH) return false;
            c.type = ARRAY_TYPE;
            for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
                c.items.emplace_back();
                if (!constant(j, c.items.back(), level + 1)) return false;
            }
            break;
        case '{':
            if (level == MAX_DEPTH) return false;
            c.type = OBJECT_TYPE;
            /* no key comes twice in what JSON.stringify writes */
            for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
                c.items.emplace_back();
                c.items.back().name = key(j);
                if (!constant(j + 2, c.items.back(), level + 1)) return false;
            }
            std::sort(c.items.begin(), c.items.end(), [](const Constant &a, const Constant &b) { return a.name < b.name; });
            break;
        default: c.type = NUMBER_TYPE; c.number = t.number(i);
        }
        return true;
    }

    /* The structural index the JSON Pointer of a fragment leads to from the schema at i, or n. As in Ajv a %2F is in a
     * name, not between two */
    uint32_t resolve(uint32_t i, std::string_view fragment) {
        if (fragment.empty() || fragment[0] != '/') return t.n;
        for (size_t start = 1, end; i != t.n && start <= fragment.size(); start = end + 1) {
            end = std::min(fragment.find('/', start), fragment.size());
            std::string name;
            for (size_t k = start; k < end; k++) {
                if (fragment[k] == '%' && k + 2 < end && hexDigit(fragment[k + 1]) >= 0 && hexDigit(fragment[k + 2]) >= 0) {
                    name += (char) (hexDigit(fragment[k + 1]) * 16 + hexDigit(fragment[k + 2]));
                    k += 2;
                } else {
                    name += fragment[k];
                }
            }
            std::string token;
            for (size_t k = 0; k < name.size(); k++) {
                if (name[k] != '~') {
                    token += name[k];
                    continue;
                }
                if (++k == name.size() || (name[k] != '0' && name[k] != '1')) return t.n;
                token += name[k] == '0' ? '~' : '/';
            }
            i = childOf(i, token);
        }
        return i;
    }

    uint32_t childOf(uint32_t i, const std::string &token) {
        if (t.after(i) - i <= 64) return child(t, i, token, decoded);
        auto [it, added] = children.try_emplace(i);
        if (added) {
            const bool isObject = t.at(i) == '{';
            uint32_t index = 0;
            for (uint32_t j = i + 1; t.at(j) != ']' && t.at(j) != '}'; j = t.next(isObject ? j + 2 : j)) {
                it->second.emplace(isObject ? key(j) : std::to_string(index++), isObject ? j + 2 : j);
            }
        }
        auto found = it->second.find(token);
        return found == it->second.end() ? t.n : found->second;
    }

    bool findReferences() {
        resources.resize(t.n);
        /* the objects and arrays that i is in: the schema with an $id, or the root, and what is in it: schemas, data that
         * may have members of any name, or a schema for each name */
        enum Inside : uint8_t { SCHEMA, DATA, NAMES };
        struct Level {
            uint32_t resource;
            Inside inside;
        };
        std::vector<Level> around = {{0, SCHEMA}};
        uris[0] = "";
        for (uint32_t i = 0; i < t.n; i++) {
            const uint8_t c = t.at(i);
            if (c == '{' || c == '[') {
                const Level outer = around.back();
                Level level = {outer.resource, outer.inside == NAMES ? SCHEMA : outer.inside};
                if (i && t.at(i - 1) == ':' && outer.inside == SCHEMA) {
                    const std::string_view keyword = t.raw(i - 2);
                    if (keyword == "enum" || keyword == "const" || keyword == "default" || keyword == "examples" || keyword == "example") level.inside = DATA;
                    else if (c == '{' && (keyword == "properties" || keyword == "patternProperties" || keyword == "$defs" || keyword == "definitions" || keyword == "dependentSchemas")) level.inside = NAMES;
                }
                const uint32_t v = c == '{' && level.inside == SCHEMA ? child(t, i, "$id", decoded) : t.n;
                std::string id = v == t.n || t.at(v) != '"' ? "" : key(v);
                id.resize(std::min(id.find('#'), id.size()));
                if (id.size() || !i) {
                    std::string uri = resolveUri(uris[outer.resource], id);
                    if (uri.size() > MAX_URI) {
                        fail(v, "stands for a URI of more than " + std::to_string(MAX_URI) + " bytes");
                        return false;
                    }
                    auto [it, added] = ids.emplace(uri, i);
                    if (!added) it->second = t.n;
                    uris[i] = std::move(uri);
                    level.resource = i;
                }
                resources[i] = level.resource;
                around.push_back(level);
            } else if (c == '}' || c == ']') {
                around.pop_back();
            } else if (c == '"' && t.at(i + 1) == ':') {
                const std::string_view keyword = t.raw(i);
                if (keyword == "$ref" || keyword == "$dynamicRef" || keyword == "$recursiveRef" || keyword == "$dynamicAnchor" || keyword == "$recursiveAnchor") references.push_back(i);
            }
        }
        return true;
    }

    /* The structural index of the schema that a $ref in the schema at i leads to, or n */
    uint32_t target(uint32_t i, std::string_view ref) {
        const size_t hash = std::min(ref.find('#'), ref.size());
        uint32_t from = resources[i];
        if (hash) {
            auto it = ids.find(resolveUri(uris[from], ref.substr(0, hash)));
            from = it == ids.end() ? t.n : it->second;
        }
        return from == t.n || !hasFragment(ref) ? from : resolve(from, ref.substr(hash + 1));
    }

    /* Whether Ajv makes a function of the schema at i, as it does when there is a $ref inside: the paths in its errors
     * start again at #. Other schemas are put where the $ref is, and their paths start with it */
    bool hasRef(uint32_t i) {
        auto first = std::lower_bound(references.begin(), references.end(), i);
        return first != references.end() && *first < t.after(i);
    }

    static bool isAnnotation(std::string_view keyword) {
        return ANNOTATIONS.count(keyword) || keyword.substr(0, 2) == "x-";
    }

    /* The value of the $ref of the schema at i, when for Ajv it is nothing else, or n */
    uint32_t onlyRef(uint32_t i) {
        uint32_t ref = t.n;
        for (uint32_t j = i + 1; t.at(i) == '{' && t.at(j) != '}'; j = t.next(j + 2)) {
            const std::string keyword = key(j);
            if (keyword == "$ref" && t.at(j + 2) == '"') ref = j + 2;
            else if ((!isAnnotation(keyword) && keyword != "$defs" && keyword != "definitions" && keyword != "$id" && keyword != "$schema") || keyword == "$comment") return t.n;
        }
        return ref;
    }

    bool refer(Node *node, uint32_t i, uint32_t v) {
        const std::string ref = t.at(v) == '"' ? key(v) : "#a";
        if (resources.empty() && !findReferences()) return false;
        uint32_t k = target(i, ref), next;
        /* a schema that is only another $ref is followed, once for all that lead to it, but as in Ajv not where that is a
         * URI alone. Where they go round the first of them is the end: visit() finds that it refers to itself */
        std::vector<uint32_t> passed;
        while (k != t.n && chains.try_emplace(k, Chain{k, 0}).second && (next = onlyRef(k)) != t.n && hasFragment(key(next))) {
            passed.push_back(k);
            if (passed.size() == MAX_DEPTH) {
                fail(k, "is nested too deep");
                return false;
            }
            k = target(k, key(next));
        }
        if (k == t.n) {
            fail(v, "must be a JSON Pointer into this schema, as \"#/$defs/name\", or the $id of a schema in it");
            return false;
        }
        Chain chain = chains[k];
        for (; passed.size(); passed.pop_back()) {
            chain.length++;
            chains[passed.back()] = chain;
        }
        const size_t before = waiting.size();
        node->any->passed = chain.length;
        node->any->ref = start(chain.end, !chain.end || hasRef(chain.end) ? "#" : ref);
        if (waiting.size() != before && (room -= t.after(chain.end) - chain.end) < 0) {
            fail(chain.end, "is referred to in too many ways");
            return false;
        }
        return true;
    }

    /* Whether the engine takes the source at i as a pattern. That is all a schema that is not kept needs of it */
    bool isPattern(uint32_t i, Local<String> source) {
        TryCatch tryCatch(isolate);
        if (!RegExp::New(isolate->GetCurrentContext(), source, RegExp::kUnicode).IsEmpty()) return true;
        Local<Value> message;
        const bool has = tryCatch.Exception()->IsObject() &&
            tryCatch.Exception().As<Object>()->Get(isolate->GetCurrentContext(), String::NewFromUtf8Literal(isolate, "message")).ToLocal(&message);
        String::Utf8Value reason(isolate, has ? message : Null(isolate).As<Value>());
        fail(i, "must be a regular expression: " + std::string(*reason, reason.length()));
        return false;
    }

    /* The pattern whose source is at i, or null */
    const Pattern *pattern(uint32_t i) {
        const std::string source = key(i);
        if (!keeping) {
            static const Pattern none;
            return isPattern(i, v8String(isolate, source)) ? &none : nullptr;
        }
        auto it = state.patterns.try_emplace(source).first;
        Pattern &pattern = it->second;
        if (!schema.patterns.insert(&pattern).second) return &pattern;
        /* counted before the engine is asked for anything: it may collect the last other schema that has the pattern */
        const bool added = !pattern.schemas++;
        pattern.source = it->first;
        Local<String> string = v8String(isolate, source);
        if (added && !isPattern(i, string)) return nullptr;
        /* another schema may have had no work left for it */
        if (pattern.parts.empty()) pattern.parts = PatternCompiler(source).compile(patternWork);
        if (pattern.parts.size()) {
            pattern.regexp.Reset();
        } else if (pattern.regexp.IsEmpty()) {
            Local<Context> context = state.engine.enter(isolate);
            pattern.regexp.Reset(isolate, RegExp::New(context, string, RegExp::kUnicode).ToLocalChecked());
        }
        return &pattern;
    }

    /* Whether the schema has a pattern, in itself or in its allOf */
    bool hasPattern(uint32_t i) {
        if (child(t, i, "pattern", decoded) != t.n) return true;
        uint32_t all = child(t, i, "allOf", decoded);
        for (uint32_t j = all + 1; all != t.n && t.at(all) == '[' && t.at(j) != ']'; j = t.next(j)) {
            if (t.at(j) == '{' && child(t, j, "pattern", decoded) != t.n) return true;
        }
        return false;
    }

    bool format(Node *node, uint32_t i, uint32_t v) {
        if (t.at(v) != '"') {
            fail(v, "must be a string");
            return false;
        }
        const std::string name = key(v);
        StringKeywords &string = keywords(node->string);
        string.formatName = name;
        if (knownFormats.count(name) || name == "float" || name == "double" || name == "password" || name == "binary") return true;
        if (name == "date-time") string.format = Format::DATE_TIME;
        else if (name == "date") string.format = Format::DATE;
        else if (name == "time") string.format = Format::TIME;
        else if (name == "uuid") string.format = Format::UUID;
        else if (name == "hostname") string.format = Format::HOSTNAME;
        else if (name == "int32") keywords(node->number).format = Format::INT32;
        else if (name == "int64") keywords(node->number).format = Format::WHOLE;
        else if (name == "regex") {
            string.format = Format::REGEX;
            if (keeping) state.engine.enter(isolate);
        } else {
            auto found = state.formats.find(name);
            if (found == state.formats.end()) {
                const std::string source = formatPattern(name);
                if (source.empty()) {
                    /* a name of the application's own, where its pattern says what it means */
                    if (hasPattern(i)) return true;
                    fail(v, "is \"" + name + "\", a format that is not known: name it in the option formats, or give its pattern");
                    return false;
                }
                if (!keeping) return true;
                int64_t work = PatternCompiler::MAX_WORK;
                found = state.formats.try_emplace(name).first;
                found->second.parts = PatternCompiler(source).compile(work);
            }
            string.format = Format::PATTERN;
            string.formatPattern = &found->second;
        }
        return true;
    }

    /* The keywords for one type of value, made when the first of them is met */
    template <typename T>
    static T &keywords(std::unique_ptr<T> &group) {
        if (!group) group = std::make_unique<T>();
        return *group;
    }

    /* The index of a property by its name, whether or not it is in properties */
    static uint32_t slotOf(ObjectKeywords &object, const std::string &name) {
        const int k = object.find(name);
        if (k >= 0) return (uint32_t) k;
        object.add(name, nullptr);
        return (uint32_t) object.properties.size() - 1;
    }

    bool type(Node *node, uint32_t v, uint8_t &only) {
        std::vector<uint32_t> names;
        if (t.at(v) == '"') {
            names.push_back(v);
        } else if (t.at(v) == '[' && t.at(v + 1) != ']') {
            for (uint32_t k = v + 1; t.at(k) != ']'; k = t.next(k)) names.push_back(k);
        } else {
            fail(v, "must be a type name or a non-empty array of them");
            return false;
        }
        for (uint32_t k : names) {
            std::string name = t.at(k) == '"' ? key(k) : "";
            int bit = -1;
            for (int b = 0; b < 7; b++) {
                if (name == TYPE_NAMES[b]) bit = b;
            }
            if (bit < 0 || (node->types & (1 << bit))) {
                fail(v, "must name each type once, of null, boolean, object, array, number, integer and string");
                return false;
            }
            node->types |= 1 << bit;
        }
        only = names.size() == 1 ? node->types : 0;
        /* an integer is a number */
        if (node->types & NUMBER_TYPE) node->types |= INTEGER_TYPE;
        node->typeText = text(v);
        return true;
    }

    bool fill(Node *node, uint32_t i) {
        uint8_t c = t.at(i);
        if (c == 't') return true;
        if (c == 'f') {
            node->never = true;
            node->onlyType = false;
            return true;
        }
        if (c != '{') {
            fail(i, "must be an object or a boolean");
            return false;
        }
        uint8_t onlyType = 0;
        bool hasFormat = false;
        int validating = 0;
        uint32_t nullable = t.n, required = t.n, dependentRequired = t.n, dependentSchemas = t.n;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            const std::string keyword = key(j);
            const uint32_t v = j + 2;
            const uint8_t vc = t.at(v);
            const std::string step = "/" + keyword;
            bool validates = true;
            if (keyword == "type") {
                if (!type(node, v, onlyType)) return false;
                /* a schema of only a type is checked in a step */
                validates = false;
            } else if (keyword == "nullable") {
                if (vc != 't' && vc != 'f') {
                    fail(v, "must be a boolean");
                    return false;
                }
                nullable = v;
                validates = false;
            } else if (keyword == "minimum" || keyword == "maximum" || keyword == "exclusiveMinimum" || keyword == "exclusiveMaximum" || keyword == "multipleOf") {
                if (!isNumberToken(v)) {
                    fail(v, "must be a number");
                    return false;
                }
                NumberKeywords &number = keywords(node->number);
                double d = t.number(v);
                if (keyword == "multipleOf" && (!(d > 0) || std::isinf(d))) {
                    fail(v, "must be greater than 0");
                    return false;
                }
                (keyword == "minimum" ? number.minimum : keyword == "maximum" ? number.maximum : keyword == "exclusiveMinimum" ? number.exclusiveMinimum :
                    keyword == "exclusiveMaximum" ? number.exclusiveMaximum : number.multipleOf) = d;
            } else if (keyword == "minLength" || keyword == "maxLength") {
                StringKeywords &string = keywords(node->string);
                if (!count(v, keyword == "minLength" ? string.minLength : string.maxLength)) return false;
            } else if (keyword == "pattern") {
                if (vc != '"') {
                    fail(v, "must be a string");
                    return false;
                }
                if (!(keywords(node->string).pattern = pattern(v))) return false;
            } else if (keyword == "format") {
                hasFormat = true;
                if (!format(node, i, v)) return false;
            } else if (keyword == "minItems" || keyword == "maxItems" || keyword == "minContains" || keyword == "maxContains") {
                ArrayKeywords &array = keywords(node->array);
                if (!count(v, keyword == "minItems" ? array.minItems : keyword == "maxItems" ? array.maxItems : keyword == "minContains" ? array.minContains : array.maxContains)) return false;
            } else if (keyword == "uniqueItems") {
                if (vc != 't' && vc != 'f') {
                    fail(v, "must be a boolean");
                    return false;
                }
                keywords(node->array).uniqueItems = vc == 't';
            } else if (keyword == "items" || keyword == "contains" || keyword == "unevaluatedItems") {
                ArrayKeywords &array = keywords(node->array);
                if (!((keyword == "items" ? array.items : keyword == "contains" ? array.contains : array.unevaluatedItems) = compile(v, node, step))) return false;
                if (keyword == "unevaluatedItems") array.evaluatesRest = true;
                /* for Ajv a contains that every item passes looks at none */
                else if (keyword == "items" || !array.contains->onlyType || array.contains->types) array.evaluatesAll = true;
            } else if (keyword == "prefixItems") {
                if (!schemaArray(v, node, step, keywords(node->array).prefixItems)) return false;
            } else if (keyword == "minProperties" || keyword == "maxProperties") {
                ObjectKeywords &object = keywords(node->object);
                if (!count(v, keyword == "minProperties" ? object.minProperties : object.maxProperties)) return false;
            } else if (keyword == "properties") {
                if (vc != '{') {
                    fail(v, "must be an object of schemas");
                    return false;
                }
                ObjectKeywords &object = keywords(node->object);
                for (uint32_t k = v + 1; t.at(k) != '}'; k = t.next(k + 2)) {
                    std::string name = key(k);
                    /* Ajv leaves it out of properties: its verdict and this one would differ */
                    if (name == "__proto__") {
                        fail(v, "names the property \"__proto__\", which is not supported");
                        return false;
                    }
                    Node *schema = compile(k + 2, node, step + "/" + fragmentToken(name));
                    if (!schema) return false;
                    object.add(std::move(name), schema);
                }
            } else if (keyword == "patternProperties") {
                if (vc != '{') {
                    fail(v, "must be an object of schemas");
                    return false;
                }
                ObjectKeywords &object = keywords(node->object);
                for (uint32_t k = v + 1; t.at(k) != '}'; k = t.next(k + 2)) {
                    const Pattern *p = pattern(k);
                    Node *schema = p ? compile(k + 2, node, step + "/" + fragmentToken(key(k))) : nullptr;
                    if (!schema) return false;
                    object.patternProperties.push_back({p, schema});
                }
            } else if (keyword == "required") {
                required = v;
                keywords(node->object);
            } else if (keyword == "dependentRequired" || keyword == "dependentSchemas") {
                if (vc != '{') {
                    fail(v, keyword == "dependentRequired" ? "must be an object of arrays of strings" : "must be an object of schemas");
                    return false;
                }
                (keyword == "dependentRequired" ? dependentRequired : dependentSchemas) = v;
                keywords(node->object);
            } else if (keyword == "additionalProperties" || keyword == "unevaluatedProperties") {
                ObjectKeywords &object = keywords(node->object);
                if (!((keyword == "additionalProperties" ? object.additionalProperties : object.unevaluatedProperties) = compile(v, node, step))) return false;
                (keyword == "unevaluatedProperties" ? object.evaluatesRest : object.evaluatesAll) = true;
            } else if (keyword == "propertyNames") {
                if (!(keywords(node->object).propertyNames = compile(v, node, step))) return false;
            } else if (keyword == "enum") {
                if (vc != '[' || t.at(v + 1) == ']') {
                    fail(v, "must be a non-empty array");
                    return false;
                }
                AnyKeywords &any = keywords(node->any);
                any.enumText = text(v);
                for (uint32_t k = v + 1; t.at(k) != ']'; k = t.next(k)) {
                    if (const std::string_view raw = t.at(k) == '"' ? t.raw(k) : "\\"; raw.find('\\') == raw.npos) {
                        any.enumStrings.emplace_back(any.enumText.data() + (t.idx[k] + 1 - t.idx[v]), raw.size());
                        continue;
                    }
                    any.enumValues.emplace_back();
                    if (!constant(k, any.enumValues.back())) {
                        fail(v, "is nested too deep");
                        return false;
                    }
                }
                std::sort(any.enumStrings.begin(), any.enumStrings.end(), isBefore);
                any.enumStrings.shrink_to_fit();
            } else if (keyword == "const") {
                AnyKeywords &any = keywords(node->any);
                any.constValue = std::make_unique<Constant>();
                if (!constant(v, *any.constValue)) {
                    fail(v, "is nested too deep");
                    return false;
                }
                any.constText = text(v);
            } else if (keyword == "allOf" || keyword == "anyOf" || keyword == "oneOf") {
                AnyKeywords &any = keywords(node->any);
                if (!schemaArray(v, node, step, keyword == "allOf" ? any.allOf : keyword == "anyOf" ? any.anyOf : any.oneOf)) return false;
            } else if (keyword == "not" || keyword == "if" || keyword == "then" || keyword == "else") {
                AnyKeywords &any = keywords(node->any);
                if (!((keyword == "not" ? any.notSchema : keyword == "if" ? any.ifSchema : keyword == "then" ? any.thenSchema : any.elseSchema) = compile(v, node, step))) return false;
            } else if (keyword == "$ref") {
                keywords(node->any);
                if (!refer(node, i, v)) return false;
            } else if (keyword == "$defs" || keyword == "definitions") {
                if (vc != '{') {
                    fail(v, "must be an object of schemas");
                    return false;
                }
                for (uint32_t k = v + 1; t.at(k) != '}'; k = t.next(k + 2)) definitions.push_back(k + 2);
                validates = false;
            } else if (keyword == "$schema") {
                if (i || vc != '"' || key(v) != "https://json-schema.org/draft/2020-12/schema") {
                    fail(v, "must be \"https://json-schema.org/draft/2020-12/schema\", at the root");
                    return false;
                }
                validates = false;
            } else if (keyword == "$id") {
                if (vc != '"' || key(v).find('#') < key(v).size() - 1) {
                    fail(v, "must be a string without #, but for one at the end");
                    return false;
                }
                validates = false;
            } else if (isAnnotation(keyword)) {
                validates = false;
            } else {
                fail(i, "has the keyword \"" + keyword + "\", which is not supported");
                return false;
            }
            validating += validates;
        }
        node->onlyType = !validating;
        node->onlyRef = validating == 1 && !node->types && node->any && node->any->ref;
        if (nullable != t.n) {
            if (!node->types) {
                fail(nullable, "needs a type beside it");
                return false;
            }
            if (t.at(nullable) == 'f' && (node->types & NULL_TYPE)) {
                fail(nullable, "contradicts the type null");
                return false;
            }
            if (t.at(nullable) == 't' && !(node->types & NULL_TYPE)) {
                node->types |= NULL_TYPE;
                onlyType = 0;
            }
        }
        if ((onlyType == NUMBER_TYPE && (node->number || hasFormat)) || (onlyType == STRING_TYPE && node->string) || (onlyType == ARRAY_TYPE && node->array) || (onlyType == OBJECT_TYPE && node->object)) {
            node->lateType = onlyType;
        }
        if (!node->object) return true;

        /* names that are looked for come after those of properties */
        ObjectKeywords &object = *node->object;
        if (required != t.n && !names(required, object, object.required)) return false;
        for (uint32_t k = dependentRequired + 1; dependentRequired != t.n && t.at(k) != '}'; k = t.next(k + 2)) {
            object.dependentRequired.push_back({slotOf(object, key(k)), {}, nullptr});
            if (!names(k + 2, object, object.dependentRequired.back().required)) return false;
        }
        for (uint32_t k = dependentSchemas + 1; dependentSchemas != t.n && t.at(k) != '}'; k = t.next(k + 2)) {
            Node *schema = compile(k + 2, node, "/dependentSchemas/" + fragmentToken(key(k)));
            if (!schema) return false;
            object.dependentSchemas.push_back({slotOf(object, key(k)), {}, schema});
        }
        return true;
    }
};

/* Where and why a validation failed */
struct Failure {
    /* the structural index of the value, a key standing for its object */
    uint32_t at = 0;
    /* the key that propertyNames looked at, else 0 */
    uint32_t key = 0;
    const Node *node = nullptr;
    const char *keyword = nullptr;
    /* a property name, or the comparison of a limit */
    std::string name;
    double limit = 0, limit2 = 0;
    const Dependent *dependent = nullptr;
};

/* Validates the structure of a JSON text by a compiled schema, in one walk that makes nothing, passing over in a step
 * what the schema does not look into. A failure is described only once it happens.
 *
 * The order is that of Ajv, so that the errors are: the keywords for any type first, then those for the type of the
 * value. It stops at the first failure, or with all goes on: then fail() returns true, and a value is valid if no
 * failure has been added */
class Validation {
    Isolate *isolate;
    const Text &t;
    Scratch &scratch;
    Engine &engine;
    std::string decoded, a, b;
    uint32_t depth = 0;
    /* a step is a value validated, a member or an item passed, or 64 looks */
    int64_t steps;
    size_t looks = 0;
    /* the number read last, see number() */
    uint32_t numberAt = UINT32_MAX;
    double numberValue = 0;
    /* the key that propertyNames looks at, else 0 */
    uint32_t key = 0;
    bool all;
    /* only the verdict is wanted, as of a schema in anyOf when one error is: that of the anyOf */
    bool quiet = false;
    /* whether the last failure was inside what Ajv makes a function of */
    bool inFunction = false;
    /* what a failure takes that is kept: a text has no more errors than bytes, and some thousands */
    static constexpr int64_t FAILURE_STEPS = 64;

public:
    /* Only for a root array of independent flat records. If construction stopped
     * on a bound, all earlier rows already passed this exact item schema. */
    uint32_t checkedRows = 0;
    /* with all, the failures kept before the rest is validated as without it: what a wrong body can make is bounded */
    uint32_t maxErrors = UINT32_MAX;
    /* past maxErrors, and whether a failure was written after that: the last of them, mostly that of the schema the
     * others are in, is the last error */
    bool capped = false, lastAfterCap = false;
    /* how many of the failures count: without all the first one is written over */
    size_t failed = 0;
    std::vector<Failure> failures;
    /* past the steps or the depth: the text fails, whatever passes after, with halt as the last failure */
    bool stopped = false;
    Failure halt;
    /* an exception is pending: the engine threw, or the thread is being stopped */
    bool threw = false;

    Validation(Isolate *isolate, const Text &t, State &state, bool all)
        : isolate(isolate), t(t), scratch(state.scratch), engine(state.engine), steps(MIN_STEPS + STEPS_PER_BYTE * (int64_t) t.len), all(all) {}

    bool value(uint32_t i, const Node *node) {
        if (stopped) return false;
        if (--steps <= 0) return stop(i, node, "maxSteps");
        if (!node->onlyType) return inside(i, node);
        return !node->types || (typeOf(i) & node->types) || (fail(i, node, "type"), false);
    }

private:
    /* Counts work that is too small for a step: a look is at a character, or a scalar. A name that is looked for, or an
     * item that is counted, takes 4, an array or object that is compared 16 */
    void look(size_t count) {
        looks += count;
        steps -= (int64_t) (looks >> 6);
        looks &= 63;
    }

    bool inside(uint32_t i, const Node *node) {
        if (depth >= MAX_DEPTH) return stop(i, node, "maxDepth");
        const size_t before = failed;
        depth++;
        bool ok = check(i, node);
        depth--;
        if (!ok && node->isFunction) inFunction = true;
        return steps > 0 ? ok && failed == before : stop(i, node, "maxSteps");
    }

    bool stop(uint32_t at, const Node *node, const char *keyword) {
        if (!stopped) {
            halt.at = at;
            halt.node = node;
            halt.keyword = keyword;
        }
        stopped = true;
        return false;
    }

    /* Whether to go on */
    bool fail(uint32_t at, const Node *node, const char *keyword, std::string_view name = {}, double limit = 0, double limit2 = 0, const Dependent *dependent = nullptr) {
        if (stopped || quiet) return false;
        inFunction = false;
        if (failures.size() == failed) failures.emplace_back();
        Failure &failure = failures[failed];
        failure.at = at;
        failure.key = key;
        failure.node = node;
        failure.keyword = keyword;
        failure.name = name;
        failure.limit = limit;
        failure.limit2 = limit2;
        failure.dependent = dependent;
        if (!all) {
            lastAfterCap = capped;
            return false;
        }
        steps -= FAILURE_STEPS;
        if (++failed >= maxErrors) all = false, capped = true;
        return true;
    }

    /* Leaves the first so many failures: the others were of schemas that need not hold */
    void forget(size_t count) {
        steps += (FAILURE_STEPS - 1) * (int64_t) (failed - count);
        if (count < failed) lastAfterCap = false;
        failed = count;
    }

    /* Whether the value passes, without keeping why it does not */
    bool passes(uint32_t i, const Node *node) {
        const bool all = this->all, quiet = this->quiet;
        this->all = false;
        this->quiet = true;
        bool ok = value(i, node);
        this->all = all;
        this->quiet = quiet;
        return ok;
    }

    /* The same for a schema whose errors Ajv gives before that of the keyword it is in: kept where all are wanted */
    bool branch(uint32_t i, const Node *node) {
        return all ? value(i, node) : passes(i, node);
    }

    /* The number at i. It is kept, as each value of an enum is compared with it */
    double number(uint32_t i) {
        if (numberAt != i) {
            numberAt = i;
            numberValue = t.number(i);
            look(t.idx[i + 1] - t.idx[i]);
        }
        return numberValue;
    }

    /* The JSON Schema type of the number at i as JSON.parse makes it: NUMBER_TYPE, with INTEGER_TYPE for a whole
     * number, 0 for Infinity. The grammar has left in close[i] the type its characters tell (numberGrammar), or
     * TYPE_BY_VALUE */
    uint8_t numberType(uint32_t i) {
        if (t.close[i] != TYPE_BY_VALUE) return (uint8_t) t.close[i];
        double d = number(i);
        return !std::isfinite(d) ? 0 : d == std::floor(d) ? NUMBER_TYPE | INTEGER_TYPE : NUMBER_TYPE;
    }

    uint8_t typeOf(uint32_t i) {
        switch (t.at(i)) {
        case '{': return OBJECT_TYPE;
        case '[': return ARRAY_TYPE;
        case '"': return STRING_TYPE;
        case 't': case 'f': return BOOLEAN_TYPE;
        case 'n': return NULL_TYPE;
        /* as JSON.parse makes it: 1e400 is Infinity, which is no number to Ajv */
        default: return numberType(i);
        }
    }

    bool check(uint32_t i, const Node *node) {
        if (node->never) return fail(i, node, "false schema");
        if (node->types && !(typeOf(i) & node->types)) return !quiet && wrongType(i, node);
        return (!node->any || ofAnyType(i, node)) && ofItsType(i, node);
    }

    /* Ajv checks the type first, but where a schema has one type and keywords for it: there it is checked with those
     * keywords, after the keywords for any type and for the types before it in the order number, string, array, object */
    bool wrongType(uint32_t i, const Node *node) {
        auto order = [](uint8_t type) { return type & NUMBER_TYPE ? 1 : type & STRING_TYPE ? 2 : type & ARRAY_TYPE ? 3 : type & OBJECT_TYPE ? 4 : 5; };
        if (!node->lateType && !fail(i, node, "type")) return false;
        if (node->any && !ofAnyType(i, node)) return false;
        const bool first = node->lateType && order(node->lateType) < order(typeOf(i));
        if (first && !fail(i, node, "type")) return false;
        return ofItsType(i, node) && (!node->lateType || first || fail(i, node, "type"));
    }

    bool ofItsType(uint32_t i, const Node *node) {
        switch (t.at(i)) {
        case '{': return !node->object || object(i, node);
        case '[': return !node->array || array(i, node);
        case '"': return !node->string || string(i, node);
        case 't': case 'f': case 'n': return true;
        default: return !node->number || numeric(i, node);
        }
    }

    bool ofAnyType(uint32_t i, const Node *node) {
        const AnyKeywords &any = *node->any;
        if (any.ref) {
            const uint32_t outer = key;
            /* a property name is not known in a function */
            if (any.ref->isFunction) key = 0;
            bool ok = value(i, any.ref);
            key = outer;
            if (!ok && !all) return false;
        }
        if (any.constValue && !equals(i, *any.constValue) && !fail(i, node, "const")) return false;
        look(any.enumStrings.size() + any.enumValues.size());
        if (any.enumText.size() && !isOneOf(i, any.enumStrings) &&
            std::none_of(any.enumValues.begin(), any.enumValues.end(), [&](const Constant &k) { return equals(i, k); }) && !fail(i, node, "enum")) return false;
        if (any.notSchema && passes(i, any.notSchema) && !fail(i, node, "not")) return false;
        if (any.anyOf.size()) {
            const size_t branches = failed;
            if (std::any_of(any.anyOf.begin(), any.anyOf.end(), [&](const Node *s) { return branch(i, s); })) forget(branches);
            else if (!fail(i, node, "anyOf")) return false;
        }
        if (any.oneOf.size()) {
            const size_t branches = failed;
            double passing[2] = {-1, -1};
            for (size_t k = 0; k < any.oneOf.size() && passing[1] < 0; k++) {
                if (branch(i, any.oneOf[k])) passing[passing[0] >= 0] = (double) k;
            }
            if (passing[0] >= 0 && passing[1] < 0) forget(branches);
            else if (!fail(i, node, "oneOf", {}, passing[0], passing[1])) return false;
        }
        for (const Node *s : any.allOf) {
            if (!value(i, s) && !all) return false;
        }
        if (any.ifSchema) {
            const bool holds = passes(i, any.ifSchema);
            const Node *s = holds ? any.thenSchema : any.elseSchema;
            /* of one error only, Ajv gives that of the branch, but where it was inside a function that of the if */
            if (s && !value(i, s) && ((!all && !inFunction) || !fail(i, node, "if", holds ? "then" : "else"))) return false;
        }
        return true;
    }

    bool numeric(uint32_t i, const Node *node) {
        const NumberKeywords &k = *node->number;
        double number = this->number(i);
        /* Ajv applies them to finite numbers only */
        if (!std::isfinite(number)) return true;
        if (number > k.maximum && !fail(i, node, "maximum", "<=", k.maximum)) return false;
        if (number < k.minimum && !fail(i, node, "minimum", ">=", k.minimum)) return false;
        if (number >= k.exclusiveMaximum && !fail(i, node, "exclusiveMaximum", "<", k.exclusiveMaximum)) return false;
        if (number <= k.exclusiveMinimum && !fail(i, node, "exclusiveMinimum", ">", k.exclusiveMinimum)) return false;
        if (k.multipleOf) {
            /* as Ajv: the quotient is an integer that JavaScript writes without an exponent */
            double q = number / k.multipleOf;
            if (!(std::isfinite(q) && q == std::trunc(q) && std::fabs(q) < 1e21) && !fail(i, node, "multipleOf", "", k.multipleOf)) return false;
        }
        return k.format == Format::NONE || (number == std::trunc(number) && (k.format == Format::WHOLE || (number >= INT32_MIN && number <= INT32_MAX))) || fail(i, node, "format");
    }

    bool string(uint32_t i, const Node *node) {
        const StringKeywords &k = *node->string;
        if (k.minLength || k.maxLength != UINT64_MAX) {
            uint64_t length = codePoints(t, i);
            look(length);
            if (length > k.maxLength && !fail(i, node, "maxLength", "", (double) k.maxLength)) return false;
            if (length < k.minLength && !fail(i, node, "minLength", "", (double) k.minLength)) return false;
        }
        return (!k.pattern && k.format == Format::NONE) || characters(i, node);
    }

    /* pattern and format */
    bool characters(uint32_t i, const Node *node) {
        const StringKeywords &k = *node->string;
        std::string_view s = decode(t, i, decoded);
        if (k.pattern && !matches(*k.pattern, s) && !fail(i, node, "pattern")) return false;
        bool ok = true;
        look(s.size());
        switch (k.format) {
        case Format::PATTERN: ok = matches(*k.formatPattern, s); break;
        case Format::DATE_TIME: ok = isDateTime(s); break;
        case Format::DATE: ok = isDate(s); break;
        case Format::TIME: ok = isTime(s); break;
        /* once more, as for a pattern */
        case Format::UUID: look(s.size() + 1); ok = isUuid(s); break;
        case Format::HOSTNAME: look(s.size() + 1); ok = isHostname(s); break;
        case Format::REGEX: ok = isRegex(s); break;
        default: break;
        }
        return ok || fail(i, node, "format");
    }

    bool matches(const Pattern &pattern, std::string_view s) {
        look(s.size() + 1);
        if (!pattern.regexp.IsEmpty()) {
            return inEngine(s, [&](Local<Context> context, Local<Value> string) {
                Local<Value> result;
                return engine.test.Get(isolate)->Call(context, pattern.regexp.Get(isolate), 1, &string).ToLocal(&result) ? (int) result->IsTrue() : -1;
            });
        }
        for (const PatternCompiler::Part &part : pattern.parts) {
            if (part.automaton.test(s) != part.matches) return false;
        }
        return true;
    }

    /* The format regex as ajv-formats has it: what new RegExp(string) takes, but for a \Z, which is of other languages */
    bool isRegex(std::string_view s) {
        for (size_t k = 1; (k = s.find("\\Z", k)) != std::string_view::npos; k++) {
            if (s[k - 1] != '\\') return false;
        }
        return inEngine(s, [&](Local<Context> context, Local<Value> string) {
            return (int) !RegExp::New(context, string.As<String>(), RegExp::kNone).IsEmpty();
        });
    }

    /* Asks the engine about a string, made for that. What it throws for want of memory or of stack, the validator throws */
    template <typename F>
    bool inEngine(std::string_view s, F ask) {
        if (stopped) return false;
        HandleScope scope(isolate);
        Local<String> message = String::NewFromUtf8Literal(isolate, "Invalid string length");
        bool terminated = false;
        if (s.size() <= (size_t) String::kMaxLength) {
            Local<String> string = v8String(isolate, s);
            TryCatch tryCatch(isolate);
            const int answer = ask(engine.context.Get(isolate), string);
            terminated = tryCatch.HasTerminated();
            if (answer >= 0 && !terminated) return answer;
            if (terminated) tryCatch.ReThrow();
            else message = tryCatch.Message()->Get();
        }
        /* an error of the application's own context, not of the engine's */
        if (!terminated) isolate->ThrowException(Exception::Error(message));
        threw = stopped = true;
        return false;
    }

    /* maxItems and minItems, which Ajv checks before the items */
    bool countItems(uint32_t i, const Node *node) {
        const ArrayKeywords &k = *node->array;
        if (!k.minItems && k.maxItems == UINT64_MAX) return true;
        uint64_t count = 0;
        for (uint32_t j = i + 1; t.at(j) != ']' && (count <= k.maxItems || count < k.minItems); j = t.next(j)) count++;
        look(4 * count);
        if (count > k.maxItems && !fail(i, node, "maxItems", "", (double) k.maxItems)) return false;
        return count >= k.minItems || fail(i, node, "minItems", "", (double) k.minItems);
    }

    bool array(uint32_t i, const Node *node) {
        const ArrayKeywords &k = *node->array;
        const size_t prefix = k.prefixItems.size();
        uint64_t count = 0;
        if (all && !countItems(i, node)) return false;
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
            if (++count > k.maxItems && !all) return fail(i, node, "maxItems", "", (double) k.maxItems);
            if (i == 0 && count <= checkedRows) continue;
            const Node *schema = count <= prefix ? k.prefixItems[count - 1] : k.items;
            if (!schema) {
                steps--;
            } else if (schema->never && prefix && count > prefix) {
                if (!fail(i, node, "items", "", (double) prefix)) {
                    countItems(i, node);
                    return false;
                }
                break;
            } else if (!value(j, schema) && !all) {
                /* the failure of the item stays unless there are too many or too few */
                countItems(i, node);
                return false;
            }
        }
        if (count < k.minItems && !all) return fail(i, node, "minItems", "", (double) k.minItems);
        if (k.contains && !contains(i, node)) return false;
        if (k.uniqueItems && !unique(i, node)) return false;
        return !k.unevaluatedItems || unevaluatedItems(i, node);
    }

    bool contains(uint32_t i, const Node *node) {
        const ArrayKeywords &k = *node->array;
        const size_t before = failed;
        uint64_t found = 0;
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
            found += branch(j, k.contains);
            if (found > k.maxContains || (found >= k.minContains && k.maxContains == UINT64_MAX)) break;
        }
        if (found < k.minContains || found > k.maxContains) return fail(i, node, "contains", "", (double) k.minContains, k.maxContains == UINT64_MAX ? -1 : (double) k.maxContains);
        forget(before);
        return true;
    }

    /* uniqueItems: each item is looked for among those before it by a hash. Of two that are equal Ajv names those it
     * finds first from the end: the last one and the nearest before it, or where the items have types, none of them
     * array or object, the last that has an equal one after it, and that one */
    bool unique(uint32_t i, const Node *node) {
        const uint8_t types = node->array->itemTypes;
        uint32_t count = 0;
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) count++;
        if (count < 2) return true;
        size_t mask = 4;
        while (mask < 2 * (size_t) count) mask <<= 1;
        std::vector<Scratch::Item> &table = scratch.items;
        table.assign(mask--, {});
        double lower = -1, upper = -1;
        uint32_t index = 0;
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j), index++) {
            if (types && !(typeOf(j) & types)) continue;
            const uint64_t hash = hashOf(j, node);
            for (size_t slot = hash & mask;; slot = (slot + 1) & mask) {
                if (--steps <= 0) return stop(i, node, "maxSteps");
                Scratch::Item &item = table[slot];
                const bool repeats = item.at && item.hash == hash && same(item.at, j);
                if (item.at && !repeats) continue;
                if (repeats && (!types || item.index > lower)) {
                    lower = item.index;
                    upper = index;
                }
                item = {hash, j, index};
                break;
            }
            if (stopped) return false;
        }
        return upper < 0 || fail(i, node, "uniqueItems", "", types ? lower : upper, types ? upper : lower);
    }

    /* turned first, as h and v are the same for an array in which an item comes twice */
    static uint64_t mix(uint64_t h, uint64_t v) {
        h = (std::rotl(h, 27) ^ v) * 0x9E3779B97F4A7C15ull;
        return h ^ (h >> 32);
    }

    /* The same for values that are equal. node is the schema, for the error of one that is too deep */
    uint64_t hashOf(uint32_t i, const Node *node) {
        steps--;
        switch (t.at(i)) {
        case 'n': case 't': case 'f': return mix(0, t.at(i));
        case '"': {
            std::string_view s = decode(t, i, a);
            look(s.size());
            return mix(1, std::hash<std::string_view>()(s));
        }
        case '[': case '{': break;
        default: return mix(2, std::hash<double>()(number(i)));
        }
        if (stopped || steps <= 0 || depth >= MAX_DEPTH) return stop(i, node, steps <= 0 ? "maxSteps" : "maxDepth");
        depth++;
        uint64_t hash = 3;
        if (t.at(i) == '[') {
            for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) hash = mix(hash, hashOf(j, node));
        } else {
            const size_t others = scratch.others.size(), count = membersOf(i);
            for (size_t k = others; k < others + count; k++) {
                uint32_t j = scratch.others[k];
                uint64_t name = std::hash<std::string_view>()(decode(t, j, a));
                hash += mix(mix(4, name), hashOf(j + 2, node));
            }
            scratch.others.resize(others);
        }
        depth--;
        return hash;
    }

    /* Whether the values at i and j are equal, as JSON.parse makes them */
    bool same(uint32_t i, uint32_t j) {
        const uint8_t type = t.at(i);
        steps--;
        switch (type) {
        case 'n': case 't': case 'f': return t.at(j) == type;
        case '"': return t.at(j) == '"' && decode(t, i, a) == decode(t, j, b);
        case '[':
            if (t.at(j) != '[' || depth >= MAX_DEPTH) return false;
            break;
        case '{':
            if (t.at(j) != '{' || depth >= MAX_DEPTH) return false;
            break;
        default: return (t.at(j) == '-' || isDigit(t.at(j))) && t.number(i) == t.number(j);
        }
        depth++;
        bool equal = true;
        if (type == '[') {
            i++;
            j++;
            for (; equal && t.at(i) != ']' && t.at(j) != ']'; i = t.next(i), j = t.next(j)) equal = same(i, j);
            equal = equal && t.at(i) == t.at(j);
        } else {
            const size_t first = scratch.others.size(), count = membersOf(i), second = scratch.others.size();
            equal = membersOf(j) == count;
            for (size_t from : {first, second}) {
                std::sort(scratch.others.begin() + from, scratch.others.begin() + from + (equal ? count : 0), [&](uint32_t x, uint32_t y) { return decode(t, x, a) < decode(t, y, b); });
            }
            for (size_t k = 0; equal && k < count; k++) {
                uint32_t x = scratch.others[first + k], y = scratch.others[second + k];
                equal = decode(t, x, a) == decode(t, y, b) && same(x + 2, y + 2);
            }
            scratch.others.resize(first);
        }
        depth--;
        return equal;
    }

    /* Adds the members of the object at i to the others, as JSON.parse keeps them, and returns how many */
    size_t membersOf(uint32_t i) {
        const size_t others = scratch.others.size();
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            steps--;
            scratch.others.push_back(j);
        }
        return dedupe(others);
    }

    /* JSON.parse keeps the last of the members with the same key, at the place of the first: so does this */
    bool object(uint32_t i, const Node *node) {
        if (const Plan *plan = planOf(i, node)) return planned(i, *plan);
        look(node->object->looks);
        const size_t slots = scratch.slots.size(), others = scratch.others.size();
        for (size_t k = node->object->properties.size(); k--;) scratch.slots.push_back(UINT32_MAX);
        bool ok = members(i, node, slots, others);
        scratch.slots.resize(slots);
        scratch.others.resize(others);
        return ok;
    }

    bool members(uint32_t i, const Node *node, size_t slots, size_t others) {
        const ObjectKeywords &o = *node->object;
        /* the first member of another name settles the verdict */
        const bool refusesOthers = quiet && o.additionalProperties && o.additionalProperties->never && o.patternProperties.empty();
        /* until the values are looked at: the objects among them add slots of their own */
        uint32_t *slot = scratch.slots.data() + slots;
        uint64_t count = 0;
        uint32_t next = 0;
        bool digits = false;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            std::string_view name = decode(t, j, decoded);
            steps -= 1 + (name.size() >> 6);
            int k = o.properties.empty() ? -1 : o.find(name, next);
            bool other = k < 0;
            if (k >= 0) {
                next = (uint32_t) k + 1;
                /* a name that is only looked for is not in properties: another member all the same */
                other = !o.properties[k].schema;
                count += slot[k] == UINT32_MAX && !other;
                slot[k] = j + 2;
            }
            if (other && refusesOthers) return false;
            if (o.needsAll || (other && o.needsOthers)) {
                digits |= isDigit((uint8_t) *name.data());
                scratch.others.push_back(j);
            }
        }
        const size_t kept = dedupe(others), end = others + kept;
        if (digits) sortIndices(others);
        count = o.needsAll ? kept : count + kept;

        if (count > o.maxProperties && !fail(i, node, "maxProperties", "", (double) o.maxProperties)) return false;
        if (count < o.minProperties && !fail(i, node, "minProperties", "", (double) o.minProperties)) return false;
        for (uint32_t k : o.required) {
            if (slot[k] == UINT32_MAX && !fail(i, node, "required", o.properties[k].name)) return false;
        }
        for (size_t k = others; o.propertyNames && k < end; k++) {
            const uint32_t j = scratch.others[k], outer = key;
            key = j;
            bool ok = branch(j, o.propertyNames);
            key = outer;
            if (!ok && !fail(j, node, "propertyNames", decode(t, j, decoded))) return false;
        }
        for (size_t k = others; o.additionalProperties && k < end; k++) {
            const uint32_t j = scratch.others[k];
            if (o.needsAll && !isAdditional(j, o)) continue;
            if (o.additionalProperties->never) {
                if (!fail(i, node, "additionalProperties", decode(t, j, decoded))) return false;
            } else if (!value(j + 2, o.additionalProperties) && !all) {
                return false;
            }
        }
        size_t k = slots;
        for (const Property &property : o.properties) {
            const uint32_t at = scratch.slots[k++];
            if (at != UINT32_MAX && property.schema && !value(at, property.schema) && !all) return false;
        }
        return !o.hasMore || moreOfMembers(i, node, slots, others, kept);
    }

    /* The keywords of objects that come last, and that few schemas have */
    bool moreOfMembers(uint32_t i, const Node *node, size_t slots, size_t others, size_t kept) {
        const ObjectKeywords &o = *node->object;
        auto has = [&](uint32_t k) { return scratch.slots[slots + k] != UINT32_MAX; };
        for (const PatternProperty &p : o.patternProperties) {
            for (size_t k = others; k < others + kept; k++) {
                const uint32_t j = scratch.others[k];
                if (matches(*p.pattern, decode(t, j, decoded)) && !value(j + 2, p.schema) && !all) return false;
            }
        }
        for (const Dependent &d : o.dependentRequired) {
            for (uint32_t k : d.required) {
                if (has(d.property) && !has(k) && !fail(i, node, "dependentRequired", o.properties[k].name, 0, 0, &d)) return false;
            }
        }
        for (const Dependent &d : o.dependentSchemas) {
            if (has(d.property) && !value(i, d.schema) && !all) return false;
        }
        return !o.unevaluatedProperties || unevaluatedProperties(i, node, others, kept);
    }

    /* Whether the member at j is in neither properties nor patternProperties */
    bool isAdditional(uint32_t j, const ObjectKeywords &o) {
        std::string_view name = decode(t, j, decoded);
        int k = o.find(name);
        return (k < 0 || !o.properties[k].schema) && std::none_of(o.patternProperties.begin(), o.patternProperties.end(), [&](const PatternProperty &p) { return matches(*p.pattern, name); });
    }

    /* The members from others on in the order of JavaScript: first the keys that are array indices, by number */
    void sortIndices(size_t others) {
        auto indexOf = [&](uint32_t j) {
            std::string_view name = decode(t, j, a);
            uint64_t index = 0;
            if (name.empty() || name.size() > 10 || (name[0] == '0' && name.size() > 1)) return (uint64_t) UINT32_MAX;
            for (char c : name) {
                if (!isDigit((uint8_t) c)) return (uint64_t) UINT32_MAX;
                index = index * 10 + (c - '0');
            }
            return std::min<uint64_t>(index, UINT32_MAX);
        };
        auto before = [&](uint32_t x, uint32_t y) { return indexOf(x) < indexOf(y); };
        if (!std::is_sorted(scratch.others.begin() + others, scratch.others.end(), before)) std::stable_sort(scratch.others.begin() + others, scratch.others.end(), before);
    }

    /* The members, or the items, that a schema and those it applies to the same value have looked at */
    struct Evaluated {
        /* the schema that asks: its own unevaluatedProperties or unevaluatedItems does not count */
        const Node *by;
        bool all = false;
        /* by place among the members */
        std::vector<bool> members = {};
        uint64_t items = 0;
    };

    /* Adds to evaluated what the keywords of node look at in the value at i, that passed them. others and count are its
     * members. As Ajv has it: the schema of an if counts even where it does not hold, and contains looks at all items */
    void evaluate(uint32_t i, const Node *node, Evaluated &evaluated, size_t others, size_t count) {
        if (evaluated.all || stopped || node->never) return;
        if (--steps <= 0) {
            stop(i, node, "maxSteps");
            return;
        }
        if (t.at(i) == '[' && node->array) {
            evaluated.all = node->array->evaluatesAll || (node->array->evaluatesRest && node != evaluated.by);
            evaluated.items = std::max<uint64_t>(evaluated.items, node->array->prefixItems.size());
        }
        if (t.at(i) == '{' && node->object) {
            const ObjectKeywords &o = *node->object;
            look(o.looks + 4 * count);
            evaluated.all = o.evaluatesAll || (o.evaluatesRest && node != evaluated.by);
            for (size_t k = 0; !evaluated.all && k < count; k++) {
                evaluated.members[k] = evaluated.members[k] || !isAdditional(scratch.others[others + k], o);
            }
            /* which of the names that are looked for are there */
            std::vector<bool> has(o.dependentSchemas.empty() ? 0 : o.properties.size());
            for (size_t k = 0; has.size() && k < count; k++) {
                const int found = o.find(decode(t, scratch.others[others + k], decoded));
                if (found >= 0) has[found] = true;
            }
            for (const Dependent &d : o.dependentSchemas) {
                if (has[d.property]) evaluate(i, d.schema, evaluated, others, count);
            }
        }
        if (!node->any) return;
        const AnyKeywords &any = *node->any;
        if (any.ref) evaluate(i, any.ref, evaluated, others, count);
        for (const Node *s : any.allOf) evaluate(i, s, evaluated, others, count);
        for (auto *list : {&any.anyOf, &any.oneOf}) {
            for (const Node *s : *list) {
                if (passes(i, s)) evaluate(i, s, evaluated, others, count);
            }
        }
        if (any.ifSchema) {
            evaluate(i, any.ifSchema, evaluated, others, count);
            const Node *s = passes(i, any.ifSchema) ? any.thenSchema : any.elseSchema;
            if (s) evaluate(i, s, evaluated, others, count);
        }
    }

    bool unevaluatedProperties(uint32_t i, const Node *node, size_t others, size_t count) {
        Evaluated evaluated = {node};
        evaluated.members.resize(count);
        const ObjectKeywords &o = *node->object;
        evaluate(i, node, evaluated, others, count);
        for (size_t k = 0; !evaluated.all && k < count; k++) {
            if (evaluated.members[k]) continue;
            const uint32_t j = scratch.others[others + k];
            if (o.unevaluatedProperties->never) {
                if (!fail(i, node, "unevaluatedProperties", decode(t, j, decoded))) return false;
            } else if (!value(j + 2, o.unevaluatedProperties) && !all) {
                return false;
            }
        }
        return true;
    }

    bool unevaluatedItems(uint32_t i, const Node *node) {
        Evaluated evaluated = {node};
        evaluate(i, node, evaluated, 0, 0);
        uint64_t count = 0;
        for (uint32_t j = i + 1; !evaluated.all && t.at(j) != ']'; j = t.next(j)) {
            if (++count <= evaluated.items) continue;
            if (node->array->unevaluatedItems->never) return fail(i, node, "unevaluatedItems", "", (double) evaluated.items);
            if (!value(j, node->array->unevaluatedItems) && !all) return false;
        }
        return true;
    }

    /* The plan of node for the object at i, whose shape the Builder has left in the structure when it made the value.
     * Null when members() has to look at the keys, as it does when they do not pass */
    const Plan *planOf(uint32_t i, const Node *node) {
        const uint32_t shape = t.at(i + 1) == '}' ? 0 : t.close[i + 2];
        if (!shape) return nullptr;
        Plan &plan = threadState->shapes.plans[shape - 1][node->id % 4];
        if (plan.node != node->id) {
            plan = {node->id};
            return nullptr;
        }
        if (!plan.made) {
            plan.made = true;
            plan.fits = makePlan(i, node, plan);
        }
        return plan.fits ? &plan : nullptr;
    }

    /* What members() does with the keys. A shape has no key twice, and none that is an array index. The keywords of
     * objects that few schemas have are left to members() */
    bool makePlan(uint32_t i, const Node *node, Plan &plan) {
        const ObjectKeywords &o = *node->object;
        if (o.propertyNames || o.hasMore) return false;
        std::vector<uint32_t> found(o.properties.size(), UINT32_MAX), rest;
        uint32_t count = 0;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2), count++) {
            const std::string_view name = decode(t, j, decoded);
            plan.steps += 1 + (name.size() >> 6);
            const int k = o.find(name);
            if (k >= 0) found[k] = count;
            if (k < 0 || !o.properties[k].schema) rest.push_back(count);
        }
        const Node *additional = o.additionalProperties;
        if (count > o.maxProperties || count < o.minProperties || (additional && additional->never && rest.size())) return false;
        for (uint32_t k : o.required) {
            if (found[k] == UINT32_MAX) return false;
        }
        plan.members.resize(count);
        for (uint32_t k : rest) {
            if (additional) plan.members[k] = {additional, plan.checks++};
        }
        for (size_t k = 0; k < found.size(); k++) {
            const Node *schema = o.properties[k].schema;
            if (schema && found[k] != UINT32_MAX) plan.members[found[k]] = {schema, plan.checks++};
        }
        return true;
    }

    /* The values are found first, then checked in the order of members(), so that the same one fails */
    bool planned(uint32_t i, const Plan &plan) {
        steps -= plan.steps;
        const size_t base = scratch.checks.size(), end = base + plan.checks;
        scratch.checks.resize(end);
        uint32_t j = i + 1;
        for (const Plan::Member &member : plan.members) {
            if (member.schema) scratch.checks[base + member.rank] = {j + 2, member.schema};
            j = t.next(j + 2);
        }
        bool ok = true;
        for (size_t k = base; ok && k < end; k++) ok = value(scratch.checks[k].first, scratch.checks[k].second) || all;
        scratch.checks.resize(base);
        return ok;
    }

    /* The members from others on, made what JSON.parse keeps: one member per key, at the place of the first, holding
     * the value of the last. Returns how many are left. The keys are hashed to find whether one repeats; only then
     * are they sorted, or when they take too many probes: whoever sends them can choose them to have the same hash */
    size_t dedupe(size_t others) {
        size_t count = scratch.others.size() - others;
        if (count < 2) return count;
        auto keyOf = [&](size_t k, std::string &out) { return decode(t, scratch.others[others + k], out); };
        std::vector<uint32_t> &table = scratch.table;
        size_t mask = 4;
        while (mask < 2 * count) mask <<= 1;
        table.assign(mask--, UINT32_MAX);
        size_t probes = 8 * count;
        bool sorted = false;
        for (uint32_t k = 0; k < count && !sorted; k++) {
            std::string_view name = keyOf(k, a);
            for (size_t h = std::hash<std::string_view>()(name) & mask;; h = (h + 1) & mask) {
                if (table[h] == UINT32_MAX) {
                    table[h] = k;
                    break;
                }
                if (!--probes || keyOf(table[h], b) == name) {
                    sorted = true;
                    break;
                }
            }
        }
        if (!sorted) return count;
        std::vector<uint32_t> byKey(count);
        for (uint32_t k = 0; k < count; k++) byKey[k] = k;
        std::stable_sort(byKey.begin(), byKey.end(), [&](uint32_t x, uint32_t y) { return keyOf(x, a) < keyOf(y, b); });
        for (size_t g = 0, h; g < count; g = h) {
            for (h = g + 1; h < count && keyOf(byKey[g], a) == keyOf(byKey[h], b); h++) {}
            if (h - g > 1) {
                scratch.others[others + byKey[g]] = scratch.others[others + byKey[h - 1]];
                for (size_t r = g + 1; r < h; r++) scratch.others[others + byKey[r]] = UINT32_MAX;
            }
        }
        scratch.others.erase(std::remove(scratch.others.begin() + others, scratch.others.end(), UINT32_MAX), scratch.others.end());
        return scratch.others.size() - others;
    }

    /* Whether the value at i is one of the strings, which are in order */
    bool isOneOf(uint32_t i, const std::vector<std::string_view> &strings) {
        /* an escape takes up to six times what it stands for: a string that is too long is not decoded */
        if (t.at(i) != '"' || strings.empty() || t.raw(i).size() / 6 > strings.back().size()) return false;
        return std::binary_search(strings.begin(), strings.end(), decode(t, i, decoded), isBefore);
    }

    /* Equality of JSON.parse values, as Ajv's: numbers by value, objects whatever the order of their keys */
    bool equals(uint32_t i, const Constant &k) {
        switch (t.at(i)) {
        case 'n': return k.type == NULL_TYPE;
        case 't': return k.type == BOOLEAN_TYPE && k.boolean;
        case 'f': return k.type == BOOLEAN_TYPE && !k.boolean;
        case '"': {
            /* an escape takes up to six times what it stands for: a string of another length is not decoded */
            size_t size = t.raw(i).size();
            return k.type == STRING_TYPE && size >= k.string.size() && size / 6 <= k.string.size() && decode(t, i, decoded) == k.string;
        }
        case '[': {
            if (k.type != ARRAY_TYPE) return false;
            look(16);
            size_t count = 0;
            for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
                look(1);
                if (count >= k.items.size() || !equals(j, k.items[count++])) return false;
            }
            return count == k.items.size();
        }
        case '{': {
            if (k.type != OBJECT_TYPE) return false;
            /* every key of the value is a key of the constant, and the last member of each key of the constant equals
             * its value: then the keys are the same */
            std::vector<uint32_t> last(k.items.size(), UINT32_MAX);
            look(16 + k.items.size());
            size_t count = 0;
            for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
                /* past the members of the constant a key repeats, which it can do any number of times */
                if (++count > k.items.size() && --steps <= 0) return false;
                std::string_view name = decode(t, j, decoded);
                auto it = std::lower_bound(k.items.begin(), k.items.end(), name, [](const Constant &m, std::string_view n) { return m.name < n; });
                if (it == k.items.end() || it->name != name) return false;
                last[it - k.items.begin()] = j + 2;
            }
            for (size_t m = 0; m < k.items.size(); m++) {
                if (last[m] == UINT32_MAX || !equals(last[m], k.items[m])) return false;
            }
            return true;
        }
        default: return k.type == NUMBER_TYPE && number(i) == k.number;
        }
    }
};

/* Sets a property without calling a setter */
static void setData(Isolate *isolate, Local<Object> object, const char *name, Local<Value> value) {
    (void) object->CreateDataProperty(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, name, NewStringType::kInternalized).ToLocalChecked(), value).IsJust();
}

/* As JavaScript writes the number */
static std::string jsNumber(Isolate *isolate, double d) {
    String::Utf8Value s(isolate, Number::New(isolate, d));
    return std::string(*s, s.length());
}

/* The keywords that say how many of something there may be */
static bool hasLimit(std::string_view keyword) {
    return keyword == "maxLength" || keyword == "minLength" || keyword == "maxItems" || keyword == "minItems" || keyword == "maxProperties" || keyword == "minProperties" || keyword == "items" || keyword == "unevaluatedItems";
}

/* The names that are required, as Ajv writes them in one string */
static std::string namesOf(const Failure &f) {
    std::string names;
    for (uint32_t k : f.dependent->required) names += (k == f.dependent->required[0] ? "" : ", ") + f.node->object->properties[k].name;
    return names;
}

/* The message of Ajv for a failure */
static std::string messageOf(Isolate *isolate, const Failure &f) {
    const std::string_view keyword = f.keyword;
    if (keyword == "type") {
        std::string message = "must be ";
        for (char c : f.node->typeText) {
            if (!strchr("[\"]", c)) message += c;
        }
        return message;
    }
    if (keyword == "required") return "must have required property '" + f.name + "'";
    if (keyword == "dependentRequired") {
        return (f.dependent->required.size() == 1 ? "must have property " : "must have properties ") + namesOf(f) + " when property " + f.node->object->properties[f.dependent->property].name + " is present";
    }
    if (keyword == "additionalProperties") return "must NOT have additional properties";
    if (keyword == "unevaluatedProperties") return "must NOT have unevaluated properties";
    if (keyword == "propertyNames") return "property name must be valid";
    if (keyword == "maximum" || keyword == "minimum" || keyword == "exclusiveMaximum" || keyword == "exclusiveMinimum") return "must be " + f.name + " " + jsNumber(isolate, f.limit);
    if (keyword == "multipleOf") return "must be multiple of " + jsNumber(isolate, f.limit);
    if (hasLimit(keyword)) {
        const char *what = keyword.ends_with("Length") ? " characters" : keyword.ends_with("Properties") ? " properties" : " items";
        return (keyword.starts_with("min") ? "must NOT have fewer than " : "must NOT have more than ") + jsNumber(isolate, f.limit) + what;
    }
    if (keyword == "contains") return "must contain at least " + jsNumber(isolate, f.limit) + (f.limit2 < 0 ? "" : " and no more than " + jsNumber(isolate, f.limit2)) + " valid item(s)";
    if (keyword == "uniqueItems") return "must NOT have duplicate items (items ## " + jsNumber(isolate, f.limit2) + " and " + jsNumber(isolate, f.limit) + " are identical)";
    if (keyword == "pattern") return "must match pattern \"" + std::string(f.node->string->pattern->source) + "\"";
    if (keyword == "format") return "must match format \"" + f.node->string->formatName + "\"";
    if (keyword == "enum") return "must be equal to one of the allowed values";
    if (keyword == "const") return "must be equal to constant";
    if (keyword == "anyOf") return "must match a schema in anyOf";
    if (keyword == "oneOf") return "must match exactly one schema in oneOf";
    if (keyword == "not") return "must NOT be valid";
    if (keyword == "if") return "must match \"" + f.name + "\" schema";
    if (keyword == "false schema") return "boolean schema is false";
    if (keyword == "maxDepth") return "must NOT be nested deeper than " + std::to_string(MAX_DEPTH) + " validated values";
    return "must NOT take more steps to validate than its length allows";
}

/* What the errors of one keyword of a schema have in common. There may be as many errors as bytes in a text: as Ajv has
 * it, each has these and not a copy */
struct Common {
    Local<String> schemaPath, keyword;
    /* empty where each failure has its own */
    Local<String> message;
    /* type, allowedValues or allowedValue, pattern, format, or deps */
    Local<Value> value;

    Common(Isolate *isolate, const Failure &f) {
        const std::string_view name = f.keyword;
        auto parsed = [&](const std::string &text) { return JSON::Parse(isolate->GetCurrentContext(), v8String(isolate, text)).ToLocalChecked(); };
        std::string text;
        f.node->addPath(text);
        schemaPath = v8String(isolate, text + "/" + f.keyword);
        keyword = v8String(isolate, name);
        if (name != "required" && name != "uniqueItems" && name != "if") message = v8String(isolate, messageOf(isolate, f));
        if (name == "type") {
            const std::string_view type = f.node->typeText;
            value = type[0] == '"' ? v8String(isolate, type.substr(1, type.size() - 2)).As<Value>() : parsed(f.node->typeText);
        } else if (name == "enum") {
            value = parsed(f.node->any->enumText);
        } else if (name == "const") {
            value = parsed(f.node->any->constText);
        } else if (name == "pattern") {
            value = v8String(isolate, f.node->string->pattern->source);
        } else if (name == "format") {
            value = v8String(isolate, f.node->string->formatName);
        } else if (name == "dependentRequired") {
            value = v8String(isolate, namesOf(f));
        }
    }
};

/* A failure as Ajv reports one: { instancePath, schemaPath, keyword, params, message } */
static Local<Object> errorObject(Isolate *isolate, const Text &t, const Failure &f, Local<String> instancePath, const Common &common) {
    Local<Object> params = Object::New(isolate);
    const std::string_view keyword = f.keyword;
    auto add = [&](const char *name, std::string_view value) { setData(isolate, params, name, v8String(isolate, value)); };
    auto addNumber = [&](const char *name, double value) { setData(isolate, params, name, Number::New(isolate, value)); };
    if (keyword == "type") {
        setData(isolate, params, "type", common.value);
    } else if (keyword == "required") {
        add("missingProperty", f.name);
    } else if (keyword == "dependentRequired") {
        add("property", f.node->object->properties[f.dependent->property].name);
        add("missingProperty", f.name);
        addNumber("depsCount", (double) f.dependent->required.size());
        setData(isolate, params, "deps", common.value);
    } else if (keyword == "additionalProperties") {
        add("additionalProperty", f.name);
    } else if (keyword == "unevaluatedProperties") {
        add("unevaluatedProperty", f.name);
    } else if (keyword == "propertyNames") {
        add("propertyName", f.name);
    } else if (keyword == "maximum" || keyword == "minimum" || keyword == "exclusiveMaximum" || keyword == "exclusiveMinimum") {
        add("comparison", f.name);
        addNumber("limit", f.limit);
    } else if (keyword == "multipleOf") {
        addNumber("multipleOf", f.limit);
    } else if (hasLimit(keyword)) {
        addNumber("limit", f.limit);
    } else if (keyword == "contains") {
        addNumber("minContains", f.limit);
        if (f.limit2 >= 0) addNumber("maxContains", f.limit2);
    } else if (keyword == "uniqueItems") {
        addNumber("i", f.limit);
        addNumber("j", f.limit2);
    } else if (keyword == "pattern") {
        setData(isolate, params, "pattern", common.value);
    } else if (keyword == "format") {
        setData(isolate, params, "format", common.value);
    } else if (keyword == "enum") {
        setData(isolate, params, "allowedValues", common.value);
    } else if (keyword == "const") {
        setData(isolate, params, "allowedValue", common.value);
    } else if (keyword == "oneOf") {
        Local<Value> passing[] = {Number::New(isolate, f.limit), Number::New(isolate, f.limit2)};
        setData(isolate, params, "passingSchemas", f.limit < 0 ? Null(isolate).As<Value>() : Array::New(isolate, passing, 2).As<Value>());
    } else if (keyword == "if") {
        add("failingKeyword", f.name);
    }
    Global<DictionaryTemplate> &shape = threadState->error;
    if (shape.IsEmpty()) {
        const std::string_view names[] = {"instancePath", "schemaPath", "keyword", "params", "message"};
        shape.Reset(isolate, DictionaryTemplate::New(isolate, MemorySpan<const std::string_view>(names, 5)));
    }
    MaybeLocal<Value> members[] = {instancePath, common.schemaPath, common.keyword, params, common.message.IsEmpty() ? v8String(isolate, messageOf(isolate, f)) : common.message};
    Local<Object> error = shape.Get(isolate)->NewInstance(isolate->GetCurrentContext(), MemorySpan<MaybeLocal<Value>>(members, 5));
    std::string decoded;
    if (f.key) setData(isolate, error, "propertyName", v8String(isolate, decode(t, f.key, decoded)));
    return error;
}

/* Finds the JSON Pointers of values: those from first to last in targets, a list in order of structural indices, which
 * are in the value at i, whose own pointer is path. A key stands for its object */
static void locate(Isolate *isolate, const Text &t, uint32_t i, Local<String> path, const std::vector<std::pair<uint32_t, size_t>> &targets, size_t first, size_t last,
                   std::vector<Local<String>> &paths) {
    const uint8_t c = t.at(i);
    std::string decoded;
    uint32_t place = 0;
    while (first < last && targets[first].first == i) paths[targets[first++].second] = path;
    for (uint32_t j = i + 1; first < last; j = t.next(c == '{' ? j + 2 : j), place++) {
        const uint32_t inner = c == '{' ? j + 2 : j, after = t.after(inner);
        while (first < last && targets[first].first < inner) paths[targets[first++].second] = path;
        size_t end = first;
        while (end < last && targets[end].first < after) end++;
        if (end == first) continue;
        const std::string token = "/" + (c == '{' ? pointerToken(decode(t, j, decoded)) : std::to_string(place));
        locate(isolate, t, inner, String::Concat(isolate, path, v8String(isolate, token)), targets, first, end, paths);
        first = end;
    }
}

/* The errors of a validation that has failed */
static Local<Array> errorsOf(Isolate *isolate, const Text &t, Validation &validation, bool all) {
    std::vector<Failure> &failures = validation.failures;
    failures.resize(all ? validation.failed + validation.lastAfterCap : !validation.stopped);
    if (validation.stopped) failures.push_back(validation.halt);
    if (failures.size() == 1) {
        Local<Value> error = errorObject(isolate, t, failures[0], v8String(isolate, instancePath(t, failures[0].at)), Common(isolate, failures[0]));
        return Array::New(isolate, &error, 1);
    }
    std::vector<std::pair<uint32_t, size_t>> targets;
    for (size_t k = 0; k < failures.size(); k++) targets.push_back({failures[k].at, k});
    std::sort(targets.begin(), targets.end());
    std::vector<Local<String>> paths(failures.size());
    locate(isolate, t, 0, String::Empty(isolate), targets, 0, targets.size(), paths);
    Local<Array> errors = Array::New(isolate, (int) failures.size());
    std::map<std::pair<const Node *, const void *>, Common> commons;
    for (size_t k = 0; k < failures.size(); k++) {
        const Failure &f = failures[k];
        const void *what = f.dependent ? (const void *) f.dependent : f.keyword;
        auto it = commons.find({f.node, what});
        if (it == commons.end()) it = commons.emplace(std::pair(f.node, what), Common(isolate, f)).first;
        HandleScope scope(isolate);
        (void) errors->CreateDataProperty(isolate->GetCurrentContext(), (uint32_t) k, errorObject(isolate, t, f, paths[k], it->second)).IsJust();
    }
    return errors;
}

/* A text that is not JSON */
static Local<Object> syntaxErrorObject(Isolate *isolate) {
    Local<Object> error = Object::New(isolate);
    setData(isolate, error, "instancePath", String::Empty(isolate));
    setData(isolate, error, "schemaPath", String::Empty(isolate));
    setData(isolate, error, "keyword", String::NewFromUtf8Literal(isolate, "json"));
    setData(isolate, error, "params", Object::New(isolate));
    setData(isolate, error, "message", String::NewFromUtf8Literal(isolate, "must be JSON"));
    return error;
}

template <typename T>
static inline T load(const void *p) {
    T word;
    memcpy(&word, p, sizeof(word));
    return word;
}

/* memcmp() of keys, which are short, without a call */
static inline bool equalBytes(const char *a, const char *b, size_t size) {
    if (size < 4) return !memcmp(a, b, size);
    if (size < 8) return load<uint32_t>(a) == load<uint32_t>(b) && load<uint32_t>(a + size - 4) == load<uint32_t>(b + size - 4);
    for (size_t k = 0; k + 8 < size; k += 8) {
        if (load<uint64_t>(a + k) != load<uint64_t>(b + k)) return false;
    }
    return load<uint64_t>(a + size - 8) == load<uint64_t>(b + size - 8);
}

/* What JSON.parse makes of a part of a text */
static MaybeLocal<Value> parsePart(Isolate *isolate, const Text &t, size_t start, size_t end) {
    Local<String> text;
    if (end - start > (size_t) String::kMaxLength || !String::NewFromUtf8(isolate, (const char *) t.buf + start, NewStringType::kNormal, (int) (end - start)).ToLocal(&text)) {
        isolate->ThrowException(Exception::RangeError(String::NewFromUtf8Literal(isolate, "Invalid string length")));
        return {};
    }
    return JSON::Parse(isolate->GetCurrentContext(), text);
}

/* Makes the value of a text as JSON.parse does, in one pass over its tokens. The pass checks the grammar and keeps what
 * it finds of the structure in close, as Scratch::grammar() does. The handles are empty once the text is not JSON, or
 * is one that is left to JSON.parse: nested deeper than DEPTH, or with a string too long for V8 */
class Builder {
    static constexpr int DEPTH = 100;
    /* objects of that many members are dictionaries in V8, whoever makes them */
    static constexpr uint32_t DICTIONARY = 128;

    const FunctionCallbackInfo<Value> &args;
    Isolate *isolate;
    Local<Context> context;
    Text &t;
    Scratch &scratch;
    Shapes &shapes;
    Word *words;
    std::vector<MaybeLocal<Value>> &values;
    /* the first byte from the last string on that is a backslash or not ASCII */
    size_t special = 0;
    /* the index after the value made last */
    uint32_t next = 0;

public:
    /* whether the text is better left to JSON.parse */
    bool left = false;

    Builder(const FunctionCallbackInfo<Value> &args, Text &t, State &state)
        : args(args), isolate(args.GetIsolate()), context(isolate->GetCurrentContext()), t(t), scratch(state.scratch), shapes(state.shapes),
          words(state.words), values(state.scratch.values) {
        uint8_t any = 0;
        for (size_t k = 0; k < t.len; k++) any |= t.buf[k];
        t.plain = any < 0x80 && !t.escapes;
        special = t.plain ? t.len : 0;
        values.clear();
    }

    /* Not a string of two-byte characters: it may have lone surrogates, which are lost in UTF-8 */
    static bool takes(Local<Value> input) {
        return !input->IsString() || input.As<String>()->IsOneByte();
    }

    /* Stage 1 has checked UTF-8, escapes and token offsets are handled by the
     * generic builder unless all strings are plain ASCII. Check each scalar as
     * it is made. On a violated bound stop allocating objects and let grammar
     * and Validation report the original syntax/schema errors in their usual order. */
    Local<Value> records(const Schema &schema, uint32_t &failedRow) {
        const auto &a = *schema.root->array;
        const auto &fields = a.items->object->properties;
        const size_t width = 4 * fields.size() + 2;
        if (special != t.len || t.len > (size_t) String::kMaxLength || t.n < width + 1 || (t.n - 1) % width || t.at(0) != '[') return {};
        const size_t count = (t.n - 1) / width;
        if (count < a.minItems || count > a.maxItems) return {};
        const auto factory = schema.records.Get(isolate);
        uint32_t k = 1;
        for (size_t r = 0; r < count; r++) {
            EscapableHandleScope scope(isolate);
            if (t.at(k++) != '{') return {};
            MaybeLocal<Value> members[Schema::MAX_FIELDS];
            for (size_t j = 0; j < fields.size(); j++) {
                const auto &key = schema.keys[j];
                if (t.idx[k + 1] - t.idx[k] + 1 != key.size() ||
                    !equalBytes(key.data(), (const char *) t.buf + t.idx[k], key.size())) return {};
                k += 2;
                const Node &v = *fields[j].schema;
                bool invalid = false;
                if (v.types == STRING_TYPE) {
                    if (t.at(k) != '"') return {};
                    Local<Value> member = string(k);
                    if (member.IsEmpty()) return {};
                    const size_t length = t.close[k] - t.idx[k] - 2;
                    invalid = v.string && (length < v.string->minLength || length > v.string->maxLength);
                    members[j] = member;
                } else if (v.types == BOOLEAN_TYPE) {
                    if (is(k, "true")) members[j] = True(isolate);
                    else if (is(k, "false")) members[j] = False(isolate);
                    else return {};
                } else {
                    double d;
                    if (!isNumber(k) || !number(k, d)) return {};
                    const auto &b = v.number;
                    invalid = !std::isfinite(d) || (v.types == INTEGER_TYPE && d != std::floor(d)) ||
                        (b && (d < b->minimum || d > b->maximum || d <= b->exclusiveMinimum || d >= b->exclusiveMaximum));
                    members[j] = Number::New(isolate, d);
                }
                if (invalid) {
                    failedRow = (uint32_t) r;
                    return {};
                }
                k++;
                if (t.at(k++) != (j + 1 == fields.size() ? '}' : ',')) return {};
            }
            if (t.at(k++) != (r + 1 == count ? ']' : ',')) return {};
            Local<Object> row = factory->NewInstance(context, MemorySpan<MaybeLocal<Value>>(members, fields.size()));
            values.push_back(scope.Escape(row));
        }
        return Array::New(isolate, (Local<Value> *) values.data(), values.size());
    }

    Local<Value> text() {
        /* the text may be no string: JSON.parse(buf.toString()) has an error for that */
        if (t.len > (size_t) String::kMaxLength) return {};
        Local<Value> made = value(0, shapes.text, 0);
        return next == t.n ? made : Local<Value>();
    }

private:
    Local<Value> value(uint32_t i, Place &place, int depth) {
        next = i + 1;
        switch (t.at(i)) {
        case '"': return string(i);
        case '{': case '[': {
            if (depth == DEPTH) return {};
            if (t.n < 4096) return container(i, place, depth + 1);
            /* what is in a container needs no handle once it is made: a large text has millions of them */
            EscapableHandleScope scope(isolate);
            return scope.EscapeMaybe(MaybeLocal<Value>(container(i, place, depth + 1))).FromMaybe(Local<Value>());
        }
        case 't': if (is(i, "true")) return True(isolate); return {};
        case 'f': if (is(i, "false")) return False(isolate); return {};
        case 'n': if (is(i, "null")) return Null(isolate); return {};
        default: {
            double read;
            return number(i, read) ? Local<Value>(Number::New(isolate, read)) : Local<Value>();
        }
        }
    }

    template <size_t SIZE>
    bool is(uint32_t i, const char (&literal)[SIZE]) const {
        const size_t start = t.idx[i], end = start + SIZE - 1;
        return (t.idx[i + 1] == end || t.tokenEnd(i) == end) && !memcmp(t.buf + start, literal, SIZE - 1);
    }

    Local<Value> container(uint32_t i, Place &place, int depth) {
        const size_t base = values.size();
        Local<Value> made = t.at(i) == '{' ? object(i, place, depth) : array(i, place, depth);
        values.resize(base);
        return made;
    }

    /* The string at i, a value */
    Local<String> string(uint32_t i) {
        size_t start = t.idx[i] + 1, end = t.idx[i + 1];
        if (t.buf[end - 1] != '"') end = t.tokenEnd(i);
        if (end-- <= start || t.buf[end] != '"' || end - start > (size_t) String::kMaxLength) return {};
        t.close[i] = (uint32_t) end + 1;
        if (special < start) special = nextSpecial(start, t.len);
        if (special < end) return decoded(start, end, NewStringType::kNormal);
        NewStringType type = NewStringType::kNormal;
        Word *word = nullptr;
        if (end - start - 1 < 8 && start + 8 <= t.len) {
            const uint64_t bytes = load<uint64_t>(t.buf + start) & ~0ull >> 8 * (8 - (end - start));
            word = &words[bytes * 0x9E3779B97F4A7C15ull >> 56];
            if (word->bytes != bytes) {
                word->bytes = bytes;
                word->string.Reset();
                word = nullptr;
            } else if (!word->string.IsEmpty()) {
                return word->string.Get(isolate);
            } else {
                type = NewStringType::kInternalized;
            }
        }
        Local<String> made = String::NewFromOneByte(isolate, t.buf + start, type, (int) (end - start)).FromMaybe(Local<String>());
        if (word) word->string.Reset(isolate, made);
        return made;
    }

    /* The string at i, a key that isString() has seen. The keys of an object are made after its values: they are looked
     * at one by one, as special is past them */
    Local<String> key(uint32_t i) {
        const size_t start = t.idx[i] + 1, end = t.close[i] - 1;
        if (end - start > (size_t) String::kMaxLength) return {};
        if (nextSpecial(start, end) < end) return decoded(start, end, NewStringType::kInternalized);
        return String::NewFromOneByte(isolate, t.buf + start, NewStringType::kInternalized, (int) (end - start)).FromMaybe(Local<String>());
    }

    /* The bytes of word that are backslashes or not ASCII, by their highest bits: right for the first of them */
    static uint64_t specials(uint64_t word) {
        constexpr uint64_t ONES = 0x0101010101010101ull, HIGHS = 0x8080808080808080ull;
        const uint64_t x = word ^ ONES * '\\';
        return (((x - ONES) & ~x) | word) & HIGHS;
    }

    /* The first byte from k on that is a backslash or not ASCII, or end */
    size_t nextSpecial(size_t k, size_t end) const {
        while (k + 8 <= end && !specials(load<uint64_t>(t.buf + k))) k += 8;
        while (k < end && t.buf[k] < 0x80 && t.buf[k] != '\\') k++;
        return k;
    }

    /* A string of UTF-8 and escapes, empty when one is not an escape: a lone surrogate stays one. V8 keeps a string of
     * Latin-1 in bytes */
    Local<String> decoded(size_t from, size_t to, NewStringType type) {
        const uint8_t *p = t.buf + from, *end = t.buf + to;
        std::vector<uint16_t> &units = scratch.units;
        if (units.size() < to - from) units.resize(to - from);
        uint8_t *bytes = (uint8_t *) units.data();
        const size_t length = write(p, end, bytes) - bytes;
        if (p == end) return String::NewFromOneByte(isolate, bytes, type, (int) length).FromMaybe(Local<String>());
        for (size_t k = length; k--;) units[k] = bytes[k];
        uint16_t *last = write(p, end, units.data() + length);
        if (p != end) return {};
        return String::NewFromTwoByte(isolate, units.data(), type, (int) (last - units.data())).FromMaybe(Local<String>());
    }

    /* Writes out what is between p and end, decoded. Stops, and leaves p there, at what is no escape, and in bytes at
     * what they cannot hold */
    template <typename Unit>
    static Unit *write(const uint8_t *&from, const uint8_t *end, Unit *out) {
        const uint8_t *p = from;
        while (p < end) {
            if (end - p >= 8) {
                uint8_t eight[8];
                memcpy(eight, p, 8);
                const uint64_t found = specials(load<uint64_t>(eight));
                for (int k = 0; k < 8; k++) out[k] = eight[k];
                const int plain = found ? std::countr_zero(found) >> 3 : 8;
                p += plain;
                out += plain;
                if (!found) continue;
            }
            do {
                from = p;
                uint32_t c = *p++;
                if (c == '\\') {
                    if (p == end) return out;
                    c = *p++;
                    switch (c) {
                    case '"': case '\\': case '/': break;
                    case 'b': c = '\b'; break;
                    case 'f': c = '\f'; break;
                    case 'n': c = '\n'; break;
                    case 'r': c = '\r'; break;
                    case 't': c = '\t'; break;
                    case 'u':
                        if (end - p < 4 || hex4(p) < 0) return out;
                        c = (uint32_t) hex4(p);
                        p += 4;
                        break;
                    default: return out;
                    }
                } else if (c >= 0xF0) {
                    c = (c & 0x07) << 18 | (p[0] & 0x3F) << 12 | (p[1] & 0x3F) << 6 | (p[2] & 0x3F);
                    p += 3;
                } else if (c >= 0xE0) {
                    c = (c & 0x0F) << 12 | (p[0] & 0x3F) << 6 | (p[1] & 0x3F);
                    p += 2;
                } else if (c >= 0x80) {
                    c = (c & 0x1F) << 6 | (p[0] & 0x3F);
                    p += 1;
                }
                if (sizeof(Unit) == 1 && c > 0xFF) return out;
                if (c > 0xFFFF) {
                    *out++ = (Unit) (0xD7C0 + (c >> 10));
                    c = 0xDC00 + (c & 0x3FF);
                }
                *out++ = (Unit) c;
            } while (p < end && *p >= 0x80);
        }
        from = end;
        return out;
    }

    Local<Value> array(uint32_t i, Place &place, int depth) {
        const size_t base = values.size();
        if (i + 1 >= t.n) return {};
        if (t.at(i + 1) == ']') {
            t.close[i] = i + 1;
            next = i + 2;
            return Array::New(isolate);
        }
        Local<Value> made;
        if (isNumber(next)) {
            if (!numbers(i, made) || !made.IsEmpty()) return made;
        } else if (t.at(next) == '[') {
            if (!rows(i, made) || !made.IsEmpty()) return made;
        }
        uint8_t c;
        do {
            if (next >= t.n) return {};
            Local<Value> item = value(next, place, depth);
            if (item.IsEmpty() || next >= t.n) return {};
            values.push_back(item);
            c = t.at(next++);
        } while (c == ',');
        if (c != ']') return {};
        t.close[i] = next - 1;
        return Array::New(isolate, (Local<Value> *) values.data() + base, values.size() - base);
    }

    bool isNumber(uint32_t i) const {
        return i < t.n && (isDigit(t.at(i)) || t.at(i) == '-');
    }

    /* Arrays of numbers. JSON.parse writes the numbers into the array, but the API makes arrays of objects, where a
     * double is one of its own, at three times the memory. So three functions of src/json.js make them, of what is put
     * in memory they share with this, up to MANY numbers at a time: args are that memory, then the function for an
     * array of doubles, for one of integers of 32 bits, and for one of rows */
    static constexpr uint32_t MANY = 2048;
    static constexpr int32_t ROW = 16;

    double *shared() const {
        return (double *) args[1].As<ArrayBuffer>()->Data();
    }

    uint8_t number(uint32_t i, double &value) {
        return t.close[i] = readNumber(t.buf + t.idx[i], t.buf + t.tokenEnd(i), value);
    }

    /* The array at i when it has only numbers. made stays empty when something else is in it: then the numbers before
     * that are in values, and next is at it. False when the text is not made here */
    bool numbers(uint32_t i, Local<Value> &made) {
        double *doubles = shared();
        int32_t *integers = (int32_t *) (doubles + MANY);
        uint32_t count = 0, written = 0, total = 0;
        bool small = true;
        Local<Value> first = Undefined(isolate);
        auto write = [&]() {
            Local<Value> call[] = {Integer::NewFromUnsigned(isolate, count), first, Integer::NewFromUnsigned(isolate, written), Integer::NewFromUnsigned(isolate, total)};
            written += count;
            count = 0;
            return args[small ? 3 : 2].As<Function>()->Call(context, Undefined(isolate), 4, call).ToLocal(&first);
        };
        for (;;) {
            const double &read = doubles[count];
            if (!number(next, doubles[count]) || ++next >= t.n) return false;
            integers[count] = read >= INT32_MIN && read <= INT32_MAX ? (int32_t) read : 0;
            small &= read == integers[count] && (read != 0 || !std::signbit(read));
            count++;
            const uint8_t c = t.at(next++);
            if (c == ']') break;
            if (c != ',') return false;
            if (!isNumber(next)) {
                if (!first->IsUndefined()) return false;
                for (uint32_t k = 0; k < count; k++) values.push_back(Local<Value>(Number::New(isolate, doubles[k])));
                return true;
            }
            if (count < MANY) continue;
            if (first->IsUndefined()) {
                /* the array is made as long as it will be: the numbers that follow are counted */
                total = MANY;
                for (uint32_t j = next;; j += 2) {
                    if (j + 1 >= t.n || !isNumber(j)) return false;
                    total++;
                    if (t.at(j + 1) == ']') break;
                    if (t.at(j + 1) != ',') return false;
                }
            }
            if (!write()) return false;
        }
        t.close[i] = next - 1;
        if (first->IsUndefined()) total = count;
        if (small && count < 16 && first->IsUndefined()) {
            Local<Value> items[16];
            for (uint32_t k = 0; k < count; k++) items[k] = Integer::New(isolate, integers[k]);
            made = Array::New(isolate, items, count);
            return true;
        }
        if (!write()) return false;
        made = first;
        return true;
    }

    /* The array at i when its items are rows, arrays of up to ROW numbers: points for the most part. One call makes them
     * all, as a call for each takes longer than JSON.parse. made, next and the result are those of numbers() */
    bool rows(uint32_t i, Local<Value> &made) {
        double *doubles = shared();
        int32_t *widths = (int32_t *) (doubles + MANY);
        uint32_t count = 0, total = 0;
        Local<Value> first = Undefined(isolate);
        auto write = [&]() {
            Local<Value> call[] = {Integer::NewFromUnsigned(isolate, count), first};
            count = total = 0;
            return args[4].As<Function>()->Call(context, Undefined(isolate), 2, call).ToLocal(&first);
        };
        while (next < t.n && t.at(next) == '[') {
            if (total + ROW > MANY && !write()) return false;
            const uint32_t after = row(next, doubles + total, widths[count]);
            if (!after) break;
            total += widths[count++];
            next = after + 1;
            const uint8_t c = after < t.n ? t.at(after) : 0;
            if (c == ']') {
                t.close[i] = after;
                if (!write()) return false;
                made = first;
                return true;
            }
            if (c != ',') return false;
            if (count == MANY && !write()) return false;
        }
        if (count && !write()) return false;
        for (uint32_t k = 0; !first->IsUndefined() && k < first.As<Array>()->Length(); k++) {
            Local<Value> item;
            if (!first.As<Array>()->Get(context, k).ToLocal(&item)) return false;
            values.push_back(item);
        }
        return true;
    }

    /* The index after the row at i, whose numbers are put in read; 0 when it is not one */
    uint32_t row(uint32_t i, double *read, int32_t &width) {
        uint32_t k = i + 1;
        width = 0;
        if (k < t.n && t.at(k) != ']') {
            do {
                if (width == ROW || !isNumber(k) || !number(k, read[width++]) || ++k >= t.n) return 0;
            } while (t.at(k++) == ',');
            k--;
        }
        if (k >= t.n || t.at(k) != ']') return 0;
        t.close[i] = k;
        return k + 1;
    }

    Local<Value> object(uint32_t i, Place &place, int depth) {
        const size_t base = values.size();
        if (i + 1 >= t.n) return {};
        if (t.at(i + 1) == '}') {
            t.close[i] = i + 1;
            next = i + 2;
            return Object::New(isolate);
        }
        /* null once a key was met that no known shape goes on with */
        Shape *shape = &shapes.root, **likely = &place.first;
        Place unknown;
        uint8_t c;
        do {
            const uint32_t k = next;
            if (k + 2 >= t.n) return {};
            /* with the colon */
            const std::string_view key((const char *) t.buf + t.idx[k], t.idx[k + 1] + 1 - t.idx[k]);
            if (shape && *likely && (*likely)->key.size() == key.size() && equalBytes((*likely)->key.data(), key.data(), key.size())) {
                t.close[k] = t.idx[k + 1];
                shape = *likely;
            } else {
                if (key[0] != '"' || t.at(k + 1) != ':' || !isString(t, k)) return {};
                if (k == i + 1 && isDigit(key[1]) && t.at(k + 2) != '{' && t.at(k + 2) != '[') return parsed(i);
                if (shape) {
                    auto found = shape->longer.find(key);
                    shape = found == shape->longer.end() ? nullptr : found->second.get();
                    if (shape) *likely = shape;
                }
            }
            Local<Value> member = value(k + 2, shape ? shape->inner : unknown, depth);
            if (member.IsEmpty() || next >= t.n) return {};
            values.push_back(member);
            if (shape) likely = &shape->next;
            c = t.at(next++);
        } while (c == ',');
        if (c != '}') return {};
        t.close[i] = next - 1;
        MaybeLocal<Value> *members = values.data() + base;
        const uint32_t n = (uint32_t) (values.size() - base);
        if (!shape || !shape->number) shape = learn(i, n);
        /* for a schema (Plan) */
        t.close[i + 2] = shape ? shape->number : 0;
        if (!shape) return stranger(i, members, n, place);
        place.strangers = 0;
        if (shape->object.IsEmpty()) return copy(*shape, n);
        return shape->object.Get(isolate)->NewInstance(context, MemorySpan<MaybeLocal<Value>>(members, n));
    }

    /* The object at i, made by JSON.parse: for a key that is an array index the API takes twice as long. If it is most
     * of the text, the text is left to JSON.parse */
    Local<Value> parsed(uint32_t i) {
        next = i;
        if (!scratch.grammar(t, next)) return {};
        const size_t start = t.idx[i], end = t.idx[next - 1] + 1;
        left = 2 * (end - start) > t.len;
        return left ? Local<Value>() : parsePart(isolate, t, start, end).FromMaybe(Local<Value>());
    }

    /* A copy of the example of a shape, with the last n values. The copy is made in JavaScript, where setting a member
     * that is there takes a fifth of the time it takes through the API */
    Local<Value> copy(const Shape &shape, uint32_t n) {
        Local<Value> first[] = {shape.example.Get(isolate), shape.names.Get(isolate)};
        values.insert(values.end() - n, first, first + 2);
        Local<Value> *call = (Local<Value> *) values.data() + values.size() - n - 2;
        return args[5].As<Function>()->Call(context, Undefined(isolate), (int) n + 2, call).FromMaybe(Local<Value>());
    }

    /* The shape of the object at i, when it was met before. Null when it was not, when there is no room for it, and when
     * a key is an array index or there twice: a template cannot have those, and they are data */
    Shape *learn(uint32_t i, uint32_t n) {
        if (n >= DICTIONARY) return nullptr;
        size_t hash = n, room = 0;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            std::string_view raw = t.raw(j);
            hash = hash * 31 + std::hash<std::string_view>()(raw);
            room += 512 + 2 * raw.size();
        }
        size_t &met = shapes.met[hash % 1024];
        if (met != hash) {
            met = hash;
            return nullptr;
        }
        if (room > shapes.room) return nullptr;
        std::vector<std::string> names;
        std::string example = "{";
        bool ascii = true;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            std::string copy;
            names.emplace_back(decode(t, j, copy));
            bool index = !names.back().empty();
            for (char c : names.back()) {
                ascii &= (uint8_t) c < 0x80;
                index &= isDigit(c);
            }
            if (index) return nullptr;
            example += "\"" + std::string(t.raw(j)) + "\":null,";
        }
        example.back() = '}';
        const std::vector<std::string_view> keys(names.begin(), names.end());
        std::vector<std::string_view> sorted = keys;
        std::sort(sorted.begin(), sorted.end());
        if (std::adjacent_find(sorted.begin(), sorted.end()) != sorted.end()) return nullptr;
        Shape *shape = &shapes.root;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            std::string key = "\"" + std::string(t.raw(j)) + "\":";
            auto found = shape->longer.find(key);
            if (found == shape->longer.end()) {
                auto added = std::make_unique<Shape>();
                added->key = std::move(key);
                const std::string_view name = added->key;
                found = shape->longer.emplace(name, std::move(added)).first;
            }
            shape = found->second.get();
        }
        shapes.room -= room;
        if (ascii) {
            shape->object.Reset(isolate, DictionaryTemplate::New(isolate, MemorySpan<const std::string_view>(keys.data(), keys.size())));
            return numbered(shape);
        }
        Local<String> json;
        Local<Value> made;
        Local<Array> list;
        if (!String::NewFromUtf8(isolate, example.data(), NewStringType::kNormal, (int) example.size()).ToLocal(&json) ||
            !JSON::Parse(context, json).ToLocal(&made) || !made.As<Object>()->GetOwnPropertyNames(context).ToLocal(&list)) return nullptr;
        shape->example.Reset(isolate, made.As<Object>());
        shape->names.Reset(isolate, list);
        return numbered(shape);
    }

    Shape *numbered(Shape *shape) {
        shapes.plans.emplace_back();
        shape->number = (uint32_t) shapes.plans.size();
        return shape;
    }

    /* An object of a shape that is not known: each member is defined, which makes hidden classes as JSON.parse does. Where
     * one such object follows another, the keys are data: there it is made a dictionary, at a fraction of the cost. Only
     * there: code that reads the same member of many objects stays slow once one of them was a dictionary */
    Local<Value> stranger(uint32_t i, MaybeLocal<Value> *members, uint32_t n, Place &place) {
        std::vector<Local<Name>> &names = scratch.names;
        names.clear();
        for (uint32_t j = i + 1; names.size() < n; j = t.next(j + 2)) {
            Local<String> name = key(j);
            if (name.IsEmpty()) return {};
            names.push_back(name);
        }
        Local<Object> made = Object::New(isolate);
        if (n >= DICTIONARY || ++place.strangers > 16) {
#if V8_MAJOR_VERSION >= 14
            Local<Value> prototype = made->GetPrototypeV2();
#else
            Local<Value> prototype = made->GetPrototype();
#endif
            return Object::New(isolate, prototype, names.data(), (Local<Value> *) members, n);
        }
        for (uint32_t k = 0; k < n; k++) {
            if (made->CreateDataProperty(context, names[k], ((Local<Value> *) members)[k]).IsNothing()) return {};
        }
        return made;
    }
};

/* parse(text, memory, arrayOfDoubles, arrayOfIntegers, arrayOfRows, copyOf, spare): the value of the text as JSON.parse
 * makes it, undefined when it is not made here. src/json.js asks JSON.parse then, for the value or for its error. With
 * spare, a number (see Kept), the text is kept: memory starts with its number then, or 0 */
static void parse(const FunctionCallbackInfo<Value> &args) {
    State &state = *threadState;
    Scratch &scratch = state.scratch;
    const uint8_t *buf;
    size_t len;
    double *number = args[6]->IsNumber() ? (double *) args[1].As<ArrayBuffer>()->Data() : nullptr;
    if (number) *number = 0;
    if (!Builder::takes(args[0]) || !bytesOf(args.GetIsolate(), args[0], scratch.copy, buf, len)) return;
    /* what JSON.parse makes of a large text V8 puts where it stays, what the API makes it moves there later: past 2 MB
     * only objects are still made sooner here */
    if (len > 2 << 20 && std::count(buf, buf + 4096, '{') < 8) return;
    uint64_t start = 0;
    for (size_t k = 0; k < len && k < 8 && !isDigit(buf[k]); k++) start = start << 8 | buf[k];
    Left &left = state.left[start * 0x9E3779B97F4A7C15ull >> 58];
    if (left.start == start && left.texts) {
        left.texts--;
        return;
    }
    Text t;
    if (scratch.scan(buf, len, t)) {
        Builder builder(args, t, state);
        Local<Value> value = builder.text();
        if (!value.IsEmpty()) {
            args.GetReturnValue().Set(value);
            if (number) *number = (double) state.kept.add(t, (uint64_t) args[6].As<Number>()->Value());
        }
        if (builder.left) left = {start, 100};
    }
    scratch.release();
}

/* json.validate(text): whether JSON.parse takes the text */
static void validate(const FunctionCallbackInfo<Value> &args) {
    Scratch &scratch = threadState->scratch;
    const uint8_t *buf;
    size_t len;
    if (!bytesOf(args.GetIsolate(), args[0], scratch.copy, buf, len)) return;
    Text t;
    bool valid = scratch.structure(buf, len, t);
    scratch.release();
    args.GetReturnValue().Set(valid);
}

/* A function that json.compile() made: true when the text is JSON that the schema takes; else false, with the reason
 * in its errors. Its parse(text, memory, ...) makes the value in the same pass, and returns that, or undefined; or memory
 * for a value that is left to JSON.parse (see parse()). parse(number) validates a text that is kept, and returns
 * undefined when it is gone */
template <bool PARSE>
static void validateBySchema(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Schema *schema = (Schema *) args.Data().As<External>()->Value();
    /* held while it runs: V8 may collect a function during its call, and the schema with it */
    const Local<Function> self = schema->function.Get(isolate);
    State &state = *threadState;
    Scratch &scratch = state.scratch;
    const uint8_t *buf;
    size_t len;
    Text t;
    Local<Array> errors;
    Local<Value> value;
    bool validated = false, scanned = false;
    uint32_t failedRow = UINT32_MAX;
    const bool kept = PARSE && args.Length() == 1;
    if (kept) {
        const Kept::Place *place = state.kept.find((uint64_t) args[0].As<Number>()->Value());
        if (!place) return;
        t = place->text;
    } else if (!bytesOf(isolate, args[0], scratch.copy, buf, len)) {
        return;
    } else if (PARSE && Builder::takes(args[0]) && scratch.scan(buf, len, t)) {
        scanned = true;
        Builder builder(args, t, state);
        if (!schema->records.IsEmpty()) {
            value = builder.records(*schema, failedRow);
            validated = !value.IsEmpty();
            if (!validated) scratch.values.clear();
        }
        if (!validated && failedRow == UINT32_MAX) value = builder.text();
    }
    /* An unsuccessful builder still has the original token offsets. Grammar
     * rewrites the close/type entries and checks the whole document, so syntax
     * errors still take precedence over a failed bound early in a record. */
    uint32_t end = 0;
    if (!kept && value.IsEmpty() && !(scanned ? scratch.grammar(t, end) && end == t.n : scratch.structure(buf, len, t))) {
        Local<Value> error = syntaxErrorObject(isolate);
        errors = Array::New(isolate, &error, 1);
    } else if (!validated) {
        Validation validation(isolate, t, state, schema->allErrors);
        if (failedRow != UINT32_MAX) validation.checkedRows = failedRow;
        validation.maxErrors = schema->maxErrors;
        const bool valid = validation.value(0, schema->root) && !validation.stopped;
        if (validation.threw) {
            scratch.release();
            return;
        }
        if (!valid) errors = errorsOf(isolate, t, validation, schema->allErrors);
    }
    scratch.release();
    const bool failed = !errors.IsEmpty();
    if (failed || schema->hasErrors) {
        setData(isolate, self, "errors", failed ? errors.As<Value>() : Null(isolate).As<Value>());
        schema->hasErrors = failed;
    }
    if (!PARSE || kept) args.GetReturnValue().Set(!failed);
    else if (!failed) args.GetReturnValue().Set(value.IsEmpty() ? args[1] : value);
}

/* The options of json.compile(): { allErrors, maxErrors, formats: { name: true } }. False when one has thrown */
static bool compileOptions(Isolate *isolate, Local<Value> value, bool &allErrors, uint32_t &maxErrors, std::unordered_set<std::string> &formats) {
    Local<Context> context = isolate->GetCurrentContext();
    if (value->IsNullOrUndefined()) return true;
    if (!value->IsObject()) {
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "The options of json.compile() are an object.")));
        return false;
    }
    Local<Value> all, most, known;
    if (!value.As<Object>()->Get(context, String::NewFromUtf8Literal(isolate, "allErrors")).ToLocal(&all)) return false;
    if (!value.As<Object>()->Get(context, String::NewFromUtf8Literal(isolate, "maxErrors")).ToLocal(&most)) return false;
    if (!most->IsUndefined()) {
        const double count = most->IsNumber() ? most.As<Number>()->Value() : 0;
        if (!(count >= 1) || (count != std::floor(count) && count != INFINITY)) {
            isolate->ThrowException(Exception::RangeError(String::NewFromUtf8Literal(isolate, "The option maxErrors is a whole number from 1 on, or Infinity.")));
            return false;
        }
        maxErrors = count >= UINT32_MAX ? UINT32_MAX : (uint32_t) count;
    }
    if (!value.As<Object>()->Get(context, String::NewFromUtf8Literal(isolate, "formats")).ToLocal(&known)) return false;
    allErrors = all->BooleanValue(isolate);
    if (!known->IsObject()) return true;
    Local<Array> names;
    if (!known.As<Object>()->GetOwnPropertyNames(context, PropertyFilter::ONLY_ENUMERABLE, KeyConversionMode::kConvertToString).ToLocal(&names)) return false;
    for (uint32_t k = 0; k < names->Length(); k++) {
        Local<Value> name, format;
        if (!names->Get(context, k).ToLocal(&name) || !known.As<Object>()->Get(context, name).ToLocal(&format)) return false;
        if (!format->IsTrue()) {
            isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "In the option formats each name is true: a format that is known, and not checked.")));
            return false;
        }
        std::string known;
        appendWtf8(isolate, name.As<String>(), known, false);
        formats.insert(known);
    }
    return true;
}

/* json.compile(schema, options): the schema compiled, into a function that validates JSON texts by it */
static void compile(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    if (!args[0]->IsObject() && !args[0]->IsBoolean()) {
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "A schema is an object or a boolean.")));
        return;
    }
    std::unique_ptr<Schema> schema = std::make_unique<Schema>();
    std::unordered_set<std::string> formats;
    Local<String> json;
    if (!compileOptions(isolate, args[1], schema->allErrors, schema->maxErrors, formats) || !JSON::Stringify(context, args[0]).ToLocal(&json)) return;
    State &state = *threadState;
    Scratch &scratch = state.scratch;
    const uint8_t *buf;
    size_t len;
    bytesOf(isolate, json, scratch.copy, buf, len);
    Text t;
    if (!scratch.structure(buf, len, t)) {
        scratch.release();
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "A schema is an object or a boolean.")));
        return;
    }
    Compiler compiler(isolate, t, *schema, state, formats);
    const bool ok = compiler.compile();
    scratch.release();
    if (!ok) {
        isolate->ThrowException(Exception::Error(v8String(isolate, compiler.error)));
        return;
    }
    schema->prepareRecords(isolate);
    Local<Function> function, parse;
    Local<External> data = External::New(isolate, schema.get());
    if (!Function::New(context, validateBySchema<false>, data, 1, ConstructorBehavior::kThrow).ToLocal(&function)) return;
    if (!Function::New(context, validateBySchema<true>, data, 1, ConstructorBehavior::kThrow).ToLocal(&parse)) return;
    function->SetName(String::NewFromUtf8Literal(isolate, "validate"));
    setData(isolate, function, "errors", Null(isolate));
    setData(isolate, function, "parse", parse);
    /* the schema goes with the function: parse keeps it */
    if (parse->SetPrivate(context, Private::ForApi(isolate, String::NewFromUtf8Literal(isolate, "uWS.json.compile")), function).IsNothing()) return;
    schema->function.Reset(isolate, function);
    schema->function.SetWeak(schema.get(), [](const WeakCallbackInfo<Schema> &info) {
        Schema *schema = info.GetParameter();
        if (threadState) threadState->schemas.erase(schema);
        delete schema;
    }, WeakCallbackType::kParameter);
    state.schemas.insert(schema.release());
    args.GetReturnValue().Set(function);
}

/* The value at structural index i, as JSON.parse makes it */
static MaybeLocal<Value> valueAt(Isolate *isolate, const Text &t, uint32_t i) {
    switch (t.at(i)) {
    case 'n': return Null(isolate);
    case 't': return True(isolate);
    case 'f': return False(isolate);
    case '{': case '[': break;
    case '"': {
        std::string_view raw = t.raw(i);
        if (!findBackslash((const uint8_t *) raw.data(), (const uint8_t *) raw.data() + raw.size())) {
            Local<String> string;
            if (raw.size() > (size_t) String::kMaxLength || !String::NewFromUtf8(isolate, raw.data(), NewStringType::kNormal, (int) raw.size()).ToLocal(&string)) {
                isolate->ThrowException(Exception::RangeError(String::NewFromUtf8Literal(isolate, "Invalid string length")));
                return {};
            }
            return string;
        }
        /* JSON.parse decodes the escapes, lone surrogates as they are */
        break;
    }
    default: return Number::New(isolate, t.number(i));
    }
    return parsePart(isolate, t, t.idx[i], t.at(i) == '"' ? t.close[i] : t.idx[t.close[i]] + 1);
}

/* json.get(text, pointer) and json.get(text, [pointers]): the values the JSON Pointers point to, as JSON.parse would
 * make them, undefined where there is none; a value pointed to twice is made once */
static void get(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    Scratch &scratch = threadState->scratch;
    const bool many = args[1]->IsArray();
    const uint32_t count = many ? args[1].As<Array>()->Length() : 1;
    /* the pointers first, then the values they point to */
    std::vector<Local<Value>> values(count, args[1]);
    /* reading an array may run a getter, which may call json.get() */
    for (uint32_t k = 0; many && k < count; k++) {
        if (!args[1].As<Array>()->Get(context, k).ToLocal(&values[k])) return;
    }
    scratch.tokens.clear();
    scratch.tokenEnds.clear();
    scratch.pointerEnds.clear();
    for (Local<Value> pointer : values) {
        bool valid = pointer->IsString();
        if (valid) {
            scratch.pointer.clear();
            appendWtf8(isolate, pointer.As<String>(), scratch.pointer, false);
            valid = appendTokens(scratch.pointer, scratch.tokens, scratch.tokenEnds);
        }
        if (!valid) {
            isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "A JSON Pointer is a string, empty or of tokens that each start with /, with ~ only in ~0 and ~1.")));
            return;
        }
        scratch.pointerEnds.push_back((uint32_t) scratch.tokenEnds.size());
    }
    const uint8_t *buf;
    size_t len;
    if (!bytesOf(isolate, args[0], scratch.copy, buf, len)) return;
    Text t;
    if (!scratch.structure(buf, len, t)) {
        scratch.release();
        isolate->ThrowException(Exception::SyntaxError(String::NewFromUtf8Literal(isolate, "The text is not JSON.")));
        return;
    }
    std::vector<uint32_t> targets(count);
    std::string decoded;
    bool ok = true;
    for (uint32_t k = 0, token = 0, start = 0; k < count && ok; k++) {
        uint32_t i = 0;
        for (; token < scratch.pointerEnds[k]; token++) {
            uint32_t end = scratch.tokenEnds[token];
            if (i != t.n) i = child(t, i, std::string_view(scratch.tokens).substr(start, end - start), decoded);
            start = end;
        }
        targets[k] = i;
        values[k] = Undefined(isolate);
        if (i == t.n) continue;
        uint32_t same = 0;
        while (same < k && targets[same] != i) same++;
        if (same < k) values[k] = values[same];
        else ok = valueAt(isolate, t, i).ToLocal(&values[k]);
    }
    scratch.release();
    if (!ok) return;
    args.GetReturnValue().Set(many ? Array::New(isolate, values.data(), count).As<Value>() : values[0]);
}

/* A pattern of json.pattern(): its automata, freed with the function that tests by them */
struct TestedPattern {
    std::vector<PatternCompiler::Part> parts;
    Global<Function> function;
};

static void testPattern(const FunctionCallbackInfo<Value> &args) {
    const TestedPattern *pattern = (const TestedPattern *) args.Data().As<External>()->Value();
    Isolate *isolate = args.GetIsolate();
    /* held while it runs, as in validateBySchema() */
    const Local<Function> self = pattern->function.Get(isolate);
    if (!args[0]->IsString()) {
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "A pattern tests a string.")));
        return;
    }
    /* a lone surrogate as U+FFFD, as the validator reads a text */
    String::Utf8Value string(isolate, args[0]);
    const std::string_view s(*string, (size_t) string.length());
    bool ok = true;
    for (const PatternCompiler::Part &part : pattern->parts) {
        if (part.automaton.test(s) != part.matches) {
            ok = false;
            break;
        }
    }
    args.GetReturnValue().Set(ok);
}

/* json.pattern(source): for a source that new RegExp(source, 'u') takes, a function that tests a string by it in time
 * that grows with the string alone, as the validator does. Undefined for the patterns that are the engine's (see
 * JsonPattern.h), and for those that take too long to compile */
static void pattern(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    if (!args[0]->IsString()) return;
    String::Utf8Value source(isolate, args[0]);
    int64_t room = PatternCompiler::MAX_WORK;
    std::vector<PatternCompiler::Part> parts = PatternCompiler(std::string_view(*source, (size_t) source.length())).compile(room);
    if (parts.empty()) return;
    TestedPattern *tested = new TestedPattern{std::move(parts), {}};
    Local<Function> function;
    if (!Function::New(isolate->GetCurrentContext(), testPattern, External::New(isolate, tested), 1, ConstructorBehavior::kThrow).ToLocal(&function)) {
        delete tested;
        return;
    }
    tested->function.Reset(isolate, function);
    tested->function.SetWeak(tested, [](const WeakCallbackInfo<TestedPattern> &info) {
        TestedPattern *tested = info.GetParameter();
        if (threadState) threadState->tested.erase(tested);
        delete tested;
    }, WeakCallbackType::kParameter);
    threadState->tested.insert(tested);
    args.GetReturnValue().Set(function);
}

static void cleanup(void *) {
    for (Schema *schema : threadState->schemas) delete schema;
    for (TestedPattern *tested : threadState->tested) delete tested;
    delete threadState;
    threadState = nullptr;
}

static Local<Function> newFunction(Isolate *isolate, FunctionCallback callback, const char *name, int length) {
    Local<Function> function = Function::New(isolate->GetCurrentContext(), callback, Local<Value>(), length, ConstructorBehavior::kThrow).ToLocalChecked();
    function->SetName(String::NewFromUtf8(isolate, name).ToLocalChecked());
    return function;
}

/* uWS.json of the addon: a plain object of functions */
static Local<Object> init(Isolate *isolate) {
    if (!threadState) {
        threadState = new State();
        node::AddEnvironmentCleanupHook(isolate, cleanup, nullptr);
    }
    Local<Object> json = Object::New(isolate);
    setData(isolate, json, "validate", newFunction(isolate, validate, "validate", 1));
    setData(isolate, json, "compile", newFunction(isolate, compile, "compile", 1));
    setData(isolate, json, "get", newFunction(isolate, get, "get", 2));
    setData(isolate, json, "parse", newFunction(isolate, parse, "parse", 1));
    setData(isolate, json, "pattern", newFunction(isolate, pattern, "pattern", 1));
    return json;
}

}

#if defined(__GNUC__) && !defined(_WIN32)
#pragma GCC visibility pop
#endif

#endif
