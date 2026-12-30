'use strict';

/* What lib/utils.js of Express provides: the method list, the compilers of the "etag", "query parser"
 * and "trust proxy" settings, and the content type helpers of res.format and res.send */

const querystring = require('querystring');
const contentType = require('./lib/content-type');
const etag = require('./lib/etag');
const mime = require('./lib/mime-types');

/* http.METHODS, the same on Node 22, 24, 26 and Bun, lowercased */
exports.methods = ['acl', 'bind', 'checkout', 'connect', 'copy', 'delete', 'get', 'head', 'link', 'lock', 'm-search', 'merge',
    'mkactivity', 'mkcalendar', 'mkcol', 'move', 'notify', 'options', 'patch', 'post', 'propfind', 'proppatch', 'purge', 'put',
    'query', 'rebind', 'report', 'search', 'source', 'subscribe', 'trace', 'unbind', 'unlink', 'unlock', 'unsubscribe'];

const etagGenerator = (options) => (body, encoding) => etag(Buffer.isBuffer(body) ? body : Buffer.from(body, encoding), options);

exports.etag = etagGenerator({ weak: false });
exports.wetag = etagGenerator({ weak: true });

/* "html" or "text/html;q=0.5" as res.format() compares them: { value, quality, params } */
function acceptParams(str) {
    const length = str.length;
    const semicolon = str.indexOf(';');
    let index = semicolon === -1 ? length : semicolon;
    const result = { value: str.slice(0, index).trim(), quality: 1, params: {} };
    while (index < length) {
        const equals = str.indexOf('=', index);
        if (equals === -1) break;
        const next = str.indexOf(';', index);
        const end = next === -1 ? length : next;
        if (equals > end) {
            index = str.lastIndexOf(';', equals - 1) + 1;
            continue;
        }
        const key = str.slice(index, equals).trim();
        const value = str.slice(equals + 1, end).trim();
        if (key === 'q') result.quality = parseFloat(value);
        else result.params[key] = value;
        index = end + 1;
    }
    return result;
}

exports.normalizeType = (type) => (type.indexOf('/') !== -1
    ? acceptParams(type)
    : { value: mime.lookupName(type) || 'application/octet-stream', params: {} });

exports.normalizeTypes = (types) => types.map(exports.normalizeType);

exports.compileETag = function compileETag(val) {
    if (typeof val === 'function') return val;
    switch (val) {
        case true:
        case 'weak':
            return exports.wetag;
        case false:
            return undefined;
        case 'strong':
            return exports.etag;
        default:
            throw new TypeError('unknown value for etag function: ' + val);
    }
};

/* What keeps node's query parser fast for a server whose requests all bring the same one key (`?name=...`).
 *
 * querystring.parse() stores each pair with `obj[key] = value` on an object without a prototype, which to V8 is a hash
 * table, and the inline cache of that store knows a key by identity. While a process has parsed one key only, every
 * parse misses the cache and takes the slow way: 1 µs where it takes 0.4 (the mechanism and the numbers are in
 * benchmark/optimizations/express-tier-up.md; V8 15.1 looks the key up, and has it no more). Once the store has seen
 * another key, V8 stops caching by key there, for as long as it keeps the feedback of the function. So the parser is
 * shown four keys, often enough for V8 to be recording by then: before the first query is parsed, and now and again
 * after (request.js). It is node's function as it was when this module loaded that is called, with a decoder of its
 * own: nothing a program put into querystring.parse or querystring.unescape runs for these keys */
const v8 = process.versions.bun === undefined && process.versions.v8 ? process.versions.v8.split('.').map(Number) : null;
const OTHER_KEYS = ['aa=1', 'bb=1', 'cc=1', 'dd=1'];
const AS_IT_IS = { decodeURIComponent: (text) => text };
const nodeParse = querystring.parse;

/* A program may have replaced parse before this module loaded. Only bypass the built-in parser. */
exports.simpleQueryParser = typeof nodeParse === 'function' && Function.prototype.toString.call(nodeParse).includes('defSepCodes')
    ? nodeParse : null;
exports.showOtherKeys = v8 !== null && (v8[0] < 15 || (v8[0] === 15 && v8[1] < 1)) ? function showOtherKeys() {
    for (let i = 0; i < 32; i++) for (const text of OTHER_KEYS) nodeParse(text, '&', '=', AS_IT_IS);
} : null;

/* querystring.parse() of a query as most are: names as they are, not encoded, each with a "=". Undefined for any
 * other, which is for node's parser, and where a program has put a querystring.unescape() of its own in place, before this
 * module loaded or after: node's parser calls that for each part. The requests of a server bring the same few names, so the
 * one that stood at a place in the query before is looked for there first: it is a property name to V8 already, where one
 * cut out of the query is copied, hashed and looked up.
 * querystring.parse stops at 1000 pairs. Reuse the same 32 slots even for longer queries.
 *
 * A handler that reads req.query.a and then req.query.b gets two objects. The second is made of what the first parse found,
 * unless a name came twice: the names are in namesSeen, valueEnds has where their values end, less than 0 for one that is to
 * be decoded. The request has the number of that parse and the text: kept here the text would outlive the request, and it
 * can hold a token */
const NAMES_MAX = 32;
const namesSeen = new Array(NAMES_MAX).fill('');
const valueEnds = new Array(NAMES_MAX).fill(0);
/* 0 is a request that has none */
let parses = 1;
/* So many of namesSeen, from the first on, all differ: while a query has the same ones, none of its names comes twice */
let namesDiffering = 0;
/* The characters of a value that are looked at one by one, for each of which V8 looks up what the text is a slice of.
 * indexOf() finds the end of a longer value sooner */
const LOOKED_AT_MAX = 16;
/* Object.create(null) is a hash table to V8; made in the other way it is a plain object without a prototype, which takes less
 * memory and whose names are read sooner. But each new name costs that a hidden class, and a client can send names that never
 * come again: so it is made only behind so many parses in a row that found each name at its place. On Bun it takes five times
 * as long */
const SAME_MIN = process.versions.bun === undefined ? 64 : Infinity;
const NOTHING = {};
let same = 0;
const newQuery = () => (same >= SAME_MIN ? { ...NOTHING, __proto__: null } : Object.create(null));
const isNodes = (fn) => typeof fn === 'function' && fn.name === 'qsUnescape' && /\bunescapeBuffer\(/.test(Function.prototype.toString.call(fn));
const nodeUnescape = isNodes(querystring.unescape) ? querystring.unescape : null;
const decode = decodeURIComponent;
/* Bun's parser calls the decodeURIComponent() of the moment: one that a program has put in place since is left to it */
const isParserUnchanged = () => querystring.unescape === nodeUnescape && decodeURIComponent === decode;

/* A value that may have a "+" or a "%" in it. What decodeURIComponent() refuses, node's parser has its own ways with */
function decodeValue(value) {
    const spaced = value.indexOf('+') === -1 ? value : value.replaceAll('+', ' ');
    if (value.indexOf('%') === -1) return spaced;
    try {
        return decode(spaced);
    } catch {
        return undefined;
    }
}

function queryOfFound(text) {
    const query = newQuery();
    for (let n = 0, at = 0; at <= text.length; n++) {
        const name = namesSeen[n];
        const end = Math.abs(valueEnds[n]);
        const value = text.slice(at + name.length + 1, end);
        query[name] = valueEnds[n] < 0 ? decodeValue(value) : value;
        at = end + 1;
    }
    return query;
}

/* req: the request that the query is of, for the next time it is asked for. url: a string that ends with text, whose
 * characters V8 reads in fewer steps than those of a part cut out of it */
const parsePlainQuery = exports.parsePlainQuery = function parsePlainQuery(text, req = null, url = text) {
    if (!isParserUnchanged()) return undefined;
    if (req !== null && req._queryFound === parses && req._queryText === text) return queryOfFound(text);
    parses++;
    const query = newQuery();
    same++;
    /* on a request of node:http nothing is kept, and on Bun simpleQueryOf() keeps the parse itself where that pays */
    let isFound = req !== null && req._uwsReq !== undefined && process.versions.bun === undefined;
    const { length } = url;
    const from = length - text.length;
    let at = from;
    let isEachOnce = true;
    for (let n = 0; n < 1000; n++) {
        const slot = n % NAMES_MAX;
        let name = namesSeen[slot];
        let end = at + name.length;
        if (name === '' || url.charCodeAt(end) !== 0x3d || !url.startsWith(name, at)) {
            for (end = at; end < length; end++) {
                const code = url.charCodeAt(end);
                if (code === 0x3d) break;
                if (code === 0x26 || code === 0x25 || code === 0x2b) return undefined;
            }
            if (end === at || end === length) return undefined;
            name = url.slice(at, end);
            namesDiffering = 0;
            same = 0;
        }
        const start = end + 1;
        let isEncoded = false;
        const near = Math.min(start + LOOKED_AT_MAX, length);
        for (end = start; end < near; end++) {
            const code = url.charCodeAt(end);
            if (code > 0x2b) continue;
            if (code === 0x26) break;
            if (code === 0x25 || code === 0x2b) isEncoded = true;
        }
        if (end === near && near !== length) {
            end = url.indexOf('&', near);
            if (end === -1) end = length;
            /* or not: decodeValue() looks */
            isEncoded = true;
        }
        let value = url.slice(start, end);
        if (isEncoded) {
            value = decodeValue(value);
            if (value === undefined) return undefined;
        }
        const previous = n < namesDiffering ? undefined : query[name];
        if (previous === undefined) {
            query[name] = value;
        } else {
            isFound = isEachOnce = false;
            if (typeof previous === 'string') query[name] = [previous, value];
            else previous.push(value);
        }
        /* A name may be a slice of the entire URL until it becomes a property key. */
        if (name.length <= 64) namesSeen[slot] = name;
        else isFound = isEachOnce = false;
        valueEnds[slot] = isEncoded ? from - end : end - from;
        if (end === length) {
            if (isEachOnce && n >= namesDiffering && n < NAMES_MAX) namesDiffering = n + 1;
            if (isFound && n < NAMES_MAX) {
                try {
                    req._queryText = text;
                    req._queryFound = parses;
                } catch { /* one that takes no more fields: frozen, or a Proxy */ }
            }
            return query;
        }
        at = end + 1;
    }
    return query;
};

/* A handler that reads its query more than once gets copies of one parse. Whether it will is not known at the first read,
 * and a copy that nobody asks for is lost time and memory. So a route has a score: a request takes one off it, one that is
 * read again adds what a parse costs in copies, at least. The first read keeps its parse while the score is above 0, where
 * copies are the cheaper way. Middleware has one score for all */
const SCORE_MAX = 8;
const COPIES_OF_PLAIN = 3;
const COPIES_OF_EXTENDED = 8;
const outsideRoutes = { score: 0 };

/* Asked at the first read of a query */
function isToKeep(req) {
    const reads = req._queryReads = req.route?._queryReads ?? outsideRoutes;
    const isKept = reads.score > 0;
    if (reads.score > -SCORE_MAX) reads.score--;
    return isKept;
}

/* Told at each read after it. False when this request was counted before */
function isSecondRead(req, copies) {
    const reads = req._queryReads;
    if (reads === null) return false;
    req._queryReads = null;
    /* undefined where the first read found all it needs for the next */
    if (reads !== undefined) reads.score = Math.min(reads.score + copies, SCORE_MAX);
    return true;
}

function copyOfPlain(query) {
    const copy = Object.create(null);
    for (const name in query) {
        const value = query[name];
        copy[name] = typeof value === 'string' ? value : value.slice();
    }
    return copy;
}

/* What the first read of a query answers, given what its text was parsed to */
const firstQueryOf = exports.firstQueryOf = function firstQueryOf(req, text, query) {
    if (req._queryText !== text || !isParserUnchanged()) return query;
    try {
        if (!isToKeep(req)) return query;
        req._simpleQuery = query;
    } catch {
        return query;
    }
    return copyOfPlain(query);
};

/* The query as the simple parser reads it, an object of its own each time. Undefined on the first read of a query that
 * parsePlainQuery() leaves to node's parser, and on each read where a program has put an unescape() of its own in place */
exports.simpleQueryOf = function simpleQueryOf(req, text, url) {
    if (req._uwsReq === undefined || !isParserUnchanged()) return parsePlainQuery(text, null, url);
    try {
        if (req._queryText !== text) {
            const query = parsePlainQuery(text, req, url);
            req._queryText = text;
            if (req._simpleQuery !== null) req._simpleQuery = null;
            return query === undefined || req._queryFound === parses ? query : firstQueryOf(req, text, query);
        }
        if (req._queryFound === parses) return queryOfFound(text);
        if (isSecondRead(req, COPIES_OF_PLAIN) && req._simpleQuery === null) return parsePlainQuery(text, req) ?? nodeParse(text);
        return copyOfPlain(req._simpleQuery ??= parsePlainQuery(text) ?? nodeParse(text));
    } catch {
        /* a request that takes no fields, as one that is frozen: nothing is kept */
        return parsePlainQuery(text, null, url);
    }
};

/* The extended parser. qs is loaded when a setting asks for it */
let parseExtended;
const parseExtendedQueryString = (str) => parseExtended(str);
exports.extendedQueryParser = parseExtendedQueryString;

/* What qs.parse() returns: strings, and objects and arrays of the same */
function copyOf(value) {
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(copyOf);
    const copy = { ...value };
    for (const key in copy) if (typeof copy[key] === 'object' && Object.hasOwn(copy, key)) copy[key] = copyOf(copy[key]);
    return copy;
}

/* The query as the extended parser reads it, an object of its own each time: the first parse itself, or a copy, which takes a
 * small part of the time of the parser, of one that stays with the request and that the application never has */
exports.extendedQueryOf = function extendedQueryOf(req, text) {
    try {
        if (req._extendedText !== text) {
            const query = parseExtendedQueryString(text);
            const isKept = isToKeep(req);
            req._extendedText = text;
            if (isKept || req._extendedQuery !== null) req._extendedQuery = isKept ? query : null;
            return isKept ? copyOf(query) : query;
        }
        isSecondRead(req, COPIES_OF_EXTENDED);
        return copyOf(req._extendedQuery ??= parseExtendedQueryString(text));
    } catch {
        return parseExtendedQueryString(text);
    }
};

exports.compileQueryParser = function compileQueryParser(val) {
    if (typeof val === 'function') return val;
    switch (val) {
        case true:
        case 'simple':
            return querystring.parse;
        case false:
            return undefined;
        case 'extended':
            parseExtended ??= require('./lib/qs').parse.prepare({ allowPrototypes: true });
            return parseExtendedQueryString;
        default:
            throw new TypeError('unknown value for query parser function: ' + val);
    }
};

/* the trust functions that decide by the number of the hop alone: req.socket is not made to ask these for an address */
const byHop = new WeakSet();
const hopTrust = (trust) => (byHop.add(trust), trust);
exports.needsAddress = (trust) => !byHop.has(trust);

/* What proxy-addr makes of no proxy at all, as the setting is at first: lib/proxy-addr.js is loaded for any other, or when
 * the address of a client is asked for */
function trustNone() {
    return false;
}
exports.trustNone = trustNone;

exports.compileTrust = function compileTrust(val) {
    if (typeof val === 'function') return val;
    if (val === true) return hopTrust(() => true);
    if (typeof val === 'number') return hopTrust((address, i) => i < val);
    if (typeof val === 'string') val = val.split(',').map((v) => v.trim());
    return val ? require('./lib/proxy-addr').compile(val) : trustNone;
};

exports.setCharset = function setCharset(type, charset) {
    if (!type || !charset) return type;
    const parsed = contentType.parse(type);
    parsed.parameters.charset = charset;
    return contentType.format(parsed);
};
