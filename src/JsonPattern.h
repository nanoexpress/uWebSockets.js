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

#ifndef ADDON_JSON_PATTERN_H
#define ADDON_JSON_PATTERN_H

/* The regular expressions of a JSON Schema ("pattern", "patternProperties") and its formats, decided on the bytes of a
 * string. The verdict of a pattern is that of new RegExp(source, 'u').test(string).
 *
 * Nearly all the patterns of real schemas are regular in the strict sense: characters, classes, groups, alternatives
 * and repetitions, with anchors. Those become a table with a row per state and a column per kind of character: a
 * string is read once, a step per character whatever the pattern, and no JavaScript string is made of it. The others
 * (lookaround but for lookaheads at the start, backreferences, \b, \p{...}, a table past MAX_CELLS) are the engine's */

#include <algorithm>
#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace Json {

/* The code points of a set, as ranges in order that do not touch */
typedef std::vector<std::pair<uint32_t, uint32_t>> CharacterSet;

static constexpr uint32_t MAX_CODE_POINT = 0x10FFFF;

/* The code point at p of valid UTF-8, or of WTF-8, where a lone surrogate takes three bytes */
static inline uint32_t codePointAt(const uint8_t *&p) {
    uint32_t c = *p++;
    if (c < 0x80) return c;
    int more = c < 0xE0 ? 1 : c < 0xF0 ? 2 : 3;
    c &= 0x3F >> more;
    for (; more; more--) c = (c << 6) | (*p++ & 0x3F);
    return c;
}

/* A deterministic automaton over the characters of a string */
class Automaton {
    friend class PatternCompiler;

    /* the column of each ASCII character, and of the code points from each of these on */
    uint8_t ascii[128];
    std::vector<std::pair<uint32_t, uint8_t>> above;
    /* A row is named by its offset. It has the row that comes after a character of each column, and last the one that
     * comes after the end of the string. Row 0 is no match whatever follows, the row at width a match */
    std::vector<uint16_t> rows;
    uint32_t width = 0, first = 0;

    uint32_t columnAbove(uint32_t c) const {
        return std::prev(std::upper_bound(above.begin(), above.end(), std::pair<uint32_t, uint8_t>(c, UINT8_MAX)))->second;
    }

public:
    /* s is UTF-8 or WTF-8, never other bytes: codePointAt() and columnAbove() take that for granted */
    bool test(std::string_view s) const {
        const uint8_t *p = (const uint8_t *) s.data(), *end = p + s.size();
        uint32_t row = first;
        while (p < end) {
            uint32_t next = rows[row + (*p < 0x80 ? ascii[*p++] : columnAbove(codePointAt(p)))];
            if (next == row) {
                /* a loop of its own for the characters that lead back to the row: nothing in it waits for the row that
                 * was read, as each step of one loop over all the characters would */
                const uint16_t *cells = &rows[row];
                while (p < end && (next = cells[*p < 0x80 ? ascii[*p++] : columnAbove(codePointAt(p))]) == row) {
                }
            }
            row = next;
            if (row <= width) break;
        }
        return rows[row + width - 1] == width;
    }
};

/* Compiles a pattern that new RegExp(source, 'u') has accepted. What it does not know it leaves to the engine */
class PatternCompiler {
    static constexpr uint32_t MAX_REPEAT = 4096, MAX_NESTING = 100, MAX_STATES = 20000, MAX_CELLS = 65536;

    struct Term {
        enum : uint8_t { SET, SEQUENCE, ALTERNATIVES, REPEAT, START, END } kind;
        /* the index of the SET or of the term to REPEAT, and how often */
        uint32_t index = 0, min = 0, max = 0;
        std::vector<uint32_t> parts = {};
    };
    /* the pattern as a nondeterministic automaton: a SET goes to next after one character, a SPLIT to next and other
     * before any, START and END to next at that end of the string */
    struct State {
        enum : uint8_t { SET, SPLIT, START, END, MATCH } kind;
        uint32_t set, next, other;
    };

    const uint8_t *p, *end;
    std::vector<Term> terms;
    std::vector<State> states;
    std::map<CharacterSet, uint32_t> sets;
    /* something the engine has to do */
    bool unknown = false;
    uint32_t nesting = 0;

    /* for reach(): the states seen in this round */
    std::vector<uint32_t> seen, pending;
    uint32_t round = 0;
    /* what is left of the work that may be done: a unit is a state looked at, or as little */
    int64_t work;

public:
    /* What one pattern may take, some milliseconds: those of real schemas took up to 3% of it, the costliest format 13% */
    static constexpr int64_t MAX_WORK = 1000000;

    /* A lookahead at the start is a pattern of its own, that has to match, or not to, where the rest does */
    struct Part {
        Automaton automaton;
        bool matches;
    };

    PatternCompiler(std::string_view source) : p((const uint8_t *) source.data()), end(p + source.size()) {}

    /* Empty when the pattern is one for the engine. What it takes is taken off room */
    std::vector<Part> compile(int64_t &room) {
        const int64_t most = work = std::min(room, MAX_WORK);
        std::vector<Part> parts;
        auto add = [&](uint32_t term, bool matches) {
            parts.push_back({{}, matches});
            unknown = unknown || !determine(term, parts.back().automaton);
            terms.clear();
            sets.clear();
        };
        if (end - p >= 4 && p[0] == '^' && p[1] == '(' && p[2] == '?' && (p[3] == '=' || p[3] == '!')) {
            p++;
            while (end - p >= 3 && p[0] == '(' && p[1] == '?' && (p[2] == '=' || p[2] == '!')) {
                bool matches = p[2] == '=';
                p += 3;
                add(anchored(disjunction()), matches);
                p++;
            }
            add(anchored(sequence()), true);
        } else {
            add(disjunction(), true);
        }
        room -= most - std::max<int64_t>(work, 0);
        /* after a lookahead, alternatives that it does not guard */
        if (unknown || p != end) parts.clear();
        return parts;
    }

private:
    uint32_t add(Term term) {
        terms.push_back(std::move(term));
        return (uint32_t) terms.size() - 1;
    }

    uint32_t anchored(uint32_t term) {
        uint32_t start = add({Term::START});
        return add({.kind = Term::SEQUENCE, .parts = {start, term}});
    }

    uint32_t set(CharacterSet ranges) {
        std::sort(ranges.begin(), ranges.end());
        size_t n = 0;
        for (auto r : ranges) {
            if (n && r.first <= ranges[n - 1].second + 1) ranges[n - 1].second = std::max(ranges[n - 1].second, r.second);
            else ranges[n++] = r;
        }
        ranges.resize(n);
        const uint32_t next = (uint32_t) sets.size();
        return add({Term::SET, sets.try_emplace(std::move(ranges), next).first->second});
    }

    static CharacterSet complement(CharacterSet ranges) {
        std::sort(ranges.begin(), ranges.end());
        CharacterSet out;
        uint32_t from = 0;
        for (auto &r : ranges) {
            if (r.first > from) out.push_back({from, r.first - 1});
            from = std::max(from, r.second + 1);
        }
        if (from <= MAX_CODE_POINT) out.push_back({from, MAX_CODE_POINT});
        return out;
    }

    uint32_t disjunction() {
        Term term = {Term::ALTERNATIVES};
        if (++nesting > MAX_NESTING) unknown = true;
        do {
            term.parts.push_back(sequence());
        } while (!unknown && p < end && *p == '|' && p++);
        nesting--;
        return term.parts.size() == 1 ? term.parts[0] : add(std::move(term));
    }

    uint32_t sequence() {
        Term term = {Term::SEQUENCE};
        while (!unknown && p < end && *p != '|' && *p != ')') {
            term.parts.push_back(quantified(atom()));
        }
        return add(std::move(term));
    }

    uint32_t quantified(uint32_t part) {
        Term term = {Term::REPEAT, part};
        if (p == end) return part;
        if (*p == '*') {
            term.max = UINT32_MAX;
        } else if (*p == '+') {
            term.min = 1;
            term.max = UINT32_MAX;
        } else if (*p == '?') {
            term.max = 1;
        } else if (*p == '{') {
            p++;
            term.min = term.max = number();
            if (*p == ',') {
                p++;
                term.max = *p == '}' ? UINT32_MAX : number();
            }
        } else {
            return part;
        }
        p++;
        /* whether it takes few or many makes no difference to whether there is a match */
        if (p < end && *p == '?') p++;
        if (term.min > MAX_REPEAT || (term.max > MAX_REPEAT && term.max != UINT32_MAX)) unknown = true;
        return add(term);
    }

    uint32_t number() {
        uint64_t n = 0;
        for (; p < end && *p >= '0' && *p <= '9'; p++) n = std::min<uint64_t>(n * 10 + (*p - '0'), UINT32_MAX - 1);
        return (uint32_t) n;
    }

    uint32_t atom() {
        switch (*p) {
        case '^': p++; return add({Term::START});
        case '$': p++; return add({Term::END});
        case '.': p++; return set(complement({{'\n', '\n'}, {'\r', '\r'}, {0x2028, 0x2029}}));
        case '[': return characterClass();
        case '(': {
            p++;
            if (*p == '?') {
                if (p[1] == '<' && p[2] != '=' && p[2] != '!') {
                    while (*p != '>') p++;
                } else if (p[1] != ':') {
                    unknown = true;
                    return 0;
                } else {
                    p++;
                }
                p++;
            }
            uint32_t group = disjunction();
            if (!unknown) p++;
            return group;
        }
        default: {
            CharacterSet ranges;
            uint32_t c = character(false, ranges);
            if (ranges.empty()) ranges.push_back({c, c});
            return set(std::move(ranges));
        }
        }
    }

    uint32_t characterClass() {
        CharacterSet ranges;
        bool negated = *++p == '^';
        p += negated;
        while (!unknown && *p != ']') {
            const size_t before = ranges.size();
            uint32_t from = character(true, ranges), to = from;
            /* a class such as \d */
            if (ranges.size() != before) continue;
            if (p[0] == '-' && p[1] != ']') {
                p++;
                to = character(true, ranges);
            }
            ranges.push_back({from, to});
        }
        p++;
        return set(negated ? complement(std::move(ranges)) : std::move(ranges));
    }

    uint32_t hex(int digits) {
        uint32_t value = 0;
        for (; digits-- > 0; p++) value = value * 16 + (*p <= '9' ? *p - '0' : (*p | 0x20) - 'a' + 10);
        return value;
    }

    /* The character at p, or the one an escape stands for. An escape that stands for several adds them to ranges */
    uint32_t character(bool inClass, CharacterSet &ranges) {
        if (*p != '\\') return codePointAt(p);
        p++;
        uint8_t c = *p++;
        CharacterSet several;
        switch (c) {
        case 't': return '\t';
        case 'n': return '\n';
        case 'v': return '\v';
        case 'f': return '\f';
        case 'r': return '\r';
        case '0': return 0;
        case 'c': return *p++ & 0x1F;
        case 'x': return hex(2);
        case 'u': {
            if (*p == '{') {
                uint32_t value = 0;
                for (p++; *p != '}';) value = value * 16 + hex(1);
                p++;
                return value;
            }
            uint32_t unit = hex(4);
            if (unit >= 0xD800 && unit <= 0xDBFF && end - p >= 6 && p[0] == '\\' && p[1] == 'u' && p[2] != '{') {
                p += 2;
                uint32_t low = hex(4);
                if (low >= 0xDC00 && low <= 0xDFFF) return 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00);
                p -= 6;
            }
            return unit;
        }
        case 'd': case 'D':
            several = {{'0', '9'}};
            break;
        case 'w': case 'W':
            several = {{'0', '9'}, {'A', 'Z'}, {'_', '_'}, {'a', 'z'}};
            break;
        case 's': case 'S':
            several = {{0x09, 0x0D}, {0x20, 0x20}, {0xA0, 0xA0}, {0x1680, 0x1680}, {0x2000, 0x200A}, {0x2028, 0x2029}, {0x202F, 0x202F}, {0x205F, 0x205F}, {0x3000, 0x3000}, {0xFEFF, 0xFEFF}};
            break;
        case 'b':
            if (inClass) return '\b';
            unknown = true;
            return 0;
        case 'B': case 'k': case 'p': case 'P': case '1': case '2': case '3': case '4': case '5': case '6': case '7': case '8': case '9':
            unknown = true;
            return 0;
        /* a character of the syntax */
        default: return c;
        }
        if (c < 'a') several = complement(std::move(several));
        ranges.insert(ranges.end(), several.begin(), several.end());
        return 0;
    }

    uint32_t state(State s) {
        if (states.size() >= MAX_STATES) unknown = true;
        else states.push_back(s);
        return (uint32_t) states.size() - 1;
    }

    /* The state from which the term, then next, matches */
    uint32_t build(uint32_t index, uint32_t next) {
        const Term &term = terms[index];
        if (--work < 0) unknown = true;
        switch (term.kind) {
        case Term::SET: return state({State::SET, term.index, next, 0});
        case Term::START: return state({State::START, 0, next, 0});
        case Term::END: return state({State::END, 0, next, 0});
        case Term::SEQUENCE:
            for (size_t k = term.parts.size(); k-- && !unknown;) next = build(term.parts[k], next);
            return next;
        case Term::ALTERNATIVES: {
            uint32_t first = build(term.parts.back(), next);
            for (size_t k = term.parts.size() - 1; k-- && !unknown;) first = state({State::SPLIT, 0, build(term.parts[k], next), first});
            return first;
        }
        default: {
            uint32_t min = term.min, first = next;
            if (term.max == UINT32_MAX) {
                first = state({State::SPLIT, 0, 0, next});
                uint32_t body = build(term.index, first);
                if (unknown) return 0;
                states[first].next = body;
                /* the last of those that have to be there is the one that repeats */
                if (min) {
                    first = body;
                    min--;
                }
            } else {
                for (uint32_t k = min; k < term.max && !unknown; k++) first = state({State::SPLIT, 0, build(term.index, first), next});
            }
            while (min-- && !unknown) first = build(term.index, first);
            return first;
        }
        }
    }

    /* Adds what s leads to without a character to out: the SETs, the ENDs to be tried at the end, and MATCH */
    void reach(uint32_t s, bool atStart, bool atEnd, std::vector<uint32_t> &out) {
        pending.push_back(s);
        while (pending.size()) {
            s = pending.back();
            pending.pop_back();
            if (seen[s] == round) continue;
            seen[s] = round;
            work--;
            const State &state = states[s];
            switch (state.kind) {
            case State::SPLIT:
                pending.push_back(state.next);
                pending.push_back(state.other);
                break;
            case State::START:
                /* after an END only an empty string is at its start: that is not kept */
                if (atEnd) unknown = true;
                if (atStart) pending.push_back(state.next);
                break;
            case State::END:
                if (atEnd) pending.push_back(state.next);
                else out.push_back(s);
                break;
            default:
                out.push_back(s);
            }
        }
    }

    bool determine(uint32_t term, Automaton &automaton) {
        states.clear();
        const uint32_t match = state({State::MATCH, 0, 0, 0}), entry = build(term, match);
        if (unknown) return false;

        /* the columns: the ranges between the edges of the sets, those that are in the same sets as one */
        std::vector<uint32_t> edges = {0, 0x80};
        for (const auto &[ranges, index] : sets) {
            for (auto &r : ranges) {
                edges.push_back(r.first);
                edges.push_back(r.second + 1);
            }
        }
        std::sort(edges.begin(), edges.end());
        edges.erase(std::unique(edges.begin(), edges.end()), edges.end());
        std::map<std::vector<bool>, uint32_t> columns;
        /* the keys of columns */
        std::vector<const std::vector<bool> *> isIn;
        std::vector<bool> in(sets.size());
        for (uint32_t edge : edges) {
            if (edge > MAX_CODE_POINT) break;
            for (const auto &[ranges, index] : sets) {
                auto after = std::upper_bound(ranges.begin(), ranges.end(), std::pair(edge, UINT32_MAX));
                in[index] = after != ranges.begin() && std::prev(after)->second >= edge;
            }
            work -= (int64_t) sets.size();
            auto [it, added] = columns.emplace(in, (uint32_t) columns.size());
            if (added) isIn.push_back(&it->first);
            if (columns.size() > UINT8_MAX || work < 0) return false;
            for (uint32_t c = edge; c < 0x80; c++) automaton.ascii[c] = (uint8_t) it->second;
            if (edge >= 0x80) automaton.above.push_back({edge, (uint8_t) it->second});
        }
        const uint32_t width = automaton.width = (uint32_t) isIn.size() + 1;
        std::vector<uint16_t> &rows = automaton.rows;
        /* no match and a match, whatever follows */
        rows.assign(width, 0);
        rows.resize(2 * width, (uint16_t) width);

        seen.assign(states.size(), 0);
        round = 0;
        std::map<std::vector<uint32_t>, uint32_t> rowOf;
        std::vector<const std::vector<uint32_t> *> order;
        std::vector<uint32_t> reached;
        auto row = [&]() -> uint32_t {
            if (reached.empty()) return 0;
            std::sort(reached.begin(), reached.end());
            /* the match is the first of the states */
            if (reached[0] == match) return width;
            auto [it, added] = rowOf.emplace(reached, (uint32_t) ((order.size() + 2) * width));
            if (added) order.push_back(&it->first);
            return it->second;
        };
        round++;
        reach(entry, true, false, reached);
        automaton.first = row();
        for (size_t k = 0; k < order.size(); k++) {
            work -= (int64_t) (width * (order[k]->size() + 1));
            if (unknown || work < 0 || (order.size() + 2) * width > MAX_CELLS) return false;
            for (uint32_t column = 0; column + 1 < width; column++) {
                reached.clear();
                round++;
                for (uint32_t s : *order[k]) {
                    if (states[s].kind == State::SET && (*isIn[column])[states[s].set]) reach(states[s].next, false, false, reached);
                }
                /* a match may start at any character */
                reach(entry, false, false, reached);
                rows.push_back((uint16_t) row());
            }
            reached.clear();
            round++;
            for (uint32_t s : *order[k]) {
                if (states[s].kind == State::END) reach(states[s].next, false, true, reached);
            }
            rows.push_back((uint16_t) (std::find(reached.begin(), reached.end(), match) == reached.end() ? 0 : width));
        }
        rows.shrink_to_fit();
        return !unknown && rows.size() <= MAX_CELLS;
    }
};

/* The formats that are patterns. Each is written from the grammar in its RFC, with the limits that ajv-formats has been
 * seen to set; src/json.js has the same. Empty when there is none of that name */
static std::string formatPattern(std::string_view name) {
    const std::string hex = "[0-9A-Fa-f]", escaped = "%" + hex + "{2}";
    auto address = [&](const std::string &octet) {
        const std::string group = hex + "{1,4}", ipv4 = "(?:(?:" + octet + ")\\.){3}(?:" + octet + ")";
        /* eight groups, the last two of them perhaps as an IPv4 address, or fewer around one :: */
        std::string all = "(?:" + group + ":){6}(?:" + group + ":" + group + "|" + ipv4 + ")|(?:" + group + ":){7}:|::(?:(?:" + group + ":){0,5}" + ipv4 + "|(?:" + group + ":){0,6}" + group + ")?";
        for (int before = 1; before <= 6; before++) {
            all += "|(?:" + group + ":){" + std::to_string(before) + "}:(?:";
            if (before < 6) all += "(?:" + group + ":){0," + std::to_string(5 - before) + "}" + ipv4 + "|";
            all += "(?:" + group + ":){0," + std::to_string(6 - before) + "}" + group + ")?";
        }
        return all;
    };
    /* RFC 3986. ajv-formats takes one slash before a host too, and in a reference quotes */
    auto uri = [&](bool reference) {
        const std::string unreserved = "A-Za-z0-9._~!$&'()*+,;=\\-", quote = reference ? "\"" : "";
        const std::string user = "(?:[" + unreserved + ":]|" + escaped + ")*@", host = "(?:[" + unreserved + quote + "]|" + escaped + ")*", path = "(?:[" + unreserved + quote + ":@]|" + escaped + ")";
        const std::string literal = "\\[(?:" + address("25[0-5]|2[0-4]\\d|[01]?\\d?\\d") + "|[Vv]" + hex + "+\\.[" + unreserved + ":]+)\\]";
        const std::string scheme = "[A-Za-z][A-Za-z0-9+.-]*:", rest = "(?:[" + unreserved + quote + ":@/?]|" + escaped + ")*", maybe = reference ? "?" : "";
        const std::string authority = "\\/{1,2}(?:" + user + ")?(?:" + literal + "|" + host + ")(?::\\d*)?(?:\\/" + path + "*)*";
        return "^(?:" + scheme + ")" + maybe + "(?:" + authority + "|\\/?" + path + "+(?:\\/" + path + "*)*)" + maybe + "(?:\\?" + rest + ")?(?:#" + rest + ")?$";
    };
    const std::string alphanumeric = "[A-Za-z0-9]", octet = "25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d";
    if (name == "uri") return uri(false);
    if (name == "uri-reference") return uri(true);
    /* RFC 6570 */
    if (name == "uri-template") {
        const std::string variable = "(?:[A-Za-z0-9_]|" + escaped + ")+(?::[1-9]\\d{0,3}|\\*)?";
        return "^(?:[^\\x00-\\x20\"'<>%\\\\^`{|}]|" + escaped + "|\\{[+#./;?&=,!@|]?" + variable + "(?:," + variable + ")*\\})*$";
    }
    if (name == "email") {
        const std::string atom = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+", label = alphanumeric + "(?:[A-Za-z0-9-]*" + alphanumeric + ")?";
        return "^" + atom + "(?:\\." + atom + ")*@(?:" + label + "\\.)+" + label + "$";
    }
    if (name == "ipv4") return "^(?:(?:" + octet + ")\\.){3}(?:" + octet + ")$";
    if (name == "ipv6") return "^(?:" + address(octet) + ")$";
    if (name == "json-pointer") return "^(?:\\/(?:[^~/]|~[01])*)*$";
    /* RFC 3339, appendix A: in order, at least one, a time after the T */
    if (name == "duration") {
        const std::string time = "T(?:\\d+H(?:\\d+M)?(?:\\d+S)?|\\d+M(?:\\d+S)?|\\d+S)";
        return "^P(?:\\d+W|" + time + "|(?:\\d+Y(?:\\d+M)?(?:\\d+D)?|\\d+M(?:\\d+D)?|\\d+D)(?:" + time + ")?)$";
    }
    /* base64, which for ajv-formats one line of the string has to be */
    if (name == "byte") return "(?:^|[\\n\\r\\u2028\\u2029])(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?:$|[\\n\\r\\u2028\\u2029])";
    return "";
}

static inline bool twoDigits(const char *p, int &value) {
    if (p[0] < '0' || p[0] > '9' || p[1] < '0' || p[1] > '9') return false;
    value = (p[0] - '0') * 10 + (p[1] - '0');
    return true;
}

/* RFC 9562, perhaps as a URN. Read by hand, as an automaton waits for one character before it takes the next */
static bool isUuid(std::string_view s) {
    static constexpr std::string_view URN = "urn:uuid:";
    if (s.size() == URN.size() + 36) {
        for (char expected : URN) {
            if (s[0] != expected && (expected == ':' || s[0] != expected - 'a' + 'A')) return false;
            s.remove_prefix(1);
        }
    }
    if (s.size() != 36) return false;
    bool ok = true;
    for (size_t k = 0; k < 36; k++) {
        const uint8_t c = (uint8_t) s[k];
        const bool hyphen = k == 8 || k == 13 || k == 18 || k == 23;
        ok &= hyphen ? c == '-' : (uint8_t) (c - '0') < 10 || (uint8_t) ((c | 0x20) - 'a') < 6;
    }
    return ok;
}

/* RFC 3339, full-date */
static bool isDate(std::string_view s) {
    int century, year, month, day;
    if (s.size() != 10 || s[4] != '-' || s[7] != '-' || !twoDigits(&s[0], century) || !twoDigits(&s[2], year) || !twoDigits(&s[5], month) || !twoDigits(&s[8], day)) return false;
    if (month < 1 || month > 12 || day < 1) return false;
    if (month == 2) return day <= ((year ? year : century) % 4 ? 28 : 29);
    return day <= 30 + ((month + (month >> 3)) & 1);
}

/* RFC 1123: labels of 1 to 63 letters, digits and inner hyphens, 253 characters in all but for a dot at the end */
static bool isHostname(std::string_view s) {
    const size_t end = s.size() - (s.size() && s.back() == '.');
    if (!end || end > 253) return false;
    size_t label = 0;
    bool isHyphen = false;
    for (size_t k = 0; k <= end; k++) {
        const uint8_t c = k < end ? (uint8_t) s[k] : '.', letter = c | 0x20;
        if (c == '.') {
            if (k == label || k - label > 63 || isHyphen) return false;
            label = k + 1;
            continue;
        }
        isHyphen = c == '-';
        if (isHyphen ? k == label : !((c >= '0' && c <= '9') || (letter >= 'a' && letter <= 'z'))) return false;
    }
    return true;
}

/* RFC 3339, full-time, as ajv-formats reads it: the offset may be of hours only or have no colon, and a minute of 60
 * seconds or more is taken where it is the last of a day in UTC */
static bool isTime(std::string_view s) {
    int hour, minute, second, zoneHour = 0, zoneMinute = 0;
    if (s.size() < 9 || s[2] != ':' || s[5] != ':' || !twoDigits(&s[0], hour) || !twoDigits(&s[3], minute) || !twoDigits(&s[6], second)) return false;
    size_t k = 8;
    if (s[k] == '.') {
        while (++k < s.size() && s[k] >= '0' && s[k] <= '9') {}
        if (k == 9) return false;
    }
    /* a double: past some fifteen digits 59.999... is 60 */
    double seconds = k < 22 ? second : simdjson::internal::from_chars(s.data() + 6, s.data() + k);
    std::string_view zone = s.substr(k);
    int sign = zone.size() && zone[0] == '-' ? -1 : 1;
    if (zone != "Z" && zone != "z") {
        if (zone.size() < 3 || (zone[0] != '+' && zone[0] != '-') || !twoDigits(&zone[1], zoneHour)) return false;
        zone.remove_prefix(3);
        if (zone.size() == 3 && zone[0] == ':') zone.remove_prefix(1);
        if (zone.size() && (zone.size() != 2 || !twoDigits(&zone[0], zoneMinute))) return false;
    }
    if (zoneHour > 23 || zoneMinute > 59) return false;
    if (hour <= 23 && minute <= 59 && seconds < 60) return true;
    minute -= zoneMinute * sign;
    hour -= zoneHour * sign + (minute < 0);
    return (hour == 23 || hour == -1) && (minute == 59 || minute == -1) && seconds < 61;
}

/* RFC 3339, date-time: between the two ajv-formats takes a T or what is white space in JavaScript */
static bool isDateTime(std::string_view s) {
    static const Automaton separator = [] {
        int64_t room = PatternCompiler::MAX_WORK;
        return std::move(PatternCompiler("^[Tt\\s]$").compile(room)[0].automaton);
    }();
    if (s.size() < 20 || !isDate(s.substr(0, 10))) return false;
    const uint8_t *start = (const uint8_t *) s.data() + 10, *p = start;
    if (*p == 'T') return isTime(s.substr(11));
    codePointAt(p);
    return separator.test({(const char *) start, (size_t) (p - start)}) && isTime(s.substr(10 + (p - start)));
}

}

#endif
