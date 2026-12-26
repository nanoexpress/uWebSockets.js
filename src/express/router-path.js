'use strict';

/* Path matching of Express 5. A string path has the syntax of path-to-regexp 8 (":name" and "*name"
 * parameters, names quoted with "", "{optional}" parts, "\\" escapes) and matches as it does; a
 * RegExp matches as router 2 matches it. A path without parameters is compared as a string, any
 * other is compiled to one RegExp */

const ID_START = /^[$_\p{ID_Start}]$/u;
const ID_CONTINUE = /^[$\u200c\u200d\p{ID_Continue}]$/u;
const RESERVED = '}()[]+?!';
const PATH_SYNTAX = /[\\:*{}()[\]+?!]/;
const MAX_COMBINATIONS = 256;
/* the capturing groups of a RegExp source, named or numbered */
const CAPTURING_GROUP = /\((?:\?<(.*?)>)?(?!\?)/g;

class PathError extends TypeError {
    constructor(message, originalPath) {
        super(`${message}${originalPath ? `: ${originalPath}` : ''}; visit https://git.new/pathToRegexpError for info`);
        this.originalPath = originalPath;
    }
}

/* Tokens: { text }, { param }, { wildcard } (the name), { group } (tokens) */
function parse(path) {
    const chars = [...path];
    let i = 0;

    function name() {
        let value = '';
        if (ID_START.test(chars[i])) {
            do value += chars[i++]; while (ID_CONTINUE.test(chars[i]));
        } else if (chars[i] === '"') {
            const start = i++;
            for (;;) {
                if (i >= chars.length) throw new PathError(`Unterminated quote at index ${start}`, path);
                if (chars[i] === '"') break;
                if (chars[i] === '\\') i++;
                value += chars[i++];
            }
            i++;
        }
        if (!value) throw new PathError(`Missing parameter name at index ${i}`, path);
        return value;
    }

    function sequence(end) {
        const tokens = [];
        let text = '';
        while (i < chars.length) {
            const c = chars[i++];
            if (c === end) {
                if (text) tokens.push({ text });
                return tokens;
            }
            if (c === '\\') {
                if (i === chars.length) throw new PathError(`Unexpected end after \\ at index ${i}`, path);
                text += chars[i++];
            } else if (c === ':' || c === '*' || c === '{') {
                if (text) tokens.push({ text });
                text = '';
                tokens.push(c === '{' ? { group: sequence('}') } : c === ':' ? { param: name() } : { wildcard: name() });
            } else if (RESERVED.includes(c)) {
                throw new PathError(`Unexpected ${c} at index ${i - 1}`, path);
            } else {
                text += c;
            }
        }
        if (end) throw new PathError(`Unexpected end at index ${i}, expected ${end}`, path);
        if (text) tokens.push({ text });
        return tokens;
    }

    return sequence('');
}

/* Every way to take or leave the optional parts, the longest first, as path-to-regexp orders them, or, when
 * there are too many, more than it allows */
function combinations(tokens) {
    let sequences = [[]];
    for (const token of tokens) {
        if (token.group === undefined) {
            for (const sequence of sequences) sequence.push(token);
            continue;
        }
        const parts = combinations(token.group);
        const next = [];
        for (const sequence of sequences) {
            for (const part of parts) next.push(sequence.concat(part));
            next.push(sequence);
            if (next.length > MAX_COMBINATIONS) break;
        }
        sequences = next;
    }
    return sequences;
}

const escapeRegExp = (str) => str.replace(/[.+*?^${}()[\]|/\\]/g, '\\$&');

/* One character that does not start either string */
function notStarting(a, b) {
    if (b.length > a.length) [a, b] = [b, a];
    if (a === b) b = '';
    if (b.length > 1) return `(?:(?!${escapeRegExp(a)}|${escapeRegExp(b)})[^])`;
    if (a.length > 1) return `(?:(?!${escapeRegExp(a)})[^${escapeRegExp(b)}])`;
    return `[^${escapeRegExp(a + b)}]`;
}

/* The RegExp source of one sequence. A parameter stops at "/" and does not take the text that
 * separates it from a capture next to it in its segment; a wildcard takes "/" too */
function sequenceSource(tokens, keys, path) {
    let source = '';
    /* the text since the last capture, and since the last wildcard */
    let sinceCapture = '';
    let sinceWildcard = '';
    let previous = null;
    /* the kinds of capture in this segment so far: 1 parameter, 2 wildcard */
    let inSegment = 0;

    const wildcardLaterInSegment = (from) => {
        for (let j = from; j < tokens.length; j++) {
            if (tokens[j].wildcard !== undefined) return true;
            if (tokens[j].text !== undefined && tokens[j].text.includes('/')) return false;
        }
        return false;
    };
    const textAfter = (from) => {
        let text = '';
        for (let j = from; j < tokens.length && tokens[j].text !== undefined; j++) text += tokens[j].text;
        return text;
    };

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.text !== undefined) {
            source += escapeRegExp(token.text);
            sinceCapture += token.text;
            if (previous !== null && previous.wildcard !== undefined) sinceWildcard += token.text;
            if (token.text.includes('/')) inSegment = 0;
            continue;
        }
        const isParam = token.param !== undefined;
        if (previous !== null && !sinceCapture) {
            throw new PathError(`Missing text before "${isParam ? token.param : token.wildcard}" ${isParam ? 'param' : 'wildcard'}`, path);
        }
        if (isParam) {
            if (inSegment & 2) source += `(${notStarting('/', sinceCapture)}+)`;
            else if (wildcardLaterInSegment(i + 1)) source += `(${notStarting('/', textAfter(i + 1))}+)`;
            else if (inSegment & 1) source += `(${notStarting('/', sinceCapture)}+|${escapeRegExp(sinceCapture)})`;
            else source += '([^\\/]+)';
            inSegment |= 1;
        } else {
            if (inSegment & 2) source += `(${notStarting(sinceCapture, '')}+)`;
            else if (sinceWildcard) source += `(${notStarting(sinceWildcard, '')}+|[^\\/]+)`;
            else source += '([^]+)';
            sinceWildcard = '';
            inSegment |= 2;
        }
        keys.push(token);
        previous = token;
        sinceCapture = '';
    }
    return source;
}

function decodeParam(value) {
    if (typeof value !== 'string' || value.length === 0 || value.indexOf('%') === -1) return value;
    try {
        return decodeURIComponent(value);
    } catch (err) {
        if (err instanceof URIError) {
            err.message = `Failed to decode param '${value}'`;
            err.status = err.statusCode = 400;
        }
        throw err;
    }
}

/* The canonical form a case-insensitive RegExp compares a UTF-16 unit in */
function canonical(code) {
    const upper = String.fromCharCode(code).toUpperCase();
    if (upper.length !== 1) return code;
    const result = upper.charCodeAt(0);
    return code >= 128 && result < 128 ? code : result;
}

/* Whether two texts of one length differ in nothing but upper and lower case */
function sameLetters(a, b) {
    for (let i = 0; i < a.length; i++) {
        const x = a.charCodeAt(i);
        const y = b.charCodeAt(i);
        if (x === y) continue;
        if (x < 128 && y < 128) {
            if ((x | 0x20) !== (y | 0x20) || (x | 0x20) < 0x61 || (x | 0x20) > 0x7a) return false;
        } else if (canonical(x) !== canonical(y)) {
            return false;
        }
    }
    return true;
}

/* Object.create(null), which V8 makes as a hash table of 184 bytes for every request; made this way it is a plain object of
 * 56 without a prototype. The names in it are those of the paths, so there are not many kinds of it. On Bun this way takes
 * five times as long */
const NOTHING = {};
const newParams = process.versions.bun ? () => Object.create(null) : () => ({ ...NOTHING, __proto__: null });

/* A compiled path. match(path) is { params, path } or false, and throws when a parameter does not
 * decode. A path that is a string answers the parts of it as well:
 *   test(path)    whether it matches
 *   prefix(path)  the part of the path that it matches, or null
 *   params(path)  the parameters of a path without a "%" that matches, in an object that may be given
 * and has as `rest` what restOf() finds.
 * Every path it matches starts with `head`, but for upper and lower case, and unless it is `open` then
 * ends or goes on with "/": what a router tells its layers apart by */

const STATIC = 1;
const PATTERN = 2;
const REGEXP = 3;

/* A path without parameters: "/users", or "" for "/" with a trailing slash loosened away */
class StaticPath {
    constructor(text, { sensitive, end, trailing }) {
        this.kind = STATIC;
        this.text = text;
        this.sensitive = Boolean(sensitive);
        this.end = end;
        this.trailing = trailing;
        this.head = text;
        this.open = false;
        this.rest = null;
    }

    match(path) {
        const prefix = this.prefix(path);
        return prefix === null ? false : { params: this.params(), path: prefix };
    }

    test(path) {
        return path === this.text || this.prefix(path) !== null;
    }

    prefix(path) {
        const { text } = this;
        const rest = path.length - text.length;
        if (rest < 0 || (rest !== 0 && path.charCodeAt(text.length) !== 0x2f)) return null;
        const whole = rest === 0 || (this.trailing && rest === 1);
        if (!whole && this.end) return null;
        const found = path.slice(0, text.length);
        if (found !== text && (this.sensitive || !sameLetters(found, text))) return null;
        return whole ? path : found;
    }

    params(path, params = newParams()) {
        return params;
    }
}

/* A path with parameters, compiled to one RegExp. Where each of them ends at a "/" or with the path,
 * `gaps` are the lengths of the texts before them and after the last, by which they are cut out */
class PatternPath {
    constructor(tokens, regexp, keys, gaps, { end, trailing }) {
        this.kind = PATTERN;
        this.regexp = regexp;
        this.keys = keys;
        this.gaps = gaps;
        this.end = end;
        this.trailing = trailing;
        this.head = tokens[0].text ?? '';
        this.open = true;
        this.tokens = tokens;
    }

    get rest() {
        return restOf(this.tokens, this.end);
    }

    match(path) {
        const m = this.regexp.exec(path);
        return m === null ? false : { params: this.paramsOf(m), path: m[0] };
    }

    test(path) {
        return this.regexp.test(path);
    }

    prefix(path) {
        const { gaps } = this;
        if (gaps === null) {
            const m = this.regexp.exec(path);
            return m === null ? null : m[0];
        }
        if (!this.regexp.test(path)) return null;
        let at = gaps[0];
        for (let i = 1; i < gaps.length; i++) at = endOfSegment(path, at) + gaps[i];
        return this.trailing && at === path.length - 1 ? path : path.slice(0, at);
    }

    params(path, params = newParams()) {
        const { keys, gaps } = this;
        if (gaps === null) return this.paramsOf(this.regexp.exec(path), params);
        let end = 0;
        for (let i = 0; i < keys.length; i++) {
            const start = end + gaps[i];
            end = endOfSegment(path, start);
            params[keys[i].param] = path.slice(start, end);
        }
        return params;
    }

    paramsOf(m, params = newParams()) {
        for (let i = 1; i < m.length; i++) {
            if (m[i] === undefined) continue;
            const key = this.keys[i - 1];
            params[key.param ?? key.wildcard] = key.param !== undefined ? decodeParam(m[i]) : m[i].split('/').map(decodeParam);
        }
        return params;
    }
}

function endOfSegment(path, from) {
    const slash = path.indexOf('/', from);
    return slash === -1 ? path.length : slash;
}

/* A RegExp given as the path: every capturing group is a parameter, named or numbered */
class RegExpPath {
    constructor(regexp) {
        this.kind = REGEXP;
        this.regexp = regexp;
        this.names = [];
        let number = 0;
        for (const m of regexp.source.matchAll(CAPTURING_GROUP)) this.names.push(m[1] || number++);
        this.head = '';
        this.open = true;
    }

    match(path) {
        const m = this.regexp.exec(path);
        if (m === null) return false;
        const params = {};
        for (let i = 1; i < m.length; i++) {
            const value = decodeParam(m[i]);
            if (value !== undefined) params[this.names[i - 1]] = value;
        }
        return { params, path: m[0] };
    }
}

/* What a path goes on with at the "/" behind the first parameter, or its end, told as that of a path; null when a wildcard
 * or an optional part comes first */
function restOf(tokens, end) {
    for (let i = tokens[0].text === undefined ? 0 : 1; i < tokens.length; i++) {
        const { text, param } = tokens[i];
        if (text === undefined && param === undefined) return null;
        const slash = text === undefined ? -1 : text.indexOf('/');
        if (slash === -1) continue;
        const left = [{ text: text.slice(slash) }, ...tokens.slice(i + 1)];
        return { head: left[0].text, open: left.length > 1, end, rest: left.length > 1 ? restOf(left, end) : null };
    }
    return { head: '', open: false, end, rest: null };
}

/* The lengths of the texts around parameters that all end at a "/" or with the path, or null */
function gapsOf(tokens) {
    const gaps = [0];
    for (let i = 0; i < tokens.length; i++) {
        const { text, param } = tokens[i];
        if (text !== undefined) gaps[gaps.length - 1] = text.length;
        else if (param !== undefined && (i + 1 === tokens.length || tokens[i + 1].text?.startsWith('/'))) gaps.push(0);
        else return null;
    }
    return gaps;
}

/* options: sensitive, end (the whole path, or a prefix ending at "/"), trailing (a "/" may follow) */
function compile(path, options) {
    if (path instanceof RegExp) return new RegExpPath(path);
    if (typeof path === 'string' && !PATH_SYNTAX.test(path)) return new StaticPath(path, options);
    const tokens = parse(path);
    const sequences = combinations(tokens);
    if (sequences.length === 1 && sequences[0].every((token) => token.text !== undefined)) {
        return new StaticPath(sequences[0].map((token) => token.text).join(''), options);
    }
    const keys = [];
    const source = sequences.map((sequence, i) => {
        if (i === MAX_COMBINATIONS) throw new PathError('Too many path combinations', path);
        return sequenceSource(sequence, keys, path);
    }).join('|');
    const regexp = new RegExp(`^(?:${source})${options.trailing ? '(?:\\/$)?' : ''}${options.end ? '$' : '(?=\\/|$)'}`, options.sensitive ? '' : 'i');
    return new PatternPath(tokens, regexp, keys, sequences.length === 1 ? gapsOf(tokens) : null, options);
}

module.exports = { compile, STATIC, PATTERN };
