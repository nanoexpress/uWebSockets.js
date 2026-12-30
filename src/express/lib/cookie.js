'use strict';

/* cookie@0.7.2: parse a Cookie header, serialize a Set-Cookie header */

/* RFC 6265 4.1.1: a cookie-name is a token (RFC 7230), a cookie-value is cookie-octets, optionally quoted */
const cookieNameRegExp = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const cookieValueRegExp = /^("?)[\u0021\u0023-\u002B\u002D-\u003A\u003C-\u005B\u005D-\u007E]*\1$/;
/* subdomain of RFC 1034 / 1123, with the leading dot that user agents ignore */
const domainValueRegExp = /^([.]?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
/* any CHAR except CTLs or ";" (and "<", as the reference) */
const pathValueRegExp = /^[\u0020-\u003A\u003D-\u007E]*$/;

/* what encodeURIComponent leaves as it is: most values are, and the call takes longer than this */
const UNRESERVED = /^[\w\-.!~*'()]*$/;

const TOKEN = new Uint8Array(128);
for (const c of "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz") TOKEN[c.charCodeAt(0)] = 1;

const toString = Object.prototype.toString;
const hasOwnProperty = Object.prototype.hasOwnProperty;
const getTime = Date.prototype.getTime;

const isToken = (str) => {
    if (str.length === 0) return false;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c > 127 || TOKEN[c] === 0) return false;
    }
    return true;
};

const isPathValue = (str) => {
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 0x20 || c > 0x7E || c === 0x3B || c === 0x3C) return false;
    }
    return true;
};

const isSpace = (c) => c === 0x20 || c === 0x09;

/* a value the default decoder cannot decode is kept as it is */
const decodeValue = (str) => {
    if (str.indexOf('%') === -1) return str;
    try {
        return decodeURIComponent(str);
    } catch (e) {
        return str;
    }
};

const tryDecode = (str, decode) => {
    try {
        return decode(str);
    } catch (e) {
        return str;
    }
};

/* Whether the last parse() may have made a text that begins with "j:" or "s:", as JSON and signed cookies do: without one
 * cookie-parser has nothing to look for in the object. Always true with a decode, whose values are not looked at, and on
 * Bun, where looking costs more than the walks over the object */
const isBun = !!process.versions.bun;
let lastPrefixed = true;

/* The first occurrence of a name wins. Pairs are separated by ';', name and value by the first '=';
 * a pair without '=' is skipped; spaces and tabs around name and value are dropped */
function parse(str, options) {
    if (typeof str !== 'string') throw new TypeError('argument str must be a string');
    const obj = {};
    const len = str.length;
    lastPrefixed = false;
    /* the shortest cookie is a one-character name and '=' */
    if (len < 2) return obj;
    const decode = options && options.decode;
    let prefixed = isBun || !!decode;
    let index = 0;
    do {
        const eq = str.indexOf('=', index);
        if (eq === -1) break;
        let end = str.indexOf(';', index);
        if (end === -1) {
            end = len;
        } else if (eq > end) {
            /* the pairs before the '=' have none: go on from the one it is in */
            index = str.lastIndexOf(';', eq - 1) + 1;
            continue;
        }
        let keyStart = index, keyEnd = eq;
        while (keyStart < keyEnd && isSpace(str.charCodeAt(keyStart))) keyStart++;
        while (keyEnd > keyStart && isSpace(str.charCodeAt(keyEnd - 1))) keyEnd--;
        const key = str.slice(keyStart, keyEnd);
        if (!hasOwnProperty.call(obj, key)) {
            let valStart = eq + 1, valEnd = end;
            while (valStart < valEnd && isSpace(str.charCodeAt(valStart))) valStart++;
            while (valEnd > valStart && isSpace(str.charCodeAt(valEnd - 1))) valEnd--;
            if (str.charCodeAt(valStart) === 0x22 && str.charCodeAt(valEnd - 1) === 0x22) {
                valStart++;
                valEnd--;
            }
            const val = str.slice(valStart, valEnd);
            const value = obj[key] = decode ? tryDecode(val, decode) : decodeValue(val);
            if (!prefixed && value.charCodeAt(1) === 0x3A && (value.charCodeAt(0) === 0x6A || value.charCodeAt(0) === 0x73)) prefixed = true;
        }
        index = end + 1;
    } while (index < len);
    lastPrefixed = prefixed;
    return obj;
}

/* The text of a date has no part of a second, and cookies of one age expire in the same second as the one before */
const toUTCString = Date.prototype.toUTCString;
let lastSecond = NaN;
let lastText = '';

/* Of what Object.prototype.toString calls a Date: one that is, and is written as any other */
const isPlainDate = (date) => date.toUTCString === toUTCString && date[Symbol.toStringTag] === undefined;

function utcOf(date) {
    const second = Math.floor(getTime.call(date) / 1000);
    if (second !== lastSecond) {
        lastText = toUTCString.call(date);
        lastSecond = second;
    }
    return lastText;
}

function serialize(name, val, options) {
    const encode = (options && options.encode) || encodeURIComponent;
    if (typeof encode !== 'function') throw new TypeError('option encode is invalid');
    if (!(typeof name === 'string' ? isToken(name) : cookieNameRegExp.test(name))) throw new TypeError('argument name is invalid');
    const value = encode === encodeURIComponent && UNRESERVED.test(val) ? val : encode(val);
    /* what encodeURIComponent returns is always cookie-octets */
    if (encode !== encodeURIComponent && !cookieValueRegExp.test(value)) throw new TypeError('argument val is invalid');
    let str = name + '=' + value;
    if (!options) return str;

    if (options.maxAge != null) {
        const maxAge = Math.floor(options.maxAge);
        if (!isFinite(maxAge)) throw new TypeError('option maxAge is invalid');
        str += '; Max-Age=' + maxAge;
    }
    const domain = options.domain;
    if (domain) {
        if (!domainValueRegExp.test(domain)) throw new TypeError('option domain is invalid');
        str += '; Domain=' + domain;
    }
    const path = options.path;
    if (path) {
        if (!(typeof path === 'string' ? isPathValue(path) : pathValueRegExp.test(path))) throw new TypeError('option path is invalid');
        str += '; Path=' + path;
    }
    const expires = options.expires;
    if (expires) {
        if (toString.call(expires) !== '[object Date]' || isNaN(expires.valueOf())) throw new TypeError('option expires is invalid');
        str += '; Expires=' + (isPlainDate(expires) ? utcOf(expires) : expires.toUTCString());
    }
    if (options.httpOnly) str += '; HttpOnly';
    if (options.secure) str += '; Secure';
    if (options.partitioned) str += '; Partitioned';
    if (options.priority) {
        const priority = typeof options.priority === 'string' ? options.priority.toLowerCase() : options.priority;
        if (priority === 'low') str += '; Priority=Low';
        else if (priority === 'medium') str += '; Priority=Medium';
        else if (priority === 'high') str += '; Priority=High';
        else throw new TypeError('option priority is invalid');
    }
    if (options.sameSite) {
        const sameSite = typeof options.sameSite === 'string' ? options.sameSite.toLowerCase() : options.sameSite;
        if (sameSite === true || sameSite === 'strict') str += '; SameSite=Strict';
        else if (sameSite === 'lax') str += '; SameSite=Lax';
        else if (sameSite === 'none') str += '; SameSite=None';
        else throw new TypeError('option sameSite is invalid');
    }
    return str;
}

/* Whether what serialize() has made of this name and these options, its own object, can only have characters of a header
 * field: it has checked each text, and an object may give another one the second time */
const isPlain = (name, options) => typeof name === 'string' && typeof options.path === 'string' && !options.encode
    && (!options.domain || typeof options.domain === 'string') && (!options.expires || isPlainDate(options.expires));

exports.parse = parse;
exports.mayHavePrefixed = () => lastPrefixed;
exports.serialize = serialize;
exports.isPlain = isPlain;
