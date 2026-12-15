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

/* uWS.json where the bytes are: validation, validation by a compiled JSON Schema, and values read by JSON Pointer,
 * without making a JavaScript value of anything else. src/json.js has the same functions for Bun.
 *
 * Stage 1 of simdjson (SIMD, its kernel chosen for the processor at run time) finds the structure of the text: where
 * each bracket, colon and comma is and where each string, number and literal starts; it also checks the UTF-8 and the
 * control characters in strings. The rest is checked here with the rules of JSON.parse, which takes what stage 2 of
 * simdjson refuses: integers past 64 bits, numbers past the range of a double, escaped lone surrogates, any depth.
 * Stage 1 runs unpadded and every offset read here is checked against the length: the input is read where it is,
 * never past its end */

#include <algorithm>
#include <cmath>
#include <cstring>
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
    for (; end - p >= 8; p += 8) {
        uint64_t word;
        memcpy(&word, p, 8);
        word ^= BACKSLASHES;
        if ((word - ONES) & ~word & HIGHS) break;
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
     * (numberGrammar) */
    uint32_t *close = nullptr;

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
    const char *backslash = (const char *) findBackslash((const uint8_t *) p, (const uint8_t *) end);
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
    uint64_t count = 0;
    for (unsigned char c : raw) {
        count += (c & 0xC0) != 0x80;
    }
    /* each byte of an escape was counted: count it once, and a surrogate pair of two escapes once */
    const uint8_t *p = (const uint8_t *) raw.data(), *end = p + raw.size();
    while ((p = findBackslash(p, end))) {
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

/* The escapes of a string, as JSON.parse takes them: an escaped lone surrogate is valid. Stage 1 has checked the
 * quotes, the control characters and the UTF-8 */
static bool isString(const Text &t, uint32_t i) {
    size_t start = t.idx[i], end = t.tokenEnd(i);
    if (end < start + 2 || t.buf[end - 1] != '"') return false;
    const uint8_t *p = t.buf + start + 1, *last = t.buf + end - 1;
    while ((p = findBackslash(p, last))) {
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
    /* the hash table that finds repeated keys among those */
    std::vector<uint32_t> table;
    /* the tokens of the JSON Pointers of json.get(), and where each ends */
    std::string pointer, tokens;
    std::vector<uint32_t> tokenEnds, pointerEnds;

    /* Finds the structure of buf and checks it with the grammar of JSON.parse */
    bool structure(const uint8_t *buf, size_t len, Text &t) {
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
        return grammar(t);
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
        if (table.capacity() > RETAINED) std::vector<uint32_t>().swap(table);
    }

    /* The grammar of JSON.parse, without recursion: any depth is checked */
    bool grammar(Text &t) {
        const uint32_t n = t.n;
        uint32_t i = 0;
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
        /* after the root value, the end */
        if (open.empty()) return i == n;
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

struct Schema;

/* What one thread keeps, made when the addon is loaded on it and freed when its environment is torn down: no
 * destructor of a thread_local runs at exit */
struct State {
    Scratch scratch;
    /* the compiled schemas whose functions are still alive */
    std::unordered_set<Schema *> schemas;
};

static thread_local State *threadState = nullptr;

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

struct Node;

struct Property {
    std::string name;
    /* null for a name that is required but not in properties */
    Node *schema;
};

/* A compiled schema. A subschema is compiled once, however many times it is referred to */
struct Node {
    /* its place in the schema, as a URI fragment, for errors */
    std::string path;
    bool never = false;
    /* no keyword but type: checked without going through the rest */
    bool onlyType = true;
    uint8_t types = 0;
    std::string typeNames;

    bool numberKeywords = false;
    bool hasMinimum = false, hasMaximum = false, hasExclusiveMinimum = false, hasExclusiveMaximum = false, hasMultipleOf = false;
    double minimum = 0, maximum = 0, exclusiveMinimum = 0, exclusiveMaximum = 0, multipleOf = 0;

    bool stringKeywords = false;
    uint64_t minLength = 0, maxLength = UINT64_MAX;

    bool arrayKeywords = false;
    uint64_t minItems = 0, maxItems = UINT64_MAX;
    std::vector<Node *> prefixItems;
    Node *items = nullptr;

    bool objectKeywords = false;
    uint64_t minProperties = 0, maxProperties = UINT64_MAX;
    std::vector<Property> properties;
    /* by name, when there are too many properties to look through */
    std::unordered_map<std::string_view, uint32_t> propertyIndex;
    std::vector<uint32_t> required;
    Node *additionalProperties = nullptr;
    Node *propertyNames = nullptr;

    bool hasEnum = false, hasConst = false;
    std::vector<Constant> enumValues;
    Constant constValue;

    std::vector<Node *> allOf, anyOf, oneOf;
    Node *notSchema = nullptr, *ifSchema = nullptr, *thenSchema = nullptr, *elseSchema = nullptr, *ref = nullptr;

    /* -1 when name is not a property */
    int find(std::string_view name) const {
        if (!propertyIndex.empty()) {
            auto it = propertyIndex.find(name);
            return it == propertyIndex.end() ? -1 : (int) it->second;
        }
        for (size_t k = 0; k < properties.size(); k++) {
            if (properties[k].name == name) return (int) k;
        }
        return -1;
    }

    /* Whether the members that are not properties are looked at, beyond being refused */
    bool needsOthers() const {
        return (additionalProperties && !additionalProperties->never) || minProperties || maxProperties != UINT64_MAX;
    }
};

static const char *const TYPE_NAMES[] = {"null", "boolean", "object", "array", "number", "integer", "string"};

/* Compiles the JSON text of a schema. A keyword outside the subset, or a value the meta-schema of draft 2020-12 (or
 * Ajv) refuses, is an error; annotations are left out */
class Compiler {
    const Text &t;
    std::vector<std::unique_ptr<Node>> &nodes;
    /* by structural index in the schema */
    std::unordered_map<uint32_t, Node *> compiled;
    std::string decoded;
    int depth = 0;

public:
    std::string error;

    Compiler(const Text &t, std::vector<std::unique_ptr<Node>> &nodes) : t(t), nodes(nodes) {}

    /* null on error */
    Node *compile(uint32_t i, const std::string &path) {
        auto found = compiled.find(i);
        if (found != compiled.end()) return found->second;
        if (depth >= 256) return fail(path, "is nested too deep");
        nodes.push_back(std::make_unique<Node>());
        Node *node = nodes.back().get();
        compiled[i] = node;
        node->path = path;
        depth++;
        bool ok = fill(node, i, path);
        depth--;
        return ok ? node : nullptr;
    }

    /* A cycle of $ref and of the keywords that apply a schema to the same value would never end */
    bool acyclic() {
        std::unordered_map<Node *, int> state;
        for (auto &node : nodes) {
            if (!visit(node.get(), state, 0)) return false;
        }
        return true;
    }

private:
    Node *fail(const std::string &path, const std::string &message) {
        if (error.empty()) error = "schema at " + path + " " + message;
        return nullptr;
    }

    bool visit(Node *node, std::unordered_map<Node *, int> &state, uint32_t level) {
        int &s = state[node];
        if (s == 2) return true;
        if (s == 1) {
            fail(node->path, "refers to itself without going into the value");
            return false;
        }
        /* no text would pass a chain this long */
        if (level >= MAX_DEPTH) {
            fail(node->path, "is nested too deep");
            return false;
        }
        s = 1;
        std::vector<Node *> next = {node->notSchema, node->ifSchema, node->thenSchema, node->elseSchema, node->ref};
        next.insert(next.end(), node->allOf.begin(), node->allOf.end());
        next.insert(next.end(), node->anyOf.begin(), node->anyOf.end());
        next.insert(next.end(), node->oneOf.begin(), node->oneOf.end());
        for (Node *n : next) {
            if (n && !visit(n, state, level + 1)) return false;
        }
        state[node] = 2;
        return true;
    }

    std::string key(uint32_t i) {
        return std::string(decode(t, i, decoded));
    }

    bool isNumberToken(uint32_t i) {
        uint8_t c = t.at(i);
        return c == '-' || isDigit(c);
    }

    bool count(uint32_t i, const std::string &path, uint64_t &out) {
        double d = isNumberToken(i) ? t.number(i) : -1;
        if (!(d >= 0) || d != std::floor(d) || std::isinf(d)) {
            fail(path, "must be a non-negative integer");
            return false;
        }
        out = d >= 1.8446744073709552e19 ? UINT64_MAX : (uint64_t) d;
        return true;
    }

    bool schemaArray(uint32_t i, const std::string &path, std::vector<Node *> &out) {
        if (t.at(i) != '[' || t.at(i + 1) == ']') {
            fail(path, "must be a non-empty array of schemas");
            return false;
        }
        int k = 0;
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
            Node *node = compile(j, path + "/" + std::to_string(k++));
            if (!node) return false;
            out.push_back(node);
        }
        return true;
    }

    void constant(uint32_t i, Constant &c) {
        switch (t.at(i)) {
        case 'n': c.type = NULL_TYPE; break;
        case 't': case 'f': c.type = BOOLEAN_TYPE; c.boolean = t.at(i) == 't'; break;
        case '"': c.type = STRING_TYPE; c.string = key(i); break;
        case '[':
            c.type = ARRAY_TYPE;
            for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
                c.items.emplace_back();
                constant(j, c.items.back());
            }
            break;
        case '{': {
            c.type = OBJECT_TYPE;
            /* of members with the same key the last counts, as in JSON.parse */
            for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
                Constant member;
                member.name = key(j);
                constant(j + 2, member);
                c.items.erase(std::remove_if(c.items.begin(), c.items.end(), [&](const Constant &m) { return m.name == member.name; }), c.items.end());
                c.items.push_back(std::move(member));
            }
            std::sort(c.items.begin(), c.items.end(), [](const Constant &a, const Constant &b) { return a.name < b.name; });
            break;
        }
        default: c.type = NUMBER_TYPE; c.number = t.number(i);
        }
    }

    /* The structural index a fragment "#/a/b" points to in the schema, or n */
    uint32_t resolve(std::string_view fragment) {
        std::string pointer;
        for (size_t k = 0; k < fragment.size(); k++) {
            if (fragment[k] == '%' && k + 2 < fragment.size() && hexDigit(fragment[k + 1]) >= 0 && hexDigit(fragment[k + 2]) >= 0) {
                pointer += (char) (hexDigit(fragment[k + 1]) * 16 + hexDigit(fragment[k + 2]));
                k += 2;
            } else {
                pointer += fragment[k];
            }
        }
        std::string tokens;
        std::vector<uint32_t> ends;
        if (!appendTokens(pointer, tokens, ends)) return t.n;
        uint32_t i = 0, start = 0;
        for (uint32_t end : ends) {
            if ((i = child(t, i, std::string_view(tokens).substr(start, end - start), decoded)) == t.n) break;
            start = end;
        }
        return i;
    }

    bool fill(Node *node, uint32_t i, const std::string &path) {
        uint8_t c = t.at(i);
        if (c == 't') return true;
        if (c == 'f') {
            node->never = true;
            node->onlyType = false;
            return true;
        }
        if (c != '{') {
            fail(path, "must be an object or a boolean");
            return false;
        }
        std::vector<std::string> required;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            std::string keyword = key(j);
            uint32_t v = j + 2;
            uint8_t vc = t.at(v);
            std::string at = path + "/" + pointerToken(keyword);
            bool validates = true;
            if (keyword == "type") {
                std::vector<uint32_t> names;
                if (vc == '"') {
                    names.push_back(v);
                } else if (vc == '[' && t.at(v + 1) != ']') {
                    for (uint32_t k = v + 1; t.at(k) != ']'; k = t.next(k)) names.push_back(k);
                } else {
                    fail(at, "must be a type name or a non-empty array of them");
                    return false;
                }
                node->types = 0;
                node->typeNames.clear();
                for (uint32_t k : names) {
                    std::string name = t.at(k) == '"' ? key(k) : "";
                    int bit = -1;
                    for (int b = 0; b < 7; b++) {
                        if (name == TYPE_NAMES[b]) bit = b;
                    }
                    if (bit < 0 || (node->types & (1 << bit))) {
                        fail(at, "must name each type once, of null, boolean, object, array, number, integer and string");
                        return false;
                    }
                    node->types |= 1 << bit;
                    node->typeNames += (node->typeNames.empty() ? "" : ",") + name;
                }
                /* an integer is a number */
                if (node->types & NUMBER_TYPE) node->types |= INTEGER_TYPE;
                /* a schema of only a type is checked in a step */
                validates = false;
            } else if (keyword == "minimum" || keyword == "maximum" || keyword == "exclusiveMinimum" || keyword == "exclusiveMaximum" || keyword == "multipleOf") {
                if (!isNumberToken(v)) {
                    fail(at, "must be a number");
                    return false;
                }
                double d = t.number(v);
                node->numberKeywords = true;
                if (keyword == "minimum") { node->hasMinimum = true; node->minimum = d; }
                else if (keyword == "maximum") { node->hasMaximum = true; node->maximum = d; }
                else if (keyword == "exclusiveMinimum") { node->hasExclusiveMinimum = true; node->exclusiveMinimum = d; }
                else if (keyword == "exclusiveMaximum") { node->hasExclusiveMaximum = true; node->exclusiveMaximum = d; }
                else {
                    if (!(d > 0) || std::isinf(d)) {
                        fail(at, "must be greater than 0");
                        return false;
                    }
                    node->hasMultipleOf = true;
                    node->multipleOf = d;
                }
            } else if (keyword == "minLength" || keyword == "maxLength") {
                if (!count(v, at, keyword == "minLength" ? node->minLength : node->maxLength)) return false;
                node->stringKeywords = true;
            } else if (keyword == "minItems" || keyword == "maxItems") {
                if (!count(v, at, keyword == "minItems" ? node->minItems : node->maxItems)) return false;
                node->arrayKeywords = true;
            } else if (keyword == "minProperties" || keyword == "maxProperties") {
                if (!count(v, at, keyword == "minProperties" ? node->minProperties : node->maxProperties)) return false;
                node->objectKeywords = true;
            } else if (keyword == "items") {
                if (!(node->items = compile(v, at))) return false;
                node->arrayKeywords = true;
            } else if (keyword == "prefixItems") {
                node->prefixItems.clear();
                if (!schemaArray(v, at, node->prefixItems)) return false;
                node->arrayKeywords = true;
            } else if (keyword == "properties") {
                if (vc != '{') {
                    fail(at, "must be an object of schemas");
                    return false;
                }
                for (uint32_t k = v + 1; t.at(k) != '}'; k = t.next(k + 2)) {
                    std::string name = key(k);
                    /* Ajv leaves it out of properties: its verdict and this one would differ */
                    if (name == "__proto__") {
                        fail(at, "names the property \"__proto__\", which is not supported");
                        return false;
                    }
                    Node *schema = compile(k + 2, at + "/" + pointerToken(name));
                    if (!schema) return false;
                    int existing = node->find(name);
                    if (existing >= 0) {
                        node->properties[existing].schema = schema;
                    } else {
                        node->properties.push_back({name, schema});
                    }
                }
                node->objectKeywords = true;
            } else if (keyword == "required") {
                if (vc != '[') {
                    fail(at, "must be an array of strings");
                    return false;
                }
                required.clear();
                for (uint32_t k = v + 1; t.at(k) != ']'; k = t.next(k)) {
                    if (t.at(k) != '"') {
                        fail(at, "must be an array of strings");
                        return false;
                    }
                    std::string name = key(k);
                    if (std::find(required.begin(), required.end(), name) != required.end()) {
                        fail(at, "must not repeat a name");
                        return false;
                    }
                    required.push_back(name);
                }
                node->objectKeywords = true;
            } else if (keyword == "additionalProperties") {
                if (!(node->additionalProperties = compile(v, at))) return false;
                node->objectKeywords = true;
            } else if (keyword == "propertyNames") {
                if (!(node->propertyNames = compile(v, at))) return false;
                node->objectKeywords = true;
            } else if (keyword == "enum") {
                if (vc != '[' || t.at(v + 1) == ']') {
                    fail(at, "must be a non-empty array");
                    return false;
                }
                node->hasEnum = true;
                node->enumValues.clear();
                for (uint32_t k = v + 1; t.at(k) != ']'; k = t.next(k)) {
                    node->enumValues.emplace_back();
                    constant(k, node->enumValues.back());
                }
            } else if (keyword == "const") {
                node->hasConst = true;
                node->constValue = Constant();
                constant(v, node->constValue);
            } else if (keyword == "allOf" || keyword == "anyOf" || keyword == "oneOf") {
                std::vector<Node *> &list = keyword == "allOf" ? node->allOf : keyword == "anyOf" ? node->anyOf : node->oneOf;
                list.clear();
                if (!schemaArray(v, at, list)) return false;
            } else if (keyword == "not" || keyword == "if" || keyword == "then" || keyword == "else") {
                Node *schema = compile(v, at);
                if (!schema) return false;
                (keyword == "not" ? node->notSchema : keyword == "if" ? node->ifSchema : keyword == "then" ? node->thenSchema : node->elseSchema) = schema;
            } else if (keyword == "$ref") {
                std::string target = vc == '"' ? key(v) : "";
                uint32_t k = target.size() && target[0] == '#' ? resolve(std::string_view(target).substr(1)) : t.n;
                if (k == t.n) {
                    fail(at, "must be a JSON Pointer into this schema, as \"#/$defs/name\"");
                    return false;
                }
                if (!(node->ref = compile(k, target))) return false;
            } else if (keyword == "$defs" || keyword == "definitions") {
                if (vc != '{') {
                    fail(at, "must be an object of schemas");
                    return false;
                }
                for (uint32_t k = v + 1; t.at(k) != '}'; k = t.next(k + 2)) {
                    if (!compile(k + 2, at + "/" + pointerToken(key(k)))) return false;
                }
                validates = false;
            } else if (keyword == "$schema") {
                if (path != "#" || vc != '"' || key(v) != "https://json-schema.org/draft/2020-12/schema") {
                    fail(at, "must be \"https://json-schema.org/draft/2020-12/schema\", at the root");
                    return false;
                }
                validates = false;
            } else if (keyword == "$id") {
                if (path != "#" || vc != '"') {
                    fail(at, "is supported at the root only, as a string");
                    return false;
                }
                validates = false;
            } else if (keyword == "title" || keyword == "description" || keyword == "$comment" || keyword == "default" || keyword == "examples" ||
                       keyword == "deprecated" || keyword == "readOnly" || keyword == "writeOnly") {
                validates = false;
            } else {
                fail(path, "has the keyword \"" + keyword + "\", which is not supported");
                return false;
            }
            if (validates) node->onlyType = false;
        }
        for (const std::string &name : required) {
            int k = node->find(name);
            if (k < 0) {
                k = (int) node->properties.size();
                node->properties.push_back({name, nullptr});
            }
            node->required.push_back((uint32_t) k);
        }
        if (node->properties.size() > 8) {
            for (uint32_t k = 0; k < node->properties.size(); k++) {
                node->propertyIndex[node->properties[k].name] = k;
            }
        }
        return true;
    }
};

/* A compiled schema, with the function that validates by it */
struct Schema {
    std::vector<std::unique_ptr<Node>> nodes;
    Node *root = nullptr;
    Global<Function> function;
    /* errors is set on the function only when it changes: to null again after a failure */
    bool hasErrors = false;
};

/* Where and why a validation failed first */
struct Failure {
    /* the structural index of the value */
    uint32_t at = 0;
    const Node *node = nullptr;
    const char *keyword = nullptr;
    /* a property name, or the comparison of a limit */
    std::string name;
    double limit = 0;
};

/* Validates the structure of a JSON text by a compiled schema, in one walk that makes nothing, passing over in a step
 * what the schema does not look into. A failure is described only once it happens */
class Validation {
    const Text &t;
    Scratch &scratch;
    std::string decoded, a, b;
    uint32_t depth = 0;
    int64_t steps;
    /* the number read last, see number() */
    uint32_t numberAt = UINT32_MAX;
    double numberValue = 0;

public:
    Failure failure;
    /* past the steps or the depth: the text fails, whatever passes after */
    bool stopped = false;

    Validation(const Text &t, Scratch &scratch) : t(t), scratch(scratch), steps(MIN_STEPS + STEPS_PER_BYTE * (int64_t) t.len) {}

    bool value(uint32_t i, const Node *node) {
        if (stopped) return false;
        if (--steps <= 0) return stop(i, node, "maxSteps");
        if (node->onlyType) {
            return !node->types || (typeOf(i) & node->types) || fail(i, node, "type");
        }
        if (depth >= MAX_DEPTH) return stop(i, node, "maxDepth");
        depth++;
        bool ok = check(i, node);
        depth--;
        return steps > 0 ? ok : stop(i, node, "maxSteps");
    }

private:
    bool stop(uint32_t at, const Node *node, const char *keyword) {
        fail(at, node, keyword);
        stopped = true;
        return false;
    }

    bool fail(uint32_t at, const Node *node, const char *keyword, std::string name = {}, double limit = 0) {
        if (stopped) return false;
        failure.at = at;
        failure.node = node;
        failure.keyword = keyword;
        failure.name = std::move(name);
        failure.limit = limit;
        return false;
    }

    /* The number at i. It is kept, as each value of an enum is compared with it */
    double number(uint32_t i) {
        if (numberAt != i) {
            numberAt = i;
            numberValue = t.number(i);
            steps -= (t.idx[i + 1] - t.idx[i]) >> 6;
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
        if (node->types && !(typeOf(i) & node->types)) return fail(i, node, "type");
        if (node->hasEnum) {
            bool found = false;
            for (const Constant &k : node->enumValues) {
                if (equals(i, k)) {
                    found = true;
                    break;
                }
            }
            if (!found) return fail(i, node, "enum");
        }
        if (node->hasConst && !equals(i, node->constValue)) return fail(i, node, "const");
        uint8_t c = t.at(i);
        if (node->numberKeywords && (c == '-' || isDigit(c))) {
            double number = this->number(i);
            /* Ajv applies them to finite numbers only */
            if (std::isfinite(number)) {
                if (node->hasMaximum && number > node->maximum) return fail(i, node, "maximum", "<=", node->maximum);
                if (node->hasMinimum && number < node->minimum) return fail(i, node, "minimum", ">=", node->minimum);
                if (node->hasExclusiveMaximum && number >= node->exclusiveMaximum) return fail(i, node, "exclusiveMaximum", "<", node->exclusiveMaximum);
                if (node->hasExclusiveMinimum && number <= node->exclusiveMinimum) return fail(i, node, "exclusiveMinimum", ">", node->exclusiveMinimum);
                if (node->hasMultipleOf) {
                    /* as Ajv: the quotient is an integer that JavaScript writes without an exponent */
                    double q = number / node->multipleOf;
                    if (!(std::isfinite(q) && q == std::trunc(q) && std::fabs(q) < 1e21)) return fail(i, node, "multipleOf", "", node->multipleOf);
                }
            }
        }
        if (c == '"' && node->stringKeywords) {
            uint64_t length = codePoints(t, i);
            steps -= length >> 6;
            if (length > node->maxLength) return fail(i, node, "maxLength", "", (double) node->maxLength);
            if (length < node->minLength) return fail(i, node, "minLength", "", (double) node->minLength);
        }
        if (c == '[' && node->arrayKeywords && !array(i, node)) return false;
        if (c == '{' && node->objectKeywords && !object(i, node)) return false;
        for (const Node *s : node->allOf) {
            if (!value(i, s)) return false;
        }
        if (node->anyOf.size()) {
            bool any = false;
            for (const Node *s : node->anyOf) {
                if (value(i, s)) {
                    any = true;
                    break;
                }
            }
            if (!any) return fail(i, node, "anyOf");
        }
        if (node->oneOf.size()) {
            int passing = 0;
            for (const Node *s : node->oneOf) {
                passing += value(i, s);
            }
            if (passing != 1) return fail(i, node, "oneOf");
        }
        if (node->notSchema && value(i, node->notSchema)) return fail(i, node, "not");
        if (node->ifSchema) {
            if (value(i, node->ifSchema)) {
                if (node->thenSchema && !value(i, node->thenSchema)) return fail(i, node, "if", "then");
            } else if (node->elseSchema && !value(i, node->elseSchema)) {
                return fail(i, node, "if", "else");
            }
        }
        return !node->ref || value(i, node->ref);
    }

    bool array(uint32_t i, const Node *node) {
        uint64_t count = 0;
        size_t prefix = node->prefixItems.size();
        for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
            if (++count > node->maxItems) return fail(i, node, "maxItems", "", (double) node->maxItems);
            if (count <= prefix) {
                if (!value(j, node->prefixItems[count - 1])) return false;
            } else if (node->items) {
                if (node->items->never) return fail(i, node, "items", "", (double) prefix);
                if (!value(j, node->items)) return false;
            } else {
                steps--;
            }
        }
        if (count < node->minItems) return fail(i, node, "minItems", "", (double) node->minItems);
        return true;
    }

    /* JSON.parse keeps the last of the members with the same key, at the place of the first: so does this */
    bool object(uint32_t i, const Node *node) {
        const size_t slots = scratch.slots.size(), others = scratch.others.size();
        scratch.slots.resize(slots + node->properties.size(), UINT32_MAX);
        bool ok = members(i, node, slots, others);
        scratch.slots.resize(slots);
        scratch.others.resize(others);
        return ok;
    }

    bool members(uint32_t i, const Node *node, size_t slots, size_t others) {
        const bool needsOthers = node->needsOthers(), refusesOthers = node->additionalProperties && node->additionalProperties->never;
        uint64_t count = 0;
        for (uint32_t j = i + 1; t.at(j) != '}'; j = t.next(j + 2)) {
            if (node->propertyNames && !value(j, node->propertyNames)) {
                return fail(j, node, "propertyNames", std::string(decode(t, j, decoded)));
            }
            std::string_view name = decode(t, j, decoded);
            steps -= 1 + (name.size() >> 6);
            int k = node->find(name);
            bool other = k < 0;
            if (k >= 0) {
                uint32_t &slot = scratch.slots[slots + k];
                /* a name that is only required is not in properties: another member all the same */
                other = !node->properties[k].schema;
                count += slot == UINT32_MAX && !other;
                slot = j + 2;
            }
            if (other) {
                if (refusesOthers) return fail(i, node, "additionalProperties", std::string(name));
                if (needsOthers) scratch.others.push_back(j);
            }
        }
        size_t kept = dedupe(others);
        count += kept;
        if (count > node->maxProperties) return fail(i, node, "maxProperties", "", (double) node->maxProperties);
        if (count < node->minProperties) return fail(i, node, "minProperties", "", (double) node->minProperties);
        for (uint32_t k : node->required) {
            if (scratch.slots[slots + k] == UINT32_MAX) return fail(i, node, "required", node->properties[k].name);
        }
        for (size_t k = 0; k < node->properties.size(); k++) {
            uint32_t at = scratch.slots[slots + k];
            if (at != UINT32_MAX && node->properties[k].schema && !value(at, node->properties[k].schema)) return false;
        }
        if (node->additionalProperties && !refusesOthers) {
            for (size_t k = others; k < others + kept; k++) {
                if (!value(scratch.others[k] + 2, node->additionalProperties)) return false;
            }
        }
        return true;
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
            size_t count = 0;
            for (uint32_t j = i + 1; t.at(j) != ']'; j = t.next(j)) {
                if (count >= k.items.size() || !equals(j, k.items[count++])) return false;
            }
            return count == k.items.size();
        }
        case '{': {
            if (k.type != OBJECT_TYPE) return false;
            /* every key of the value is a key of the constant, and the last member of each key of the constant equals
             * its value: then the keys are the same */
            std::vector<uint32_t> last(k.items.size(), UINT32_MAX);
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

/* Sets a property without calling a setter */
static void setData(Isolate *isolate, Local<Object> object, const char *name, Local<Value> value) {
    (void) object->CreateDataProperty(isolate->GetCurrentContext(), String::NewFromUtf8(isolate, name).ToLocalChecked(), value).IsJust();
}

/* As JavaScript writes the number */
static std::string jsNumber(Isolate *isolate, double d) {
    String::Utf8Value s(isolate, Number::New(isolate, d));
    return std::string(*s, s.length());
}

/* A failure as Ajv reports one: { instancePath, schemaPath, keyword, params, message } */
static Local<Object> errorObject(Isolate *isolate, const Text &t, const Failure &f) {
    Local<Object> params = Object::New(isolate);
    std::string keyword = f.keyword, message, limit = jsNumber(isolate, f.limit);
    if (keyword == "type") {
        setData(isolate, params, "type", v8String(isolate, f.node->typeNames));
        message = "must be " + f.node->typeNames;
    } else if (keyword == "required") {
        setData(isolate, params, "missingProperty", v8String(isolate, f.name));
        message = "must have required property '" + f.name + "'";
    } else if (keyword == "additionalProperties") {
        setData(isolate, params, "additionalProperty", v8String(isolate, f.name));
        message = "must NOT have additional properties";
    } else if (keyword == "propertyNames") {
        setData(isolate, params, "propertyName", v8String(isolate, f.name));
        message = "property name must be valid";
    } else if (keyword == "maximum" || keyword == "minimum" || keyword == "exclusiveMaximum" || keyword == "exclusiveMinimum") {
        setData(isolate, params, "comparison", v8String(isolate, f.name));
        setData(isolate, params, "limit", Number::New(isolate, f.limit));
        message = "must be " + f.name + " " + limit;
    } else if (keyword == "multipleOf") {
        setData(isolate, params, "multipleOf", Number::New(isolate, f.limit));
        message = "must be multiple of " + limit;
    } else if (keyword == "maxLength" || keyword == "minLength" || keyword == "maxItems" || keyword == "minItems" || keyword == "maxProperties" ||
               keyword == "minProperties" || keyword == "items") {
        setData(isolate, params, "limit", Number::New(isolate, f.limit));
        const char *what = keyword.find("Length") != std::string::npos ? " characters" : keyword.find("Properties") != std::string::npos ? " properties" : " items";
        message = std::string(keyword.compare(0, 3, "min") ? "must NOT have more than " : "must NOT have fewer than ") + limit + what;
    } else if (keyword == "enum") {
        message = "must be equal to one of the allowed values";
    } else if (keyword == "const") {
        message = "must be equal to constant";
    } else if (keyword == "anyOf") {
        message = "must match a schema in anyOf";
    } else if (keyword == "oneOf") {
        message = "must match exactly one schema in oneOf";
    } else if (keyword == "not") {
        message = "must NOT be valid";
    } else if (keyword == "if") {
        setData(isolate, params, "failingKeyword", v8String(isolate, f.name));
        message = "must match \"" + f.name + "\" schema";
    } else if (keyword == "false schema") {
        message = "boolean schema is false";
    } else if (keyword == "maxDepth") {
        message = "must NOT be nested deeper than " + std::to_string(MAX_DEPTH) + " validated values";
    } else {
        message = "must NOT take more steps to validate than its length allows";
    }
    Local<Object> error = Object::New(isolate);
    setData(isolate, error, "instancePath", v8String(isolate, instancePath(t, f.at)));
    setData(isolate, error, "schemaPath", v8String(isolate, f.node->path + (keyword == "false schema" ? "" : "/" + keyword)));
    setData(isolate, error, "keyword", v8String(isolate, keyword));
    setData(isolate, error, "params", params);
    setData(isolate, error, "message", v8String(isolate, message));
    return error;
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
 * in its errors */
static void validateBySchema(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Schema *schema = (Schema *) args.Data().As<External>()->Value();
    Scratch &scratch = threadState->scratch;
    const uint8_t *buf;
    size_t len;
    if (!bytesOf(isolate, args[0], scratch.copy, buf, len)) return;
    Text t;
    Local<Object> error;
    if (!scratch.structure(buf, len, t)) {
        error = syntaxErrorObject(isolate);
    } else {
        Validation validation(t, scratch);
        if (!validation.value(0, schema->root) || validation.stopped) error = errorObject(isolate, t, validation.failure);
    }
    scratch.release();
    if (!error.IsEmpty() || schema->hasErrors) {
        Local<Value> errors = Null(isolate);
        if (!error.IsEmpty()) {
            Local<Value> list[] = {error};
            errors = Array::New(isolate, list, 1);
        }
        setData(isolate, schema->function.Get(isolate), "errors", errors);
        schema->hasErrors = !error.IsEmpty();
    }
    args.GetReturnValue().Set(error.IsEmpty());
}

/* json.compile(schema): the schema compiled, into a function that validates JSON texts by it */
static void compile(const FunctionCallbackInfo<Value> &args) {
    Isolate *isolate = args.GetIsolate();
    Local<Context> context = isolate->GetCurrentContext();
    if (!args[0]->IsObject() && !args[0]->IsBoolean()) {
        isolate->ThrowException(Exception::TypeError(String::NewFromUtf8Literal(isolate, "A schema is an object or a boolean.")));
        return;
    }
    Local<String> json;
    if (!JSON::Stringify(context, args[0]).ToLocal(&json)) return;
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
    std::unique_ptr<Schema> schema = std::make_unique<Schema>();
    Compiler compiler(t, schema->nodes);
    schema->root = compiler.compile(0, "#");
    bool ok = schema->root && compiler.acyclic();
    scratch.release();
    if (!ok) {
        isolate->ThrowException(Exception::Error(v8String(isolate, compiler.error)));
        return;
    }
    Local<Function> function;
    if (!Function::New(context, validateBySchema, External::New(isolate, schema.get()), 1, ConstructorBehavior::kThrow).ToLocal(&function)) return;
    function->SetName(String::NewFromUtf8Literal(isolate, "validate"));
    setData(isolate, function, "errors", Null(isolate));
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
    size_t start = t.idx[i], end = t.at(i) == '"' ? t.close[i] : t.idx[t.close[i]] + 1;
    Local<String> text;
    if (end - start > (size_t) String::kMaxLength || !String::NewFromUtf8(isolate, (const char *) t.buf + start, NewStringType::kNormal, (int) (end - start)).ToLocal(&text)) {
        isolate->ThrowException(Exception::RangeError(String::NewFromUtf8Literal(isolate, "Invalid string length")));
        return {};
    }
    return JSON::Parse(isolate->GetCurrentContext(), text);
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

static void cleanup(void *) {
    for (Schema *schema : threadState->schemas) delete schema;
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
    return json;
}

}

#if defined(__GNUC__) && !defined(_WIN32)
#pragma GCC visibility pop
#endif

#endif
