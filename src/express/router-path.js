'use strict';

/* Path matching of Express 5. A string path has the syntax of path-to-regexp 8 (":name" and "*name"
 * parameters, names quoted with "", "{optional}" parts, "\\" escapes) and matches as it does; a
 * RegExp matches as router 2 matches it. A path without parameters is compared as a string, any
 * other is compiled to one RegExp. A matcher returns { params, path } or false */

const ID_START = /^[$_\p{ID_Start}]$/u;
const ID_CONTINUE = /^[$\u200c\u200d\p{ID_Continue}]$/u;
const RESERVED = '}()[]+?!';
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

/* Every way to take or leave the optional parts, the longest first, as path-to-regexp orders them */
function combinations(tokens, path) {
    let sequences = [[]];
    for (const token of tokens) {
        if (token.group === undefined) {
            for (const sequence of sequences) sequence.push(token);
            continue;
        }
        const parts = combinations(token.group, path);
        const next = [];
        for (const sequence of sequences) {
            for (const part of parts) next.push(sequence.concat(part));
            next.push(sequence);
        }
        if (next.length > MAX_COMBINATIONS) throw new PathError('Too many path combinations', path);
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

function sameAt(path, text, at, sensitive) {
    for (let i = 0; i < text.length; i++) {
        const a = path.charCodeAt(at + i);
        const b = text.charCodeAt(i);
        if (a === b) continue;
        if (sensitive) return false;
        if (a < 128 && b < 128) {
            if ((a | 0x20) !== (b | 0x20) || (a | 0x20) < 0x61 || (a | 0x20) > 0x7a) return false;
        } else if (canonical(a) !== canonical(b)) {
            return false;
        }
    }
    return true;
}

/* A path without parameters: "/users", or "" for "/" with a trailing slash loosened away */
function staticMatcher(text, sensitive, end, trailing) {
    const length = text.length;
    return function matchStatic(path) {
        if (path.length < length || !sameAt(path, text, 0, sensitive)) return false;
        const rest = path.length - length;
        if (rest === 0) return { params: Object.create(null), path };
        if (trailing && rest === 1 && path.charCodeAt(length) === 0x2f) return { params: Object.create(null), path };
        if (!end && path.charCodeAt(length) === 0x2f) return { params: Object.create(null), path: path.slice(0, length) };
        return false;
    };
}

function regexpMatcher(regexp, keys) {
    return function matchRegExp(path) {
        const m = regexp.exec(path);
        if (m === null) return false;
        const params = Object.create(null);
        for (let i = 1; i < m.length; i++) {
            if (m[i] === undefined) continue;
            const key = keys[i - 1];
            params[key.param ?? key.wildcard] = key.param !== undefined ? decodeParam(m[i]) : m[i].split('/').map(decodeParam);
        }
        return { params, path: m[0] };
    };
}

/* A RegExp given as the path: every capturing group is a parameter, named or numbered */
function userRegExpMatcher(regexp) {
    const names = [];
    let number = 0;
    for (const m of regexp.source.matchAll(CAPTURING_GROUP)) names.push(m[1] || number++);
    return function matchUserRegExp(path) {
        const m = regexp.exec(path);
        if (m === null) return false;
        const params = {};
        for (let i = 1; i < m.length; i++) {
            const value = decodeParam(m[i]);
            if (value !== undefined) params[names[i - 1]] = value;
        }
        return { params, path: m[0] };
    };
}

/* options: sensitive, end (the whole path, or a prefix ending at "/"), trailing (a "/" may follow) */
function matcher(path, options) {
    if (path instanceof RegExp) return userRegExpMatcher(path);
    const { sensitive, end, trailing } = options;
    const sequences = combinations(parse(path), path);
    if (sequences.length === 1 && sequences[0].every((token) => token.text !== undefined)) {
        return staticMatcher(sequences[0].map((token) => token.text).join(''), sensitive, end, trailing);
    }
    const keys = [];
    const source = sequences.map((tokens) => sequenceSource(tokens, keys, path)).join('|');
    const regexp = new RegExp(`^(?:${source})${trailing ? '(?:\\/$)?' : ''}${end ? '$' : '(?=\\/|$)'}`, sensitive ? '' : 'i');
    return regexpMatcher(regexp, keys);
}

module.exports = { matcher };
