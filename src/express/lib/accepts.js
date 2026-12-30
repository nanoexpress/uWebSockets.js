/* accepts, with negotiator 1.1: which of the given types, encodings, charsets or languages a request
 * takes best, after its Accept, Accept-Encoding, Accept-Charset and Accept-Language headers; given
 * none, all that the header takes, best first. Each value takes the quality of the most specific entry
 * that matches it; then the highest quality wins, then the more specific match, then the earlier
 * entry, then the earlier value. */

const contentType = require('./content-type.js');
const mime = require('./mime-types.js');
const cached = require('./cached.js');
const { ownString } = cached;

/* the options for one entry of a list, reused: parse() is synchronous */
const ENTRY = { comma: true, start: 0 };

/* the entries of an Accept-like header, each parsed by content-type with its type as written */
const parseList = (header) => {
    const entries = [];
    for (let index = 0; index < header.length;) {
        let start = index;
        while (header.charCodeAt(start) === 0x20 || header.charCodeAt(start) === 0x09) start++;
        ENTRY.start = start;
        const parsed = contentType.parse(header, ENTRY);
        parsed.type = header.slice(start, start + parsed.type.length);
        entries.push(parsed);
        index = parsed.index + 1;
    }
    return entries;
};

const quality = (parameters) => (parameters.q ? parseFloat(parameters.q) : 1);

/* the value the entries take best, or undefined; prepare(value) is what specificity(entry, prepared)
 * compares, -1 for no match. Holes of the array are skipped, as Array.prototype.map does. */
const best = (entries, provided, prepare, specificity) => {
    let found = -1;
    let foundQ = 0;
    let foundS = 0;
    let foundO = 0;
    for (let index = 0; index < provided.length; index++) {
        if (!(index in provided) || entries.length === 0) continue;
        const prepared = prepare(provided[index]);
        let s = 0;
        let q = 0;
        let o = -1;
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const specific = prepared === null ? -1 : specificity(entry, prepared);
            if (specific !== -1 && (s - specific || q - entry.q || o - entry.i) < 0) {
                s = specific;
                q = entry.q;
                o = entry.i;
            }
        }
        if (q > 0 && (found === -1 || (foundQ - q || foundS - s || o - foundO) < 0)) {
            found = index;
            foundQ = q;
            foundS = s;
            foundO = o;
        }
    }
    return found === -1 ? undefined : provided[found];
};

/* all the entries the header takes, best first */
const all = (entries) => entries.filter((entry) => entry.q > 0).sort((a, b) => (b.q - a.q) || (a.i - b.i)).map((entry) => entry.value);

/* media ranges: no header takes everything. answers: see type(), null for a header that was not asked before */
const mediaRanges = cached((accept) => {
    /* The parsed list is private. Replace entries with their ranges, skipping invalid ones. */
    const ranges = parseList(accept === undefined ? '*/*' : accept || '');
    let count = 0;
    for (let i = 0; i < ranges.length; i++) {
        const { type, parameters } = ranges[i];
        const slash = type.indexOf('/');
        if (slash === -1) continue;
        const name = type.slice(0, slash);
        const subtype = type.slice(slash + 1);
        /* Keep the parser's own parameters instead of making parallel arrays of names and values. */
        let params = null;
        for (const key in parameters) {
            if (key === 'q') continue;
            parameters[key] = parameters[key].toLowerCase();
            params = parameters;
        }
        ranges[count++] = {
            value: type, type: name, lowerType: name.toLowerCase(), subtype, lowerSubtype: subtype.toLowerCase(),
            params, q: quality(parameters), i,
        };
    }
    ranges.length = count;
    return { ranges, answers: null };
});

const prepareMediaType = cached((type) => {
    const parsed = contentType.parse(type);
    const slash = parsed.type.indexOf('/');
    return slash === -1 ? null : { type: parsed.type.slice(0, slash), subtype: parsed.type.slice(slash + 1), params: parsed.parameters };
});

/* type 4, subtype 2, parameters (other than q, all equal or "*") 1 */
const mediaSpecificity = (range, type) => {
    let s = 0;
    if (range.lowerType === type.type) s |= 4;
    else if (range.type !== '*') return -1;
    if (range.lowerSubtype === type.subtype) s |= 2;
    else if (range.subtype !== '*') return -1;
    if (range.params === null) return s;
    for (const key in range.params) {
        if (key === 'q') continue;
        const value = range.params[key];
        if (value !== '*' && value !== (type.params[key] || '').toLowerCase()) return -1;
    }
    return s | 1;
};

/* charsets and encodings: a name or "*" */
const names = (entries) => {
    const list = [];
    for (let i = 0; i < entries.length; i++) {
        const { type, parameters } = entries[i];
        if (type) list.push({ value: type, lower: type.toLowerCase(), q: quality(parameters), i });
    }
    return list;
};

/* identity is acceptable unless the header names it or "*": then with the lowest quality given */
const encodings = cached((accept) => {
    const entries = parseList(accept || '');
    const list = names(entries);
    let identity = false;
    let lowest = 1;
    for (const entry of list) {
        identity = identity || entry.lower === 'identity' || entry.value === '*';
        lowest = Math.min(lowest, entry.q || 1);
    }
    if (!identity) list.push({ value: 'identity', lower: 'identity', q: lowest, i: entries.length });
    return list;
});

const charsets = cached((accept) => names(parseList(accept === undefined ? '*' : accept || '')));

const prepareName = (charset) => charset.toLowerCase();

const nameSpecificity = (entry, name) => (entry.lower === name ? 1 : entry.value === '*' ? 0 : -1);

/* language ranges: a tag, its prefix before the first hyphen */
const languageRanges = cached((accept) => {
    const entries = parseList(accept === undefined ? '*' : accept || '');
    const ranges = [];
    for (let i = 0; i < entries.length; i++) {
        const { type, parameters } = entries[i];
        if (!type) continue;
        const hyphen = type.indexOf('-');
        ranges.push({ value: type, lower: type.toLowerCase(), lowerPrefix: (hyphen === -1 ? type : type.slice(0, hyphen)).toLowerCase(), q: quality(parameters), i });
    }
    return ranges;
});

const prepareLanguage = cached((language) => {
    const tag = contentType.parse(language).type;
    if (!tag) return null;
    const hyphen = tag.indexOf('-');
    return { tag, prefix: hyphen === -1 ? tag : tag.slice(0, hyphen) };
});

/* the same tag 4, the range a prefix of the tag 2, the tag a prefix of the range 1 */
const languageSpecificity = (range, language) => {
    if (range.lower === language.tag) return 4;
    if (range.lowerPrefix === language.tag) return 2;
    if (range.lower === language.prefix) return 1;
    return range.value === '*' ? 0 : -1;
};

/* an extension stands for its media type */
const extToMime = cached((type) => (type.indexOf('/') === -1 ? mime.lookup(type) : type));

const isMime = (type) => typeof type === 'string';

/* the values offered: one array, or the arguments, which are an array of the caller's own */
const offered = (args) => {
    const first = args[0];
    return !first || Array.isArray(first) ? first : args;
};

const ANSWERS_MAX = 8;
const isSameList = (a, b) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
};

/* the list offered last, in strings of its own: the answers for another header go with the same one */
let lastOffered = [];

/* Keeps an answer for the ranges of a header, that to a list of nothing but strings: an object may be another one next time */
const keepAnswer = (known, types, at) => {
    if (known.answers === null) {
        /* most headers that are new do not come again */
        known.answers = [];
        return;
    }
    if (known.answers.length === ANSWERS_MAX) return;
    if (!isSameList(lastOffered, types)) {
        for (let i = 0; i < types.length; i++) if (typeof types[i] !== 'string') return;
        lastOffered = types.map(ownString);
    }
    known.answers.push({ types: lastOffered, answer: at !== -1 && lastOffered[at] });
};

/* The answer for the value of the header and the arguments given, of each of the four. Those to the first lists of
 * types are kept with the ranges of the header, as an application offers the same few */
const type = (accept, args) => {
    const types = offered(args);
    if (!types || types.length === 0) return all(mediaRanges(accept).ranges);
    if (!accept) return types[0];
    const known = mediaRanges(accept);
    const { answers } = known;
    if (answers !== null) for (let i = 0; i < answers.length; i++) if (isSameList(answers[i].types, types)) return answers[i].answer;
    const mimes = types.map(extToMime);
    const first = best(known.ranges, mimes.filter(isMime), prepareMediaType, mediaSpecificity);
    const at = first ? mimes.indexOf(first) : -1;
    keepAnswer(known, types, at);
    return at !== -1 && types[at];
};

const nameOf = (entriesOf, prepare, specificity) => (accept, args) => {
    const values = offered(args);
    const entries = entriesOf(accept);
    if (!values || values.length === 0) return all(entries);
    return best(entries, values, prepare, specificity) || false;
};
const encoding = nameOf(encodings, prepareName, nameSpecificity);
const charset = nameOf(charsets, prepareName, nameSpecificity);
const language = nameOf(languageRanges, prepareLanguage, languageSpecificity);

function Accepts(req) {
    if (!(this instanceof Accepts)) return new Accepts(req);
    this.headers = req.headers;
}

Accepts.prototype.type = Accepts.prototype.types = function (types_) {
    return type(this.headers.accept, [...arguments]);
};

Accepts.prototype.encoding = Accepts.prototype.encodings = function (encodings_) {
    return encoding(this.headers['accept-encoding'], [...arguments]);
};

Accepts.prototype.charset = Accepts.prototype.charsets = function (charsets_) {
    return charset(this.headers['accept-charset'], [...arguments]);
};

Accepts.prototype.lang = Accepts.prototype.langs = Accepts.prototype.language = Accepts.prototype.languages = function (languages_) {
    return language(this.headers['accept-language'], [...arguments]);
};

/* Not of the accepts package: those of the encodings (in lower case) that an Accept-Encoding header takes rather than
 * the bytes as they are, the highest quality first, of one quality in the order given */
Accepts.rankEncodings = function rankEncodings(header, values) {
    const entries = encodings(header);
    const qualityOf = (name) => (entries.find((entry) => entry.lower === name) ?? entries.find((entry) => entry.value === '*') ?? { q: 0 }).q;
    const least = qualityOf('identity');
    const qualities = new Map(values.map((name) => [name, qualityOf(name)]));
    return values.filter((name) => qualities.get(name) > 0 && qualities.get(name) >= least)
        .sort((a, b) => qualities.get(b) - qualities.get(a));
};

module.exports = Accepts;
/* for a request that has the header without all of its headers (../request.js) */
module.exports.of = { type, encoding, charset, language };
