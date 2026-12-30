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

#ifndef ADDON_MULTIPART_PARSER_H
#define ADDON_MULTIPART_PARSER_H

/* multipart/form-data parsed in the pieces it arrives in: src/express/lib/multipart-parser.js in C++, which has the
 * reasons for what is odd here. A change to one is a change to both; tests/express/multipart.js compares them. Nothing
 * of V8 in here: FormReader.h has what JavaScript sees.
 *
 * The parser calls a Handler:
 *   field(name, value, truncated)                  a text field
 *   fileBegin(name, filename, encoding, type)      a file; the last two as Latin-1
 *   fileData(data, length, isCut)                  a piece of it, valid during the call; isCut: the rest is left out
 *   fileLimit()                                    right after that: there is too much of it
 *   fileEnd(), or fileFail() when its end does not come
 *   limit(Limit)                                   there are too many parts, files or fields
 *   malformedHeader()                              of a part; the parser goes on */

#include <algorithm>
#include <bit>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>

#ifdef __AVX2__
#include <immintrin.h>
#endif

namespace Multipart {

/* What a text is in, as in multipart-native.js: UNKNOWN for a charset that busboy has no name for. A Handler gets the first
 * three only */
enum Encoding { LATIN1, UTF8, UTF16LE, BASE64, UNKNOWN };

enum Limit { PART_COUNT, FILE_COUNT, FIELD_COUNT };

/* Why a form is not complete */
enum EndError { COMPLETE, UNEXPECTED_END, UNEXPECTED_END_OF_FILE, MALFORMED_HEADER };

/* A name or a value, or undefined */
struct Text {
    std::string_view bytes;
    Encoding encoding = LATIN1;
    bool isDefined = false;
};

struct Options {
    static constexpr int64_t NO_LIMIT = INT64_MAX;
    /* The size at which a field is cut and a file has too much, and the counts at which there are too many */
    int64_t fieldSize = NO_LIMIT, fileSize = NO_LIMIT, files = NO_LIMIT, fields = NO_LIMIT, parts = NO_LIMIT;
    Encoding charset = UTF8;
    Encoding parameterEncoding = LATIN1;
    bool preservePath = false;
};

/* What a byte may be part of */
enum : uint8_t { TOKEN = 1, TEXT = 2, QUOTED = 4, CHARSET = 8, EXTENDED = 16, HEX = 32 };

struct Classes {
    uint8_t of[256] = {};

    constexpr Classes() {
        for (int c = 0; c < 256; c++) {
            bool isDigit = c >= '0' && c <= '9';
            bool isLetter = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
            bool isVisible = c >= 0x20 && c != 0x7f;
            of[c] |= isDigit || isLetter || isOneOf(c, "!#$%&'*+-.^_`|~") ? TOKEN : 0;
            of[c] |= isVisible || c == '\t' ? TEXT : 0;
            of[c] |= (isVisible || c == '\t') && c != '"' && c != '\\' ? QUOTED : 0;
            of[c] |= isDigit || isLetter || isOneOf(c, "!#$%&+-^_`{}~") ? CHARSET : 0;
            of[c] |= isDigit || isLetter || isOneOf(c, "!#$&+-.^_`|~") ? EXTENDED : 0;
            of[c] |= isDigit || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f') ? HEX : 0;
        }
    }

    static constexpr bool isOneOf(int c, const char *list) {
        for (; *list; list++) {
            if (*list == c) {
                return true;
            }
        }
        return false;
    }
};

inline constexpr Classes CLASSES;

static inline bool is(char c, uint8_t classes) {
    return CLASSES.of[(unsigned char) c] & classes;
}

/* toLowerCase() of JavaScript, for Latin-1 */
static inline std::string lowerCase(std::string_view text) {
    std::string lower(text);
    for (char &c : lower) {
        unsigned char u = (unsigned char) c;
        if ((u >= 'A' && u <= 'Z') || (u >= 0xc0 && u <= 0xde && u != 0xd7)) {
            c = (char) (u | 0x20);
        }
    }
    return lower;
}

/* name: in lower case */
static inline bool isSame(std::string_view text, std::string_view name) {
    if (text.length() != name.length()) {
        return false;
    }
    for (size_t i = 0; i < text.length(); i++) {
        char c = text[i];
        if ((c >= 'A' && c <= 'Z' ? c | 0x20 : c) != name[i]) {
            return false;
        }
    }
    return true;
}

static inline Encoding encodingOf(std::string_view charset) {
    static constexpr struct { std::string_view name; Encoding encoding; } NAMES[] = {
        {"utf-8", UTF8}, {"utf8", UTF8}, {"latin1", LATIN1}, {"ascii", LATIN1}, {"us-ascii", LATIN1}, {"iso-8859-1", LATIN1},
        {"iso8859-1", LATIN1}, {"iso88591", LATIN1}, {"iso_8859-1", LATIN1}, {"windows-1252", LATIN1}, {"iso_8859-1:1987", LATIN1},
        {"cp1252", LATIN1}, {"x-cp1252", LATIN1}, {"utf16le", UTF16LE}, {"utf-16le", UTF16LE}, {"ucs2", UTF16LE}, {"ucs-2", UTF16LE},
        {"base64", BASE64}
    };
    for (auto &known : NAMES) {
        if (isSame(charset, known.name)) {
            return known.encoding;
        }
    }
    return UNKNOWN;
}

/* ---- header values ---- */

static inline size_t skip(std::string_view text, size_t at, uint8_t classes) {
    while (at < text.length() && is(text[at], classes)) {
        at++;
    }
    return at;
}

static inline size_t skipBlanks(std::string_view text, size_t at) {
    while (at < text.length() && (text[at] == ' ' || text[at] == '\t')) {
        at++;
    }
    return at;
}

/* One parameter of a header value */
struct Parameter {
    std::string_view name;
    std::string value;
    /* name*=charset'language'value: the name is without the asterisk, the value without percent-escapes */
    bool isExtended;
    std::string_view charset;
};

/* Calls each(parameter) for the parameters of a header value from `at` on. False where they are malformed, or each() is */
template <class Each>
static bool readParameters(std::string_view text, size_t at, bool extended, Each &&each) {
    Parameter parameter;
    while ((at = skipBlanks(text, at)) < text.length()) {
        if (text[at] != ';') {
            return false;
        }
        size_t name = skipBlanks(text, at + 1);
        at = skip(text, name, TOKEN);
        if (at == text.length() || text[at] != '=') {
            return false;
        }
        parameter.name = text.substr(name, at++ - name);
        parameter.value.clear();
        parameter.isExtended = extended && parameter.name.ends_with('*');
        if (parameter.isExtended) {
            parameter.name.remove_suffix(1);
            size_t charsetEnd = skip(text, at, CHARSET);
            if (charsetEnd == text.length() || text[charsetEnd] != '\'') {
                return false;
            }
            size_t languageEnd = text.find('\'', charsetEnd + 1);
            if (languageEnd == std::string_view::npos || languageEnd + 1 == text.length()) {
                return false;
            }
            parameter.charset = text.substr(at, charsetEnd - at);
            for (at = languageEnd + 1; at < text.length(); ) {
                if (is(text[at], EXTENDED)) {
                    parameter.value += text[at++];
                } else if (text[at] == '%' && at + 2 < text.length() && is(text[at + 1], HEX) && is(text[at + 2], HEX)) {
                    auto digit = [](char c) { return c <= '9' ? c - '0' : (c | 0x20) - 'a' + 10; };
                    parameter.value += (char) (digit(text[at + 1]) << 4 | digit(text[at + 2]));
                    at += 3;
                } else {
                    break;
                }
            }
        } else if (at < text.length() && text[at] == '"') {
            /* Up to the next backslash, in one piece */
            size_t from = ++at;
            for (; ; at++) {
                if (at == text.length()) {
                    return false;
                }
                if (text[at] == '"') {
                    parameter.value += text.substr(from, at - from);
                    at++;
                    break;
                }
                if (text[at] == '\\') {
                    if (at + 1 < text.length() && (text[at + 1] == '"' || text[at + 1] == '\\')) {
                        parameter.value += text.substr(from, at - from);
                        from = ++at;
                    }
                } else if (!is(text[at], QUOTED)) {
                    return false;
                }
            }
        } else {
            size_t end = skip(text, at, TOKEN);
            if (end == at) {
                return false;
            }
            parameter.value = text.substr(at, end - at);
            at = end;
        }
        if (!each(parameter)) {
            return false;
        }
    }
    return true;
}

/* A Content-Type: where the media type ends, and the first parameter of the name wanted (in lower case). False when it is
 * malformed */
static inline bool parseContentType(std::string_view text, std::string_view wanted, size_t &typeEnd, std::string &value, bool &hasValue) {
    size_t slash = skip(text, 0, TOKEN);
    if (slash == 0 || slash == text.length() || text[slash] != '/') {
        return false;
    }
    typeEnd = skip(text, slash + 1, TOKEN);
    hasValue = false;
    return typeEnd != slash + 1 && readParameters(text, typeEnd, false, [&](Parameter &parameter) {
        if (!hasValue && isSame(parameter.name, wanted)) {
            hasValue = true;
            value = parameter.value;
        }
        return true;
    });
}

/* A text as busboy decodes it, in LATIN1, UTF8 or UTF16LE then. False when its charset is not known */
static inline bool decode(std::string &text, Encoding &encoding) {
    if (text.empty()) {
        encoding = LATIN1;
        return true;
    }
    if (encoding == UTF16LE) {
        text.resize(text.length() & ~(size_t) 1);
    } else if (encoding == BASE64) {
        static constexpr char DIGITS[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        std::string encoded;
        for (size_t i = 0; i < text.length(); i += 3) {
            size_t count = std::min<size_t>(3, text.length() - i);
            uint32_t group = 0;
            for (size_t j = 0; j < 3; j++) {
                group = group << 8 | (j < count ? (unsigned char) text[i + j] : 0);
            }
            for (size_t j = 0; j < 4; j++) {
                encoded += j <= count ? DIGITS[group >> (18 - 6 * j) & 63] : '=';
            }
        }
        text = std::move(encoded);
        encoding = LATIN1;
    }
    return encoding != UNKNOWN;
}

/* The last part of a path, empty for "." and ".." */
static inline std::string_view basename(std::string_view path, Encoding encoding) {
    size_t width = encoding == UTF16LE ? 2 : 1;
    auto isUnit = [&](size_t at, char c) {
        return path[at] == c && (width == 1 || path[at + 1] == 0);
    };
    size_t from = path.length();
    while (from > 0 && !isUnit(from - width, '/') && !isUnit(from - width, '\\')) {
        from -= width;
    }
    path.remove_prefix(from);
    size_t units = path.length() / width;
    if ((units == 1 && isUnit(0, '.')) || (units == 2 && isUnit(0, '.') && isUnit(width, '.'))) {
        return {};
    }
    return path;
}

/* ---- the parser ---- */

template <class Handler>
class Parser {
    static constexpr size_t NOT_FOUND = (size_t) -1;
    static constexpr size_t MAX_HEADER_BYTES = 16 * 1024;
    static constexpr int MAX_HEADER_PAIRS = 2000;

    /* What follows a boundary */
    enum After : uint8_t { OTHER, BOUNDARY, ONE_DASH, ONE_CR };
    /* Where in the header of a part it is */
    enum HeaderState : uint8_t { HEADER_NONE, NAME_START, IN_NAME, VALUE_START, IN_VALUE, VALUE_CR, LINE_END, LAST_CR };

    Handler &handler;
    const Options options;
    /* CR LF -- boundary */
    const std::string delimiter;
    /* How much of a delimiter the last piece ended with */
    size_t held = 2;
    bool ended = false;
    After after = OTHER;

    HeaderState headerState = HEADER_NONE;
    size_t headerBytes = 0;
    /* What came of a header in earlier pieces */
    std::string headerText;

    int64_t parts = -1;
    int64_t files = 0;
    int64_t fields = 0;
    bool filesTold = false;
    bool fieldsTold = false;

    /* Of the part being read */
    bool inFile = false;
    bool inField = false;
    bool truncated = false;
    bool skipping = false;
    int64_t fileSize = 0;
    int64_t fieldSize = 0;
    Encoding partCharset;
    std::string name;
    Encoding nameEncoding = LATIN1;
    std::string filename;
    /* The value of the field: what came in this piece, when that is one part of it, else a copy of all */
    std::string_view valueHere;
    std::string valueBefore;

public:
    /* boundary: the parameter of the Content-Type of the request */
    Parser(Handler &handler, const Options &options, std::string_view boundary)
        : handler(handler), options(options), delimiter(std::move(std::string("\r\n--").append(boundary))), partCharset(options.charset) {}

    /* The next piece of the body */
    void write(const char *data, size_t length) {
        if (ended || length == 0) {
            return;
        }
        size_t from = 0;
        if (held != 0) {
            size_t count = std::min(delimiter.length() - held, length);
            if (memcmp(data, delimiter.data() + held, count) == 0) {
                held += count;
                if (held != delimiter.length()) {
                    return;
                }
                held = 0;
                boundary();
                from = count;
            } else {
                release();
            }
        }
        for (size_t at; (at = find(data, from, length)) != NOT_FOUND; from = at + delimiter.length()) {
            content(data + from, data + at, true);
        }
        /* The rest may end with the beginning of one */
        size_t end = length;
        size_t first = std::max(from, length + 1 > delimiter.length() ? length + 1 - delimiter.length() : 0);
        size_t last = length;
        while (last > first && data[last - 1] != '\r') {
            last--;
        }
        if (last > first && memcmp(data + last - 1, delimiter.data(), length - last + 1) == 0) {
            held = length - last + 1;
            end = last - 1;
        }
        if (from < end) {
            content(data + from, data + end, false);
        }
        keepValue();
    }

    /* No more pieces come. The file that is being read fails when the form is not complete */
    EndError end() {
        if (!ended && held != 0) {
            release();
            keepValue();
        }
        EndError error = !ended ? UNEXPECTED_END : inFile ? UNEXPECTED_END_OF_FILE : headerState != HEADER_NONE ? MALFORMED_HEADER : COMPLETE;
        destroy();
        return error;
    }

    /* The body stopped coming, or all of it came. What this kept of it goes at once: who has this object may have it for long */
    void destroy() {
        ended = true;
        headerState = HEADER_NONE;
        std::string().swap(headerText);
        std::string().swap(valueBefore);
        if (inFile) {
            inFile = false;
            handler.fileFail();
        }
    }

private:
    /* The first delimiter in the data, from `from` on */
    size_t find(const char *data, size_t from, size_t length) {
        const size_t width = delimiter.length();
        if (length - from < width) {
            return NOT_FOUND;
        }
        const size_t last = length - width;
#ifdef __AVX2__
        /* Where both its first and its last byte are, 32 places at a time */
        const __m256i firstByte = _mm256_set1_epi8('\r');
        const __m256i lastByte = _mm256_set1_epi8(delimiter.back());
        /* Skip entire runs of file data with one mask extraction. On a
         * candidate, retain the original ordered comparison and suffix logic. */
        while (from + 127 <= last) {
            auto candidates = [&](size_t offset) {
                return _mm256_and_si256(
                    _mm256_cmpeq_epi8(firstByte, _mm256_loadu_si256((const __m256i *) (data + offset))),
                    _mm256_cmpeq_epi8(lastByte, _mm256_loadu_si256((const __m256i *) (data + offset + width - 1))));
            };
            const auto low = _mm256_or_si256(candidates(from), candidates(from + 32));
            const auto high = _mm256_or_si256(candidates(from + 64), candidates(from + 96));
            if (_mm256_movemask_epi8(_mm256_or_si256(low, high))) break;
            from += 128;
        }
        for (; from + 31 <= last; from += 32) {
            __m256i firsts = _mm256_cmpeq_epi8(firstByte, _mm256_loadu_si256((const __m256i *) (data + from)));
            __m256i lasts = _mm256_cmpeq_epi8(lastByte, _mm256_loadu_si256((const __m256i *) (data + from + width - 1)));
            for (uint32_t both = (uint32_t) _mm256_movemask_epi8(_mm256_and_si256(firsts, lasts)); both != 0; both &= both - 1) {
                size_t at = from + (size_t) std::countr_zero(both);
                if (memcmp(data + at, delimiter.data(), width) == 0) {
                    return at;
                }
            }
        }
#endif
        while (from <= last) {
            const char *found = (const char *) memchr(data + from, '\r', last - from + 1);
            if (!found) {
                break;
            }
            from = (size_t) (found - data);
            if (memcmp(found, delimiter.data(), width) == 0) {
                return from;
            }
            from++;
        }
        return NOT_FOUND;
    }

    /* What was held back was content */
    void release() {
        size_t length = held;
        held = 0;
        content(delimiter.data(), delimiter.data() + length, false);
        keepValue();
    }

    /* The piece goes: what it has of a value is copied */
    void keepValue() {
        if (!valueHere.empty()) {
            valueBefore.append(valueHere);
            valueHere = {};
        }
    }

    /* What came between two boundaries, or a piece of it; delimited: a boundary follows */
    void content(const char *data, const char *end, bool delimited) {
        if (data < end && headerState != HEADER_NONE) {
            data = header(data, end);
        }
        if (data < end && after != OTHER) {
            bool isEmpty = false;
            if (after == BOUNDARY) {
                after = *data == '-' ? ONE_DASH : *data == '\r' ? ONE_CR : OTHER;
                /* (a boundary right behind that byte is not seen) */
                if (after != OTHER && ++data == end) {
                    return;
                }
            }
            if (after == ONE_DASH) {
                after = OTHER;
                if (*data == '-') {
                    ended = true;
                    return;
                }
                partContent("-", 1);
            } else if (after == ONE_CR) {
                after = OTHER;
                if (*data == '\n') {
                    data++;
                    if (parts >= options.parts) {
                        isEmpty = true;
                    } else {
                        headerState = NAME_START;
                        if (data < end) {
                            data = header(data, end);
                        }
                    }
                } else {
                    partContent("\r", 1);
                }
            }
            if (isEmpty) {
                data = end;
            }
        }
        if (data < end) {
            partContent(data, (size_t) (end - data));
        }
        if (delimited) {
            boundary();
        }
    }

    void partContent(const char *data, size_t length) {
        if (skipping) {
            return;
        }
        if (inFile) {
            length = (size_t) std::min<int64_t>((int64_t) length, options.fileSize - fileSize);
            fileSize += (int64_t) length;
            skipping = fileSize == options.fileSize;
            if (length != 0) {
                handler.fileData(data, length, skipping);
            }
            if (skipping) {
                handler.fileLimit();
            }
        } else if (inField) {
            length = (size_t) std::min<int64_t>((int64_t) length, options.fieldSize - fieldSize);
            /* (the two "put back" above are not of the piece, but nor do they stay) */
            if (valueHere.empty() && valueBefore.empty()) {
                valueHere = {data, length};
            } else {
                keepValue();
                valueBefore.append(data, length);
            }
            fieldSize += (int64_t) length;
            if (fieldSize == options.fieldSize) {
                skipping = truncated = true;
            }
        }
    }

    /* A boundary came: the part in front of it is complete */
    void boundary() {
        after = BOUNDARY;
        if (inFile) {
            inFile = false;
            handler.fileEnd();
        } else if (inField) {
            inField = false;
            bool isDefined = true;
            if (partCharset != UTF8 && partCharset != LATIN1) {
                keepValue();
                isDefined = decode(valueBefore, partCharset);
            }
            handler.field(nameOf(), {valueBefore.empty() ? valueHere : std::string_view(valueBefore), partCharset, isDefined}, truncated);
            valueHere = {};
            valueBefore.clear();
        }
        if (++parts == options.parts) {
            handler.limit(PART_COUNT);
        }
    }

    Text nameOf() {
        return {name, nameEncoding, !name.empty()};
    }

    /* Where the first character at or behind at is that is not of a value, or end */
    static const char *skipText(const char *at, const char *end) {
#ifdef __AVX2__
        const __m256i lastControl = _mm256_set1_epi8(31), tab = _mm256_set1_epi8('\t'), del = _mm256_set1_epi8(127);
        for (; end - at >= 32; at += 32) {
            __m256i text = _mm256_loadu_si256((const __m256i *) at);
            __m256i control = _mm256_andnot_si256(_mm256_cmpeq_epi8(text, tab), _mm256_cmpeq_epi8(_mm256_min_epu8(text, lastControl), text));
            if (unsigned int stop = (unsigned int) _mm256_movemask_epi8(_mm256_or_si256(control, _mm256_cmpeq_epi8(text, del)))) {
                return at + std::countr_zero(stop);
            }
        }
#endif
        while (at < end && is(*at, TEXT)) {
            at++;
        }
        return at;
    }

    /* Reads on in the header of a part. Returns where its content begins, or end */
    const char *header(const char *data, const char *end) {
        const char *at = data;
        HeaderState state = headerState;
        /* The limit counts the first byte of a value and of every line but the first twice */
        size_t bytes = headerBytes;
        bool valid = true;
        while (valid && at < end && state != HEADER_NONE) {
            char c = *at++;
            bytes++;
            switch (state) {
                case IN_NAME:
                    if (!is(c, TOKEN)) {
                        valid = c == ':';
                        state = VALUE_START;
                    } else {
                        for (; at < end && is(*at, TOKEN); at++) {
                            bytes++;
                        }
                    }
                    break;
                case NAME_START:
                    valid = is(c, TOKEN);
                    state = IN_NAME;
                    break;
                case VALUE_START:
                    if (c == ' ' || c == '\t') {
                        break;
                    }
                    bytes++;
                    state = IN_VALUE;
                    [[fallthrough]];
                case IN_VALUE:
                    if (!is(c, TEXT)) {
                        valid = c == '\r';
                        state = VALUE_CR;
                    } else {
                        const char *next = skipText(at, end);
                        bytes += (size_t) (next - at);
                        at = next;
                    }
                    break;
                case VALUE_CR:
                    valid = c == '\n';
                    state = LINE_END;
                    break;
                case LINE_END:
                    if (c == '\r') {
                        state = LAST_CR;
                    } else {
                        bytes++;
                        state = c == ' ' || c == '\t' ? IN_VALUE : IN_NAME;
                        valid = state == IN_VALUE || is(c, TOKEN);
                    }
                    break;
                case LAST_CR:
                    valid = c == '\n';
                    state = HEADER_NONE;
                    break;
                case HEADER_NONE:
                    break;
            }
        }
        if (!valid || bytes > MAX_HEADER_BYTES) {
            headerState = HEADER_NONE;
            headerText.clear();
            headerBytes = 0;
            handler.malformedHeader();
            return end;
        }
        headerState = state;
        if (state != HEADER_NONE) {
            headerText.append(data, at);
            headerBytes = bytes;
            /* (a boundary in the header, which the header goes on behind, is forgotten where a piece ends in a value) */
            if (state == IN_VALUE) {
                after = OTHER;
            }
        } else if (headerText.empty()) {
            headerBytes = 0;
            part({data, (size_t) (at - data)});
        } else {
            headerText.append(data, at);
            headerBytes = 0;
            std::string text = std::move(headerText);
            headerText.clear();
            part(text);
        }
        return at;
    }

    /* A header of which the first one counts; a value that goes on in further lines is put together in `folded` */
    struct Field {
        std::string_view value;
        std::string folded;
        bool isDefined = false;
    };

    /* A part begins: its header, with the empty line at the end, is complete and valid */
    void part(std::string_view text) {
        Field disposition, type, encoding;
        int pairs = 0;
        for (size_t at = 0; text[at] != '\r' && ++pairs < MAX_HEADER_PAIRS; ) {
            size_t colon = text.find(':', at);
            std::string_view key = text.substr(at, colon - at);
            Field *field = nullptr;
            if (isSame(key, "content-disposition")) {
                field = &disposition;
            } else if (isSame(key, "content-type")) {
                field = &type;
            } else if (isSame(key, "content-transfer-encoding")) {
                field = &encoding;
            }
            if (field && field->isDefined) {
                field = nullptr;
            }
            /* The value goes on in the lines that begin with a blank, without the line breaks and with the blank */
            size_t from = skipBlanks(text, colon + 1);
            for (bool isFirst = true; ; isFirst = false) {
                size_t lineEnd = text.find('\r', from);
                std::string_view line = text.substr(from, lineEnd - from);
                if (field && isFirst) {
                    field->value = line;
                } else if (field) {
                    if (field->folded.empty()) {
                        field->folded = field->value;
                    }
                    field->folded += line;
                    field->value = field->folded;
                }
                at = from = lineEnd + 2;
                if (text[at] != ' ' && text[at] != '\t') {
                    break;
                }
            }
            if (field) {
                field->isDefined = true;
            }
        }

        skipping = true;
        name.clear();
        truncated = false;
        partCharset = options.charset;
        bool hasFilename;
        if (!disposition.isDefined || !readDisposition(disposition.value, hasFilename)) {
            return;
        }

        std::string mediaType = "text/plain";
        size_t typeEnd;
        std::string charset;
        bool hasCharset;
        if (type.isDefined && parseContentType(type.value, "charset", typeEnd, charset, hasCharset)) {
            mediaType = lowerCase(type.value.substr(0, typeEnd));
            if (hasCharset) {
                partCharset = encodingOf(charset);
            }
        }

        if (hasFilename || mediaType == "application/octet-stream") {
            if (files == options.files) {
                if (!filesTold) {
                    filesTold = true;
                    handler.limit(FILE_COUNT);
                }
                return;
            }
            files++;
            if (inFile) {
                handler.fileFail();
            }
            skipping = false;
            fileSize = 0;
            inFile = true;
            std::string_view shown = filename;
            if (!options.preservePath) {
                shown = basename(filename, filenameEncoding);
            }
            handler.fileBegin(nameOf(), {shown, filenameEncoding, hasFilename}, encoding.isDefined ? lowerCase(encoding.value) : "7bit", mediaType);
        } else {
            if (fields == options.fields) {
                if (!fieldsTold) {
                    fieldsTold = true;
                    handler.limit(FIELD_COUNT);
                }
                return;
            }
            fields++;
            skipping = false;
            fieldSize = 0;
            inField = true;
            valueHere = {};
            valueBefore.clear();
        }
    }

    Encoding filenameEncoding = LATIN1;

    /* Reads the name of the part and its filename. False for a part to be skipped: it is not form-data, or malformed. The
     * first parameter of a name counts, and filename* before filename */
    bool readDisposition(std::string_view value, bool &hasFilename) {
        size_t typeEnd = skip(value, 0, TOKEN);
        if (!isSame(value.substr(0, typeEnd), "form-data")) {
            return false;
        }
        std::string read[3];
        Encoding encodings[3] = {LATIN1, LATIN1, LATIN1};
        bool isRead[3] = {};
        enum { NAME, FILENAME, EXTENDED_FILENAME };
        bool valid = readParameters(value, typeEnd, true, [&](Parameter &parameter) {
            Encoding encoding = parameter.isExtended ? encodingOf(parameter.charset) : options.parameterEncoding;
            if (!decode(parameter.value, encoding)) {
                return false;
            }
            int which = isSame(parameter.name, "filename") ? (parameter.isExtended ? EXTENDED_FILENAME : FILENAME)
                : isSame(parameter.name, "name") && !parameter.isExtended ? NAME : -1;
            if (which >= 0 && !isRead[which]) {
                isRead[which] = true;
                read[which].swap(parameter.value);
                encodings[which] = encoding;
            }
            return true;
        });
        if (!valid) {
            return false;
        }
        name.swap(read[NAME]);
        nameEncoding = encodings[NAME];
        int chosen = read[EXTENDED_FILENAME].empty() ? FILENAME : EXTENDED_FILENAME;
        filename.swap(read[chosen]);
        filenameEncoding = encodings[chosen];
        hasFilename = !filename.empty();
        return true;
    }
};

}

#endif
