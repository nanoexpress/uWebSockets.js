'use strict';

/* qs@6.17.2: query strings with nested objects and arrays. parse() reads a string (or copies an object) as
 * qs does, limits, prototype guards and quirks included; stringify() writes one; formats are its formats.
 *
 * parse() of a string goes one of two ways. When the options reshape neither keys nor values (default decoder,
 * no comma lists, no charset sentinel, no dots in keys) and no two keys meet in a way that takes a rule of qs,
 * the pairs go straight into the result in one pass. Otherwise as qs does: the pairs are collected and
 * duplicates combined, then each key is split into segments and merged into the result, walked in directly
 * while its segments are plain names over plain objects. */

const has = Object.prototype.hasOwnProperty;
const toStr = Object.prototype.toString;
const isArray = Array.isArray;
const { Buffer } = require('buffer');
const isBun = process.versions.bun !== undefined;

/* ---- formats ---- */

const replace = String.prototype.replace;
const percentTwenties = /%20/g;

const formats = {
    default: 'RFC3986',
    formatters: {
        RFC1738: function (value) {
            return replace.call(value, percentTwenties, '+');
        },
        RFC3986: function (value) {
            return String(value);
        },
        WHATWG: function (value) {
            return replace.call(value, percentTwenties, '+');
        },
    },
    RFC1738: 'RFC1738',
    RFC3986: 'RFC3986',
    WHATWG: 'WHATWG',
};

/* ---- what parse and merge share ---- */

/* Objects made here that stand for something else: an object for an array past arrayLimit (with its highest
 * index), a container made by a strictMerge conflict (with its highest index), and an overflow object that
 * began as an object or holds a named key. */
const overflows = new WeakMap();
const conflicts = new WeakMap();
const namedOverflows = new WeakSet();

const markOverflow = (obj, maxIndex) => {
    overflows.set(obj, maxIndex);
    return obj;
};
const isOverflow = (obj) => overflows.has(obj);
const markConflict = (obj, maxIndex) => {
    conflicts.set(obj, maxIndex);
    return obj;
};

const arrayLimitError = (limit) => new RangeError('Array limit exceeded. Only ' + limit + ' element' + (limit === 1 ? '' : 's') + ' allowed in an array.');

const isIndexKey = (key) => {
    const index = parseInt(key, 10);
    return String(index) === key && index >= 0;
};

/* the indices of an array that hold elements: parsed arrays are sparse until compacted */
const arrayIndices = (arr) => {
    const keys = Object.keys(arr);
    const indices = [];
    for (let i = 0; i < keys.length; ++i) {
        const index = parseInt(keys[i], 10);
        if (String(index) === keys[i] && index >= 0 && index < arr.length) indices.push(index);
    }
    return indices;
};

const arrayToObject = (source, options) => {
    const obj = options && options.plainObjects ? { __proto__: null } : {};
    const indices = arrayIndices(source);
    for (let i = 0; i < indices.length; ++i) {
        if (typeof source[indices[i]] !== 'undefined') obj[indices[i]] = source[indices[i]];
    }
    return obj;
};

/* '__proto__' as an own data property, not the setter */
const setProperty = (obj, key, value) => {
    if (key === '__proto__') Object.defineProperty(obj, key, { configurable: true, enumerable: true, value, writable: true });
    else obj[key] = value;
};

const maxNumericIndex = (obj, min) => {
    let max = min;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; ++i) {
        const num = parseInt(keys[i], 10);
        if (String(num) === keys[i] && num > max) max = num;
    }
    return max;
};

const countElements = (arr) => {
    let count = 0;
    for (let i = 0; i < arr.length; ++i) if (has.call(arr, i)) count += 1;
    return count;
};

const limitedPair = (first, second, options) => {
    const pair = [first, second];
    if (options && typeof options.arrayLimit === 'number' && pair.length > options.arrayLimit) {
        if (options.throwOnLimitExceeded) throw arrayLimitError(options.arrayLimit);
        return markOverflow(arrayToObject(pair, options), 1);
    }
    return pair;
};

/* a Date, a RegExp, a Buffer or another built-in object: a value, like a primitive */
const isOpaqueObject = (value) => !!value && typeof value === 'object' && !isArray(value) && toStr.call(value) !== '[object Object]';

/* an array (or overflow object) merged into an overflow object: free indices take the values, objects at a
 * taken index merge, anything else goes after the highest index */
const mergeIntoOverflow = (target, source, options, merging) => {
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const item = source[key];
        if (has.call(target, key)) {
            const targetItem = target[key];
            if (targetItem && typeof targetItem === 'object' && item && typeof item === 'object') {
                setProperty(target, key, merge(targetItem, item, options, merging));
            } else {
                const next = overflows.get(target) + 1;
                target[next] = item;
                overflows.set(target, next);
            }
        } else {
            setProperty(target, key, item);
            if (!isIndexKey(key)) namedOverflows.add(target);
            else if (parseInt(key, 10) > overflows.get(target)) overflows.set(target, parseInt(key, 10));
        }
    }
    return target;
};

/* the overflow object to merge an array-like source into, converting an array target; nothing when the
 * pair is not two array-likes */
const arrayLikeOverflowTarget = (target, source, options) => {
    if (!isArray(source)) {
        if (!isOverflow(source) || conflicts.has(target)) return undefined;
        if (isArray(target)) return markOverflow(arrayToObject(target, options), target.length - 1);
    }
    return isOverflow(target) && !namedOverflows.has(target) ? target : undefined;
};

/* object input may be cyclic: a pair already being merged is skipped */
const mergeOnce = (target, source, options, merging) => {
    const inProgress = merging.get(target) || [];
    for (let i = 0; i < inProgress.length; i++) if (inProgress[i] === source) return target;
    inProgress[inProgress.length] = source;
    merging.set(target, inProgress);
    const merged = merge(target, source, options, merging, true);
    inProgress.length -= 1;
    return merged;
};

function merge(target, source, options, merging, entered) {
    if (typeof source === 'undefined') return target;

    /* a value (null, '', 0 and false included) */
    if (source === null || (typeof source !== 'object' && typeof source !== 'function') || isOpaqueObject(source)) {
        if (isArray(target)) {
            const nextIndex = target.length;
            if (options && typeof options.arrayLimit === 'number' && target.length >= options.arrayLimit && countElements(target) >= options.arrayLimit) {
                if (options.throwOnLimitExceeded) throw arrayLimitError(options.arrayLimit);
                return markOverflow(arrayToObject(target.concat(source), options), nextIndex);
            }
            target[nextIndex] = source;
        } else if (target && typeof target === 'object' && !isOpaqueObject(target)) {
            if (isOverflow(target)) {
                const next = overflows.get(target) + 1;
                target[next] = source;
                overflows.set(target, next);
            } else if (options && options.strictMerge && conflicts.has(target)) {
                const next = conflicts.get(target) + 1;
                if (options.throwOnLimitExceeded && typeof options.arrayLimit === 'number' && next >= options.arrayLimit) throw arrayLimitError(options.arrayLimit);
                target[next] = source;
                conflicts.set(target, next);
            } else if (options && options.strictMerge) {
                const conflict = limitedPair(target, source, options);
                return isArray(conflict) ? markConflict(conflict, 1) : conflict;
            } else if (isOpaqueObject(source)) {
                return limitedPair(target, source, options);
            } else if (source !== null && source !== ''
                && ((options && (options.plainObjects || options.allowPrototypes)) || !has.call(Object.prototype, source))) {
                target[source] = true;
            }
        } else {
            return limitedPair(target, source, options);
        }
        return target;
    }

    /* an object merged into a value */
    if (!target || typeof target !== 'object' || isOpaqueObject(target)) {
        if (isOverflow(source)) {
            /* the target goes at 0; a source holding 0 is an appended list and moves up by one */
            const shift = has.call(source, 0) ? 1 : 0;
            const sourceKeys = Object.keys(source);
            const result = options && options.plainObjects ? { __proto__: null, 0: target } : { 0: target };
            for (let m = 0; m < sourceKeys.length; m++) result[parseInt(sourceKeys[m], 10) + shift] = source[sourceKeys[m]];
            return markOverflow(result, overflows.get(source) + shift);
        }
        const combined = [target].concat(source);
        if (options && typeof options.arrayLimit === 'number' && countElements(combined) > options.arrayLimit) {
            if (options.throwOnLimitExceeded) throw arrayLimitError(options.arrayLimit);
            return markOverflow(arrayToObject(combined, options), combined.length - 1);
        }
        if (options && options.strictMerge && !isArray(source)) markConflict(combined, combined.length - 1);
        return combined;
    }

    if (merging && !entered) return mergeOnce(target, source, options, merging);

    const overflowTarget = arrayLikeOverflowTarget(target, source, options);
    if (overflowTarget) return mergeIntoOverflow(overflowTarget, source, options, merging);

    const mergeTarget = isArray(target) && !isArray(source) ? arrayToObject(target, options) : target;
    if (mergeTarget !== target && conflicts.has(target)) markConflict(mergeTarget, target.length - 1);

    if (isArray(target) && isArray(source)) {
        const keys = Object.keys(source);
        for (let k = 0; k < keys.length; k++) {
            const i = keys[k];
            const item = source[i];
            if (has.call(target, i)) {
                const targetItem = target[i];
                if (targetItem && typeof targetItem === 'object' && item && typeof item === 'object') target[i] = merge(targetItem, item, options, merging);
                else target[target.length] = item;
            } else {
                target[i] = item;
            }
        }
        if (options && typeof options.arrayLimit === 'number' && target.length > options.arrayLimit && countElements(target) > options.arrayLimit) {
            if (options.throwOnLimitExceeded) throw arrayLimitError(options.arrayLimit);
            return markOverflow(arrayToObject(target, options), target.length - 1);
        }
        return target;
    }

    const acc = mergeTarget;
    const keys = Object.keys(source);
    for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        const value = source[key];
        if (has.call(acc, key)) setProperty(acc, key, merge(acc[key], value, options, merging));
        else setProperty(acc, key, value);
        if (isOverflow(source) && !isOverflow(acc)) markOverflow(acc, maxNumericIndex(acc, overflows.get(source)));
        if (isOverflow(acc)) {
            namedOverflows.add(acc);
            if (isIndexKey(key) && parseInt(key, 10) > overflows.get(acc)) overflows.set(acc, parseInt(key, 10));
        }
        if (conflicts.has(acc)) {
            const conflictKey = parseInt(key, 10);
            if (String(conflictKey) === key && conflictKey > conflicts.get(acc)) conflicts.set(acc, conflictKey);
        }
    }
    return acc;
}

const isPrimitive = (value) => value === null || (typeof value !== 'object' && typeof value !== 'function');

/* an overflow object's values appended the way concat spreads an array */
const appendOverflow = (target, offset, source) => {
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; ++i) target[offset + parseInt(keys[i], 10)] = source[keys[i]];
    return markOverflow(target, offset + overflows.get(source));
};

function combine(a, b, arrayLimit, plainObjects, throwOnLimitExceeded) {
    if (isOverflow(a)) {
        if (throwOnLimitExceeded) throw arrayLimitError(arrayLimit);
        if (isOverflow(b)) return appendOverflow(a, overflows.get(a) + 1, b);
        /* b spread one level, as concat would */
        const bValues = isArray(b) ? b : [b];
        let newIndex = overflows.get(a);
        for (let i = 0; i < bValues.length; ++i) {
            newIndex += 1;
            a[newIndex] = bValues[i];
        }
        overflows.set(a, newIndex);
        return a;
    }
    if (isOverflow(b)) {
        const head = [].concat(a);
        return appendOverflow(arrayToObject(head, { plainObjects }), head.length, b);
    }
    const result = isPrimitive(a) && isPrimitive(b) ? [a, b] : [].concat(a, b);
    if (result.length > arrayLimit) {
        if (throwOnLimitExceeded) throw arrayLimitError(arrayLimit);
        return markOverflow(arrayToObject(result, { plainObjects }), result.length - 1);
    }
    return result;
}

/* Arrays without their holes and undefined elements. Each array is replaced by a copy, deepest first; an
 * object reached twice is visited once, so only its first place gets the copy. */
function compact(value) {
    const queue = [{ obj: { o: value }, prop: 'o' }];
    const refs = new Set();
    for (let i = 0; i < queue.length; ++i) {
        const item = queue[i];
        const obj = item.obj[item.prop];
        const keys = Object.keys(obj);
        for (let j = 0; j < keys.length; ++j) {
            const val = obj[keys[j]];
            if (typeof val === 'object' && val !== null && !refs.has(val)) {
                queue.push({ obj, prop: keys[j] });
                refs.add(val);
            }
        }
    }
    while (queue.length > 1) {
        const item = queue.pop();
        const obj = item.obj[item.prop];
        if (isArray(obj)) {
            const compacted = [];
            const indices = arrayIndices(obj);
            for (let j = 0; j < indices.length; ++j) {
                if (typeof obj[indices[j]] !== 'undefined') compacted.push(obj[indices[j]]);
            }
            item.obj[item.prop] = compacted;
        }
    }
    return value;
}

/* compact() of what the default decoder's strings were put in: nothing is in two places there, so nothing has to be
 * remembered, and each array can go before what is in it */
function compactTree(root) {
    const containers = [root];
    for (const container of containers) {
        for (const key of Object.keys(container)) {
            let value = container[key];
            if (typeof value !== 'object' || value === null) continue;
            /* (a hole reads as undefined) */
            if (isArray(value) && value.includes(undefined)) container[key] = value = arrayIndices(value).map((index) => value[index]);
            containers.push(value);
        }
    }
    return root;
}

const BRACKET_OPEN = /%5B/gi;
const BRACKET_CLOSE = /%5D/gi;
const withBrackets = (str) => str.replace(BRACKET_OPEN, '[').replace(BRACKET_CLOSE, ']');

const PLUS = /\+/g;
const LATIN1_ESCAPE = /%[0-9a-f]{2}/gi;

/* the value of each hexadecimal digit, by its byte */
const HEX = new Int8Array(256).fill(-1);
for (let i = 0; i < 16; ++i) HEX[i.toString(16).charCodeAt(0)] = HEX[i.toString(16).toUpperCase().charCodeAt(0)] = i;

/* the byte that the escape at `at` stands for, less than 0 for none */
const escapedByte = (bytes, at) => (at + 2 < bytes.length && bytes[at] === 0x25 ? (HEX[bytes[at + 1]] << 4) | HEX[bytes[at + 2]] : -1);

/* How many escapes, from the one at `at` on, are one character of UTF-8 past ASCII; 0 when they are none, as
 * decodeURIComponent() has it */
function escapedLength(bytes, at) {
    const first = escapedByte(bytes, at);
    if (first < 0xC2 || first > 0xF4) return 0;
    /* no form longer than it needs to be, no surrogate and nothing past U+10FFFF */
    const second = escapedByte(bytes, at + 3);
    if (second < (first === 0xE0 ? 0xA0 : first === 0xF0 ? 0x90 : 0x80) || second > (first === 0xED ? 0x9F : first === 0xF4 ? 0x8F : 0xBF)) return 0;
    const length = first < 0xE0 ? 2 : first < 0xF0 ? 3 : 4;
    for (let i = 2; i < length; ++i) if ((escapedByte(bytes, at + i * 3) & -0x40) !== 0x80) return 0;
    return length;
}

/* The longest form for decodeParts(), and the bytes of the one it is at, of up to three for a character: a Buffer for each form
 * would stay outside the heap until the next collection, and take more memory than the strings it saves */
const MAX_DECODED = 16 * 1024;
let formBytes = null;

/* A form with '+' as a space and its escapes, of UTF-8, decoded, with `separator` (a byte) in the place of each "&", to tell it from
 * those that were escaped. undefined where the result would not tell: that byte in a key or value, or an escaped "=" in a key.
 * A key or a value with a malformed escape stays as it is but for the '+' and its brackets. One loop over the bytes, where
 * decode() is a call for each part and an exception for each malformed one */
function decodeParts(str, separator) {
    formBytes ??= Buffer.allocUnsafeSlow(MAX_DECODED * 3);
    const decoded = formBytes.subarray(0, formBytes.write(str));
    const { length } = decoded;
    /* the same for both: what is decoded is never longer than what was read, until a part has to be read again */
    let bytes = decoded;
    let size = 0;
    /* where the key or value began in both, and whether it is left as it is */
    let start = 0;
    let decodedStart = 0;
    let isMalformed = false;
    let inKey = true;
    for (let i = 0; i < length; ++i) {
        const byte = bytes[i];
        /* (past "=", the last byte that means something) */
        if (byte > 0x3D) {
            decoded[size++] = byte;
            continue;
        }
        if (byte === 0x25) {
            const escaped = escapedByte(bytes, i);
            if (isMalformed ? escaped === 0x5B || escaped === 0x5D : escaped >= 0 && escaped < 0x80) {
                if (escaped === separator || (escaped === 0x3D && inKey)) return undefined;
                decoded[size++] = escaped;
                i += 2;
                continue;
            }
            if (!isMalformed) {
                const escapes = escapedLength(bytes, i);
                if (escapes === 0) {
                    isMalformed = true;
                    if (bytes === decoded) bytes = Buffer.from(str);
                    i = start - 1;
                    size = decodedStart;
                    continue;
                }
                for (let j = 0; j < escapes; ++j, i += 3) decoded[size++] = escapedByte(bytes, i);
                --i;
                continue;
            }
        }
        if (byte === 0x26 || (byte === 0x3D && inKey)) {
            inKey = byte === 0x26;
            isMalformed = false;
            decoded[size++] = inKey ? separator : byte;
            start = i + 1;
            decodedStart = size;
            continue;
        }
        if (byte === separator) return undefined;
        decoded[size++] = byte === 0x2B ? 0x20 : byte;
    }
    return decoded.toString('utf8', 0, size);
}

/* A value cut from what decodeParts() gave, which an application may keep long after the request: without the rest of the form.
 * V8 copies one of less than 13 characters itself */
const ownValue = (value) => (value.length < 13 ? value : (' ' + value).slice(1));

/* Whether decodeParts(), which costs by the byte, is the way that takes less: with escapes close to each other and in short
 * parts. Else each part that has one is decoded by itself. Looks at one escape in 32 characters, and ends at the first long part
 * and as soon as they are too few. Not on Bun, whose peak of memory with many clients grew by it. The brackets of a key do not count: splitKey() knows the key as it stands */
function hasShortEscapes(str) {
    const { length } = str;
    /* (of a few fields it saves less than it takes to look) */
    if (isBun || length < 300 || length > MAX_DECODED) return false;
    let seen = 0;
    for (let at = str.indexOf('%'), next; at !== -1; at = str.indexOf('%', next)) {
        if (at > (seen + 1) * 46) return false;
        if (str.startsWith('5B', at + 1)) {
            next = str.indexOf('=', at);
            if (next === -1) return false;
            continue;
        }
        next = at + 32;
        const end = str.indexOf('&', at);
        if ((end === -1 ? length : end) - at > 80) return false;
        ++seen;
    }
    return seen * 46 >= length;
}

/* the default decoder: '+' is a space, then percent-decoding (as escape sequences of bytes for
 * iso-8859-1); malformed UTF-8 leaves the string as it is, but for its brackets, which parse() decodes first */
function decode(str, defaultDecoder, charset) {
    if (typeof str === 'string' && str.indexOf('%') === -1) return str.indexOf('+') === -1 ? str : str.replace(PLUS, ' ');
    const strWithoutPlus = str.replace(PLUS, ' ');
    if (charset === 'iso-8859-1') return strWithoutPlus.replace(LATIN1_ESCAPE, unescape);
    try {
        return decodeURIComponent(strWithoutPlus);
    } catch (e) {
        return withBrackets(strWithoutPlus);
    }
}

const maybeMap = (val, fn) => {
    if (!isArray(val)) return fn(val);
    const mapped = [];
    for (let i = 0; i < val.length; i += 1) mapped.push(fn(val[i]));
    return mapped;
};

const isRegExp = (obj) => toStr.call(obj) === '[object RegExp]';

const isBuffer = (obj) => !!obj && typeof obj === 'object' && !!(obj.constructor && typeof obj.constructor.isBuffer === 'function' && obj.constructor.isBuffer(obj));

/* ---- parse ---- */

const parseDefaults = {
    allowDots: false,
    allowEmptyArrays: false,
    allowPrototypes: false,
    allowSparse: false,
    arrayLimit: 20,
    charset: 'utf-8',
    charsetSentinel: false,
    comma: false,
    decodeDotInKeys: false,
    decoder: decode,
    delimiter: '&',
    depth: 5,
    duplicates: 'combine',
    ignoreQueryPrefix: false,
    interpretNumericEntities: false,
    parameterLimit: 1000,
    parseArrays: true,
    plainObjects: false,
    strictDepth: false,
    strictMerge: true,
    strictNullHandling: false,
    throwOnLimitExceeded: false,
};

function normalizeParseOptions(opts) {
    if (!opts) return parseDefaults;
    if (typeof opts.allowEmptyArrays !== 'undefined' && typeof opts.allowEmptyArrays !== 'boolean') {
        throw new TypeError('`allowEmptyArrays` option can only be `true` or `false`, when provided');
    }
    if (typeof opts.decodeDotInKeys !== 'undefined' && typeof opts.decodeDotInKeys !== 'boolean') {
        throw new TypeError('`decodeDotInKeys` option can only be `true` or `false`, when provided');
    }
    if (opts.decoder !== null && typeof opts.decoder !== 'undefined' && typeof opts.decoder !== 'function') {
        throw new TypeError('Decoder has to be a function.');
    }
    if (typeof opts.charset !== 'undefined' && opts.charset !== 'utf-8' && opts.charset !== 'iso-8859-1') {
        throw new TypeError('The charset option must be either utf-8, iso-8859-1, or undefined');
    }
    if (typeof opts.throwOnLimitExceeded !== 'undefined' && typeof opts.throwOnLimitExceeded !== 'boolean') {
        throw new TypeError('`throwOnLimitExceeded` option must be a boolean');
    }
    const charset = typeof opts.charset === 'undefined' ? parseDefaults.charset : opts.charset;
    const duplicates = typeof opts.duplicates === 'undefined' ? parseDefaults.duplicates : opts.duplicates;
    if (duplicates !== 'combine' && duplicates !== 'first' && duplicates !== 'last') {
        throw new TypeError('The duplicates option must be either combine, first, or last');
    }
    const allowDots = typeof opts.allowDots === 'undefined' ? opts.decodeDotInKeys === true ? true : parseDefaults.allowDots : !!opts.allowDots;
    return {
        allowDots,
        allowEmptyArrays: typeof opts.allowEmptyArrays === 'boolean' ? !!opts.allowEmptyArrays : parseDefaults.allowEmptyArrays,
        allowPrototypes: typeof opts.allowPrototypes === 'boolean' ? opts.allowPrototypes : parseDefaults.allowPrototypes,
        allowSparse: typeof opts.allowSparse === 'boolean' ? opts.allowSparse : parseDefaults.allowSparse,
        arrayLimit: typeof opts.arrayLimit === 'number' ? opts.arrayLimit : parseDefaults.arrayLimit,
        charset,
        charsetSentinel: typeof opts.charsetSentinel === 'boolean' ? opts.charsetSentinel : parseDefaults.charsetSentinel,
        comma: typeof opts.comma === 'boolean' ? opts.comma : parseDefaults.comma,
        decodeDotInKeys: typeof opts.decodeDotInKeys === 'boolean' ? opts.decodeDotInKeys : parseDefaults.decodeDotInKeys,
        decoder: typeof opts.decoder === 'function' ? opts.decoder : parseDefaults.decoder,
        delimiter: typeof opts.delimiter === 'string' || isRegExp(opts.delimiter) ? opts.delimiter : parseDefaults.delimiter,
        depth: typeof opts.depth === 'number' || opts.depth === false ? +opts.depth : parseDefaults.depth,
        duplicates,
        ignoreQueryPrefix: opts.ignoreQueryPrefix === true,
        interpretNumericEntities: typeof opts.interpretNumericEntities === 'boolean' ? opts.interpretNumericEntities : parseDefaults.interpretNumericEntities,
        parameterLimit: typeof opts.parameterLimit === 'number' ? opts.parameterLimit : parseDefaults.parameterLimit,
        parseArrays: opts.parseArrays !== false,
        plainObjects: typeof opts.plainObjects === 'boolean' ? opts.plainObjects : parseDefaults.plainObjects,
        strictDepth: typeof opts.strictDepth === 'boolean' ? !!opts.strictDepth : parseDefaults.strictDepth,
        strictMerge: typeof opts.strictMerge === 'boolean' ? !!opts.strictMerge : parseDefaults.strictMerge,
        strictNullHandling: typeof opts.strictNullHandling === 'boolean' ? opts.strictNullHandling : parseDefaults.strictNullHandling,
        throwOnLimitExceeded: typeof opts.throwOnLimitExceeded === 'boolean' ? opts.throwOnLimitExceeded : false,
    };
}

const REPLACEMENT_CHARACTER = String.fromCharCode(0xFFFD);
const NUMERIC_ENTITY = /&#(\d+);(?=(?:&#(\d+);)?)/g;

/* &#NNNN; as the character (iso-8859-1 forms write characters outside latin1 so); a surrogate pair written
 * as two entities is one character, a lone surrogate or a number past U+10FFFF is U+FFFD */
const interpretNumericEntities = (str) => {
    let skipLowSurrogate = false;
    return str.replace(NUMERIC_ENTITY, ($0, numberStr, nextStr) => {
        if (skipLowSurrogate) {
            skipLowSurrogate = false;
            return '';
        }
        let c = parseInt(numberStr, 10);
        if (c > 0x10FFFF) return REPLACEMENT_CHARACTER;
        if (c > 0xFFFF) {
            c -= 0x10000;
            return String.fromCharCode(0xD800 | (c >> 10), 0xDC00 | (c & 0x3FF));
        }
        if (c >= 0xD800 && c <= 0xDFFF) {
            const next = nextStr ? parseInt(nextStr, 10) : 0;
            if (c <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
                skipLowSurrogate = true;
                return String.fromCharCode(c, next);
            }
            return REPLACEMENT_CHARACTER;
        }
        return String.fromCharCode(c);
    });
};

/* a comma list (with comma), and the arrayLimit check when values are added to an array */
const parseArrayValue = (val, options, currentArrayLength) => {
    if (val && typeof val === 'string' && options.comma && val.indexOf(',') > -1) {
        if (options.throwOnLimitExceeded) {
            let commaCount = 0;
            for (let commaIndex = val.indexOf(','); commaIndex > -1; commaIndex = val.indexOf(',', commaIndex + 1)) {
                commaCount += 1;
                if (commaCount >= options.arrayLimit) throw arrayLimitError(options.arrayLimit);
            }
        }
        return val.split(',');
    }
    if (options.throwOnLimitExceeded && currentArrayLength >= options.arrayLimit && currentArrayLength > 0) throw arrayLimitError(options.arrayLimit);
    return val;
};

/* a duplicate key's value added to the earlier ones: in place into an array this parse made (listed in
 * `made`) while it fits, through combine() otherwise */
const combineDuplicate = (existing, val, made, options) => {
    if (typeof val === 'string' && isArray(existing) && existing.length < options.arrayLimit && made.has(existing)) {
        existing[existing.length] = val;
        return existing;
    }
    const values = isArray(val) ? val : [val];
    if (isArray(existing) && made.has(existing) && !isOverflow(val) && existing.length + values.length <= options.arrayLimit) {
        const offset = existing.length;
        for (let i = 0; i < values.length; ++i) if (has.call(values, i)) existing[offset + i] = values[i];
        existing.length = offset + values.length;
        return existing;
    }
    const combined = combine(existing, val, options.arrayLimit, options.plainObjects, options.throwOnLimitExceeded);
    made.add(combined);
    return combined;
};

const ISO_SENTINEL = 'utf8=%26%2310003%3b';
const UTF8_SENTINEL = 'utf8=%e2%9c%93';

/* allowDots: a.b as a[b], for dots outside brackets only */
const topLevelDotsToBrackets = (key) => {
    let result = '';
    let depth = 0;
    for (let i = 0; i < key.length; i += 1) {
        const cu = key.charCodeAt(i);
        if (cu === 0x5B) {
            depth += 1;
            result += '[';
        } else if (cu === 0x5D) {
            if (depth > 0) depth -= 1;
            result += ']';
        } else if (cu === 0x2E && depth === 0 && i + 1 < key.length && key.charCodeAt(i + 1) !== 0x2E && key.charCodeAt(i + 1) !== 0x5B) {
            let j = i + 1;
            while (j < key.length && key.charCodeAt(j) !== 0x2E && key.charCodeAt(j) !== 0x5B) j += 1;
            result += '[' + key.slice(i + 1, j) + ']';
            i = j - 1;
        } else {
            result += key.charAt(i);
        }
    }
    return result;
};

const DOT_ESCAPE_LOWER = /%2e/g;
const DOT_ESCAPE = /%2E/gi;

/* The key of the last string that had one key only, as the string V8 keeps for the name of that property
 * (Object.keys() gives it). A new property is stored into a prototype-less object through a cache that
 * knows one key by identity: a key cut from the string is never that one, the cache is filled again, and
 * each time V8 puts the optimization of the function off. A server whose requests all bring the same one
 * key (filter[id]=42) would keep parseValues() out of optimized code for good; given this string, the
 * cache holds. With a second key V8 stops comparing, and there is nothing to do */
let lastKey = '';
/* (the longest kept: some 2 kB, not what a large body may bring) */
const MAX_LAST_KEY = 1024;

/* the pairs, decoded, duplicates combined (or the first or last kept), into a prototype-less object */
function parseValues(cleanStr, rawStr, options) {
    const obj = { __proto__: null };
    let made;
    const limit = options.parameterLimit === Infinity ? undefined : options.parameterLimit;
    const splitLimit = options.throwOnLimitExceeded && typeof limit !== 'undefined' ? limit + 1 : limit;
    const parts = cleanStr.split(options.delimiter, splitLimit);

    /* only a literal ']=' still ends a key after the first '=': the raw string is split when a part needs it */
    let rawParts;
    const hasLiteralBracketEquals = (index) => {
        if (!rawParts) rawParts = rawStr.split(options.delimiter, splitLimit);
        return rawParts.length !== parts.length || rawParts[index].indexOf(']=') !== -1;
    };

    if (options.throwOnLimitExceeded && typeof limit !== 'undefined' && parts.length > limit) {
        throw new RangeError('Parameter limit exceeded. Only ' + limit + ' parameter' + (limit === 1 ? '' : 's') + ' allowed.');
    }

    let skipIndex = -1;
    let charset = options.charset;
    if (options.charsetSentinel) {
        for (let i = 0; i < parts.length; ++i) {
            if (parts[i].indexOf('utf8=') === 0) {
                const sentinel = parts[i].toLowerCase();
                if (sentinel === UTF8_SENTINEL) charset = 'utf-8';
                else if (sentinel === ISO_SENTINEL) charset = 'iso-8859-1';
                skipIndex = i;
                break;
            }
        }
    }

    const decoder = options.decoder;
    const decodeValue = (encodedVal) => decoder(encodedVal, decode, charset, 'value');
    for (let i = 0; i < parts.length; ++i) {
        if (i === skipIndex) continue;
        const part = parts[i];

        /* ']=' lets a bracket group hold '=' (a[>=]=23), but only a group opened before the first '=' */
        const equalsPos = part.indexOf('=');
        const bracketEqualsPos = part.indexOf(']=');
        const pos = bracketEqualsPos === -1
            || bracketEqualsPos + 1 === equalsPos
            || (part.lastIndexOf('[', equalsPos) === -1 && !hasLiteralBracketEquals(i))
            ? equalsPos
            : bracketEqualsPos + 1;

        const keyEnd = pos === -1 ? part.length : pos;
        const isEmptyBracketKey = keyEnd > 1 && part.slice(keyEnd - 2, keyEnd) === '[]';

        let key;
        let val;
        if (pos === -1) {
            key = decoder(part, decode, charset, 'key');
            if (key === null) continue;
            val = options.strictNullHandling ? null : '';
        } else {
            key = decoder(part.slice(0, pos), decode, charset, 'key');
            if (key === null) continue;
        }

        /* decoded case-insensitively later: one spelling, for duplicates */
        if (typeof key === 'string' && options.decodeDotInKeys) key = key.replace(DOT_ESCAPE_LOWER, '%2E');

        if (pos !== -1) {
            const currentLength = isArray(obj[key]) && (options.duplicates === 'combine' || isEmptyBracketKey) ? obj[key].length : 0;
            val = maybeMap(parseArrayValue(part.slice(pos + 1), options, currentLength), decodeValue);
        }

        if (val && options.interpretNumericEntities && charset === 'iso-8859-1') {
            val = maybeMap(val, (value) => (value ? interpretNumericEntities(String(value)) : value));
        }

        if (isEmptyBracketKey) val = isArray(val) ? [val] : val;

        if (options.comma && isArray(val) && val.length > options.arrayLimit) {
            val = combine([], val, options.arrayLimit, options.plainObjects, options.throwOnLimitExceeded);
        }

        if (key === lastKey) key = lastKey;
        const existing = has.call(obj, key);
        if (existing && (options.duplicates === 'combine' || isEmptyBracketKey)) {
            if (made === undefined) made = new Set();
            obj[key] = combineDuplicate(obj[key], val, made, options);
        } else if (!existing || options.duplicates === 'last') {
            obj[key] = val;
        }
    }
    return obj;
}

const stripWrappingBrackets = (key) => (key.charAt(0) === '[' && key.charAt(key.length - 1) === ']' ? key.slice(1, -1) : key);

/* the index a segment in brackets names, when it is a non-negative integer as String() writes it (such a
 * string starts with a digit); -1 otherwise */
const indexOfSegment = (root, decodedRoot) => {
    const first = decodedRoot.charCodeAt(0);
    if (!(first >= 0x30 && first <= 0x39) || root === decodedRoot) return -1;
    const index = parseInt(decodedRoot, 10);
    return String(index) === decodedRoot ? index : -1;
};

/* the value for chain[from...], innermost first: '[]' an array, an index an array (an overflow object past
 * arrayLimit), a name an object */
function buildChain(chain, from, leaf, options) {
    for (let i = chain.length - 1; i >= from; --i) {
        let obj;
        const root = chain[i];
        if (root === '[]' && options.parseArrays) {
            if (isOverflow(leaf)) {
                obj = leaf;
            } else {
                obj = options.allowEmptyArrays && (leaf === '' || (options.strictNullHandling && leaf === null))
                    ? []
                    : isPrimitive(leaf) && options.arrayLimit >= 1 ? [leaf] : combine([], leaf, options.arrayLimit, options.plainObjects, options.throwOnLimitExceeded);
            }
        } else {
            obj = options.plainObjects ? { __proto__: null } : {};
            const cleanRoot = stripWrappingBrackets(root);
            const decodedRoot = options.decodeDotInKeys ? cleanRoot.replace(DOT_ESCAPE, '.') : cleanRoot;
            const index = options.parseArrays ? indexOfSegment(root, decodedRoot) : -1;
            const isValidArrayIndex = index !== -1;
            if (!options.parseArrays && decodedRoot === '') {
                obj[0] = leaf;
            } else if (isValidArrayIndex && index < options.arrayLimit) {
                obj = [];
                obj[index] = leaf;
            } else if (isValidArrayIndex && options.throwOnLimitExceeded) {
                throw arrayLimitError(options.arrayLimit);
            } else if (isValidArrayIndex) {
                obj[index] = leaf;
                markOverflow(obj, index);
            } else if (decodedRoot !== '__proto__') {
                obj[decodedRoot] = leaf;
            }
        }
        leaf = obj;
    }
    return leaf;
}

/* the name a segment becomes when buildChain makes it an object with one key, or null */
const segmentName = (root, options) => {
    if (root === '[]' && options.parseArrays) return null;
    const cleanRoot = stripWrappingBrackets(root);
    const decodedRoot = options.decodeDotInKeys ? cleanRoot.replace(DOT_ESCAPE, '.') : cleanRoot;
    if (decodedRoot === '__proto__') return null;
    if (!options.parseArrays) return decodedRoot === '' ? null : decodedRoot;
    return indexOfSegment(root, decodedRoot) === -1 ? decodedRoot : null;
};

function parseObject(chain, val, options, valuesParsed) {
    let currentArrayLength = 0;
    if (!valuesParsed && chain.length > 0 && chain[chain.length - 1] === '[]') {
        const parentKey = chain.slice(0, -1).join('');
        currentArrayLength = isArray(val) && val[parentKey] ? val[parentKey].length : 0;
    }
    let leaf = valuesParsed ? val : parseArrayValue(val, options, currentArrayLength);
    if (leaf !== val && isArray(leaf) && leaf.length > options.arrayLimit) {
        leaf = combine([], leaf, options.arrayLimit, options.plainObjects, options.throwOnLimitExceeded);
    }
    return buildChain(chain, 0, leaf, options);
}

/* "a[b][c[]]" -> ['a', '[b]', '[c[]]'], up to depth groups, the rest as one; undefined when a part is a
 * property of Object.prototype that is not allowed */
function splitKeyIntoSegments(originalKey, options) {
    const key = options.allowDots ? topLevelDotsToBrackets(originalKey) : originalKey;

    if (options.depth <= 0) {
        if (!options.plainObjects && !options.allowPrototypes && has.call(Object.prototype, stripWrappingBrackets(key))) return undefined;
        return [key];
    }

    const segments = [];
    const first = key.indexOf('[');
    const parent = first >= 0 ? key.slice(0, first) : key;
    if (parent) {
        if (!options.plainObjects && !options.allowPrototypes && has.call(Object.prototype, parent)) return undefined;
        segments.push(parent);
    }

    const n = key.length;
    let open = first;
    let collected = 0;
    while (open >= 0 && collected < options.depth) {
        /* the bracket group, nested brackets balanced */
        let level = 1;
        let close = -1;
        for (let i = open + 1; i < n; i++) {
            const cu = key.charCodeAt(i);
            if (cu === 0x5B) {
                level += 1;
            } else if (cu === 0x5D && --level === 0) {
                close = i;
                break;
            }
        }
        if (close < 0) {
            /* unterminated: the rest as one literal segment */
            segments.push('[' + key.slice(open) + ']');
            return segments;
        }
        const seg = key.slice(open, close + 1);
        if (!options.plainObjects && !options.allowPrototypes && has.call(Object.prototype, seg.slice(1, -1))) return undefined;
        segments.push(seg);
        collected += 1;
        open = key.indexOf('[', close + 1);
    }

    if (open >= 0) {
        if (options.strictDepth === true) throw new RangeError('Input depth exceeded depth option of ' + options.depth + ' and strictDepth is true');
        segments.push('[' + key.slice(open) + ']');
    }
    return segments;
}

/* a key stored unchanged at the top level */
const isFlatKey = (key, options) => key !== ''
    && key !== '__proto__'
    && key.indexOf('[') === -1
    && (!options.allowDots || key.indexOf('.') === -1)
    && (!options.decodeDotInKeys || key.indexOf('%') === -1)
    && (options.plainObjects || options.allowPrototypes || !has.call(Object.prototype, key));

/* a plain object that merge() would merge key by key without marking it */
const isMergeable = (value) => !!value && typeof value === 'object' && !isArray(value) && toStr.call(value) === '[object Object]'
    && !overflows.has(value) && !conflicts.has(value);

/* Where a segment leads in a container of the result, or null when merge() has to put the rest of the chain there: a
 * name of a plain object, or an index of an array that has nothing there, or something to go on into */
const stepInto = (container, segment, last, options) => {
    if (isMergeable(container)) return segmentName(segment, options);
    if (!isArray(container) || !options.parseArrays || container.length > options.arrayLimit) return null;
    const index = indexOfSegment(segment, stripWrappingBrackets(segment));
    if (index === -1 || !(index + 1 <= options.arrayLimit)) return null;
    return !has.call(container, index) || (!last && !isPrimitive(container[index])) ? index : null;
};

/* The key's value merged into the result, as merge(obj, parseObject(segments, val)) does: walk down as far as
 * the segments lead; the first name or index the result lacks gets the rest of the chain, anything else is
 * merged there. */
function mergeKey(obj, key, val, options) {
    if (!key) return obj;
    const chain = splitKeyIntoSegments(key, options);
    if (!chain) return obj;
    let name = stepInto(obj, chain[0], chain.length === 1, options);
    if (name === null) return merge(obj, buildChain(chain, 0, val, options), options, null);
    let container = obj;
    for (let i = 0; ; i++) {
        const last = i === chain.length - 1;
        if (!has.call(container, name)) {
            container[name] = last ? val : buildChain(chain, i + 1, val, options);
            return obj;
        }
        const next = container[name];
        const nextName = last ? null : stepInto(next, chain[i + 1], i + 2 === chain.length, options);
        if (nextName === null) {
            container[name] = merge(next, last ? val : buildChain(chain, i + 1, val, options), options, null);
            return obj;
        }
        container = next;
        name = nextName;
    }
}

function parseString(cleanStr, rawStr, options) {
    const tempObj = parseValues(cleanStr, rawStr, options);
    let obj = options.plainObjects ? { __proto__: null } : {};
    const keys = Object.keys(tempObj);
    if (keys.length === 1 && keys[0].length <= MAX_LAST_KEY) lastKey = keys[0];
    for (let i = 0; i < keys.length; ++i) {
        const key = keys[i];
        if (isFlatKey(key, options)) obj[key] = has.call(obj, key) ? merge(obj[key], tempObj[key], options) : tempObj[key];
        else obj = mergeKey(obj, key, tempObj[key], options);
    }
    if (options.allowSparse === true) return obj;
    return options.decoder === decode ? compactTree(obj) : compact(obj);
}

/* Keys split by splitKey(), found by their text: the requests of a server bring the same ones, and decoding and splitting a
 * key takes longer than putting its value in place.
 * What is kept: names, never a value, of up to MAX_KEPT_KEY characters, the first PATHS_KEPT that come. A full map takes no
 * more, so that ever new names cost no more than their splitting.
 * When it starts over: after MISSES_MAX keys that it did not have, so that names nobody sends any more do not stay.
 * Why no request can see a name of another: an entry is found only by a key of the same text and says what splitting that
 * key says; nothing lists the entries or gives one to the application */
const PATHS_KEPT = 256;
const MISSES_MAX = 4096;
const MAX_KEPT_KEY = 64;
const paths = new Map();
let misses = 0;
/* An entry has in next the one that followed it the last time, this one the first of a string: mostly the same key follows
 * again, and comparing it in place takes less than cutting it out and looking it up. Only entries of the map are linked, and
 * the links go when it starts over */
const beforeFirst = { text: '', path: null, isPlain: true, next: null };

/* Whether a key is the same decoded */
const isPlainKey = (key) => key.indexOf('%') === -1 && key.indexOf('+') === -1;

/* A key as it stands in the string, with its steps: a[b][0][] -> ['a', 'b', 0, null], the last for []. null for a key that
 * takes the full way: brackets that do not follow each other to its end or are more than depth, a [] that is not the
 * last, __proto__. last: the entry of the key before it */
function splitKey(raw, depth, last) {
    const known = paths.get(raw);
    if (known !== undefined) {
        last.next = known;
        return known;
    }
    if (++misses > MISSES_MAX) {
        misses = 0;
        paths.clear();
        beforeFirst.next = null;
    }
    const isKept = paths.size < PATHS_KEPT && raw.length <= MAX_KEPT_KEY;
    /* a copy that shares nothing with raw, which holds the string it was cut from, a whole body perhaps (JavaScriptCore
     * sees through a concatenation) */
    const own = isKept ? JSON.parse(JSON.stringify(raw)) : raw;
    const key = decode(own);
    let open = key.indexOf('[');
    const path = [open === -1 ? key : key.slice(0, open)];
    if (path[0] === '__proto__' || (open !== -1 && path[0] === '')) return null;
    while (open !== -1) {
        if (!(path.length <= depth)) return null;
        const close = key.indexOf(']', open);
        const next = key.indexOf('[', open + 1);
        if (close === -1 || close + 1 !== (next === -1 ? key.length : next)) return null;
        const segment = key.slice(open + 1, close);
        if (segment === '__proto__' || (segment === '' && next !== -1)) return null;
        const index = indexOfSegment(key, segment);
        path.push(segment === '' ? null : index === -1 ? segment : index);
        open = next;
    }
    const split = { text: own, path, isPlain: isPlainKey(own), next: null };
    if (isKept) {
        paths.set(own, split);
        last.next = split;
    }
    return split;
}

/* The object or array that the last step of a path is a place in, made on the way there when missing. undefined when that
 * takes a rule of qs: an index that is not the next one or past arrayLimit, a place that holds a value or another kind of
 * container.
 * made: the values of repeated keys, lists: the arrays of keys with a [], which qs fills before it merges them */
function containerOf(obj, path, arrayLimit, made, lists) {
    let container = obj;
    for (let i = 1; i < path.length; ++i) {
        const name = path[i - 1];
        const step = path[i];
        let next;
        if (has.call(container, name)) {
            next = container[name];
            if (typeof next !== 'object' || next === null || made?.has(next)) return undefined;
            if (!isArray(next)) {
                if (typeof step !== 'string') return undefined;
            } else if (step === null) {
                if (!lists.has(next) || next.length + 1 > arrayLimit) return undefined;
            } else if (typeof step === 'string' || step > next.length || step + 1 > arrayLimit || lists?.has(next)) {
                return undefined;
            }
        } else {
            if (typeof step === 'string') {
                next = {};
            } else {
                if (step > 0 || !(arrayLimit >= 1)) return undefined;
                next = [];
                if (step === null) lists.add(next);
            }
            container[name] = next;
        }
        container = next;
    }
    return container;
}

const BRACKET_EQUALS = /(?:\]|%5D)=/i;

/* A string in one pass over it: as parseString() but without the string of each part, the intermediate object
 * (the keys keep their order: integer keys first, then the others as they come) and compactTree() (the arrays
 * made here have neither holes nor undefined). undefined when a part needs the full way: a key that splitKey()
 * does not split or containerOf() has no place for, a value where another key made a container, a ']=' after
 * the first '=', a key dropped (with throwOnLimitExceeded) or with a dot (with allowDots).
 * isDecoded: raw is what decodeParts() gave, with delimiter as its separator */
function parseDirectly(raw, options, delimiter, isDecoded) {
    const { charset, duplicates, allowDots, arrayLimit, depth } = options;
    const limit = options.parameterLimit;
    const throwOnLimit = options.throwOnLimitExceeded;
    /* (too many parameters are for parseValues() to refuse) */
    if (throwOnLimit && limit !== Infinity && raw.split(delimiter, limit + 1).length > limit) return undefined;
    const isEncoded = !isDecoded && (raw.indexOf('%') !== -1 || raw.indexOf('+') !== -1);
    /* the options of express.urlencoded() and the query parser */
    const isNested = raw.indexOf('[') !== -1 || (isEncoded && raw.indexOf('%5') !== -1);
    if (isNested && (!options.allowPrototypes || options.plainObjects || allowDots || !options.parseArrays
        || options.allowEmptyArrays || charset !== 'utf-8')) return undefined;

    const obj = options.plainObjects ? { __proto__: null } : {};
    const guarded = !options.plainObjects && !options.allowPrototypes;
    const empty = options.strictNullHandling ? null : '';
    const { length } = raw;
    /* as split() takes its limit */
    const maxParts = limit === Infinity ? length : limit >>> 0;
    let made;
    let lists;
    let last = beforeFirst;
    let equals = raw.indexOf('=');
    for (let start = 0, end, parts = 0; start < length && parts < maxParts; start = end + delimiter.length, ++parts) {
        end = raw.indexOf(delimiter, start);
        if (end === -1) end = length;
        const hasValue = equals !== -1 && equals < end;
        const keyEnd = hasValue ? equals : end;
        let val = empty;
        if (hasValue) {
            val = raw.slice(equals + 1, end);
            equals = raw.indexOf('=', equals + 1);
            if (equals !== -1 && equals < end) {
                if (BRACKET_EQUALS.test(val)) return undefined;
                equals = raw.indexOf('=', end);
            }
            if (isEncoded) val = decode(val, decode, charset);
            else if (isDecoded) val = ownValue(val);
        }
        let container = obj;
        let key;
        let split = isNested ? last.next : null;
        if (split === null || split.text.length !== keyEnd - start || !raw.startsWith(split.text, start) || (isDecoded && !split.isPlain)) {
            key = raw.slice(start, keyEnd);
            split = null;
            if (isNested && (key.indexOf('[') !== -1 || key.indexOf('%') !== -1)) {
                /* (splitKey() would decode it once more) */
                if (isDecoded && !isPlainKey(key)) return undefined;
                split = splitKey(key, depth, last);
                if (split === null) return undefined;
            }
        }
        if (split !== null) {
            const { path } = split;
            if (!(path.length <= depth + 1)) return undefined;
            last = split;
            key = path[path.length - 1];
            if (key === null) lists ??= new Set();
            container = containerOf(obj, path, arrayLimit, made, lists);
            if (container === undefined) return undefined;
            if (key === null) {
                container.push(val);
                continue;
            }
        } else if (isEncoded) {
            key = decode(key, decode, charset);
        }
        if (key === '' || key === '__proto__' || (guarded && has.call(Object.prototype, key))) {
            /* dropped, as parse drops it, unless its value could still throw */
            if (throwOnLimit) return undefined;
            continue;
        }
        if (allowDots && key.indexOf('.') !== -1) return undefined;

        if (!has.call(container, key)) {
            container[key] = val;
            continue;
        }
        const existing = container[key];
        if (typeof existing === 'object' && existing !== null && !made?.has(existing)) return undefined;
        if (duplicates === 'combine') {
            if (made === undefined) made = new Set();
            container[key] = combineDuplicate(existing, val, made, options);
        } else if (duplicates === 'last') {
            container[key] = val;
        }
    }
    return obj;
}

/* the containers of object input copied first: merge and compact change the containers they are given */
const isPlainContainer = (value) => {
    if (!value || typeof value !== 'object') return false;
    if (isArray(value)) return true;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
};

const emptyCopyOf = (value, options) => {
    if (isArray(value)) {
        const arr = [];
        arr.length = value.length;
        return arr;
    }
    return options.plainObjects || Object.getPrototypeOf(value) === null ? { __proto__: null } : {};
};

function copyInput(input, options) {
    const copies = new Map();
    const result = {};
    const queue = [{ source: input, target: result }];
    for (let i = 0; i < queue.length; ++i) {
        const { source, target } = queue[i];
        const keys = Object.keys(source);
        for (let j = 0; j < keys.length; ++j) {
            const value = source[keys[j]];
            if (isPlainContainer(value)) {
                if (!copies.has(value)) {
                    const copy = emptyCopyOf(value, options);
                    copies.set(value, copy);
                    queue.push({ source: value, target: copy });
                }
                setProperty(target, keys[j], copies.get(value));
            } else {
                setProperty(target, keys[j], value);
            }
        }
    }
    return result;
}

function parseInput(input, options) {
    const tempObj = copyInput(input, options);
    let obj = options.plainObjects ? { __proto__: null } : {};
    const merging = new Map();
    const keys = Object.keys(tempObj);
    for (let i = 0; i < keys.length; ++i) {
        const key = keys[i];
        const chain = key ? splitKeyIntoSegments(key, options) : undefined;
        obj = merge(obj, chain ? parseObject(chain, tempObj[key], options, false) : undefined, options, merging);
    }
    return options.allowSparse === true ? obj : compact(obj);
}

/* a delimiter that splits the same before and after %5B and %5D are read as brackets */
const isPlainDelimiter = (delimiter) => typeof delimiter === 'string' && delimiter !== ''
    && delimiter.indexOf('[') === -1 && delimiter.indexOf(']') === -1 && delimiter.indexOf('%') === -1;

const parse = (str, opts) => parseWith(str, normalizeParseOptions(opts));

/* A parse() of one set of options, looked at once, but for the two that a string may bring (not an export: qs has none) */
parse.prepare = (opts) => {
    const options = normalizeParseOptions(opts);
    const { charset: usualCharset, arrayLimit: usualLimit } = options;
    return (str, charset = usualCharset, arrayLimit = usualLimit) => {
        options.charset = charset;
        options.arrayLimit = arrayLimit;
        return parseWith(str, options);
    };
};

/* parse() with options that normalizeParseOptions() gave */
function parseWith(str, options) {
    if (str === '' || str === null || typeof str === 'undefined') return options.plainObjects ? { __proto__: null } : {};
    if (typeof str !== 'string') return parseInput(str, options);
    const raw = options.ignoreQueryPrefix && str.charCodeAt(0) === 0x3F ? str.slice(1) : str;
    if (options.decoder === decode && !options.comma && !options.charsetSentinel && !options.decodeDotInKeys
        && !(options.interpretNumericEntities && options.charset === 'iso-8859-1') && isPlainDelimiter(options.delimiter)) {
        /* all parts decoded at once where that takes less, else one by one */
        if (options.delimiter === '&' && options.charset === 'utf-8' && hasShortEscapes(raw) && raw.isWellFormed()) {
            const separator = raw.indexOf('%26') === -1 ? '&' : '\0';
            const decoded = decodeParts(raw, separator.charCodeAt(0));
            const whole = decoded === undefined ? undefined : parseDirectly(decoded, options, separator, true);
            if (whole !== undefined) return whole;
        }
        const direct = parseDirectly(raw, options, options.delimiter, false);
        if (direct !== undefined) return direct;
    }
    const clean = raw.indexOf('%5') === -1 ? raw : withBrackets(raw);
    return parseString(clean, raw, options);
}

/* ---- stringify ---- */

const hexTable = [];
for (let i = 0; i < 256; ++i) hexTable.push('%' + ((i < 16 ? '0' : '') + i.toString(16)).toUpperCase());

const arrayJoin = Array.prototype.join;
const arrayToString = Array.prototype.toString;

/* What String() or join() can take: an object without a callable toString becomes its primitive valueOf
 * or Object.prototype.toString; arrays are walked as join walks them (copied once an element changes), an
 * array already being joined is '' */
function toCoercible(value, joining) {
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value;
    if (value[Symbol.toPrimitive] != null) return value;
    if (isArray(value) && value.toString === arrayToString && value.join === arrayJoin) {
        const ancestors = joining || new Map();
        if (ancestors.has(value)) return '';
        ancestors.set(value, true);
        let copy;
        for (let i = 0; i < value.length; i += 1) {
            const item = value[i];
            const coerced = toCoercible(item, ancestors);
            if (!copy && coerced !== item) {
                copy = [];
                for (let j = 0; j < i; j += 1) copy[j] = value[j];
            }
            if (copy) copy[i] = coerced;
        }
        ancestors.delete(value);
        return copy || value;
    }
    if (typeof value.toString === 'function') return value;
    const valueOf = value.valueOf;
    if (typeof valueOf === 'function') {
        const primitive = valueOf.call(value);
        if (!primitive || (typeof primitive !== 'object' && typeof primitive !== 'function')) return String(primitive);
    }
    return toStr.call(value);
}

const LATIN1_UNIT = /%u(D[89AB][0-9A-F]{2})%u(D[C-F][0-9A-F]{2})|%u([0-9A-F]{4})/gi;
const latin1Entity = ($0, high, low, unit) => {
    let codePoint;
    if (high) {
        codePoint = 0x10000 + ((parseInt(high, 16) - 0xD800) << 10) + (parseInt(low, 16) - 0xDC00);
    } else {
        codePoint = parseInt(unit, 16);
        if (codePoint >= 0xD800 && codePoint <= 0xDFFF) codePoint = 0xFFFD;
    }
    return '%26%23' + codePoint + '%3B';
};

/* Percent-encoding, UTF-8: letters, digits, '-', '.', '_' and '~' stay (WHATWG encodes '~' and keeps '*',
 * RFC1738 keeps '(' and ')'), a lone surrogate is U+FFFD. iso-8859-1: escape(), characters outside latin1
 * as numeric entities (&#NNNN;), '+' encoded. */
function encode(str, defaultEncoder, charset, kind, format) {
    if (str.length === 0 && (typeof str === 'string' || isArray(str))) return str;
    let string = str;
    if (typeof str === 'symbol') string = Symbol.prototype.toString.call(str);
    else if (typeof str !== 'string') string = String(toCoercible(str));

    if (charset === 'iso-8859-1') return escape(string).replace(LATIN1_UNIT, latin1Entity).replace(PLUS, '%2B');

    const length = string.length;
    let start = 0;
    while (start < length) {
        const c = string.charCodeAt(start);
        if (!((c >= 0x61 && c <= 0x7A) || (c >= 0x41 && c <= 0x5A) || (c >= 0x30 && c <= 0x39) || c === 0x2D || c === 0x2E || c === 0x5F)) break;
        start += 1;
    }
    if (start === length) return string;

    const keepTilde = format !== 'WHATWG';
    const keepStar = format === 'WHATWG';
    const keepParens = format === 'RFC1738';
    const pieces = length >= 1024 ? [] : null;
    let out = string.slice(0, start);
    let run = start;
    for (let i = start; i < length; ++i) {
        let c = string.charCodeAt(i);
        if ((c >= 0x61 && c <= 0x7A) || (c >= 0x41 && c <= 0x5A) || (c >= 0x30 && c <= 0x39) || c === 0x2D || c === 0x2E || c === 0x5F
            || (c === 0x7E && keepTilde) || (c === 0x2A && keepStar) || ((c === 0x28 || c === 0x29) && keepParens)) continue;
        let piece;
        if (c < 0x80) {
            piece = hexTable[c];
        } else if (c < 0x800) {
            piece = hexTable[0xC0 | (c >> 6)] + hexTable[0x80 | (c & 0x3F)];
        } else if (c < 0xD800 || c >= 0xE000) {
            piece = hexTable[0xE0 | (c >> 12)] + hexTable[0x80 | ((c >> 6) & 0x3F)] + hexTable[0x80 | (c & 0x3F)];
        } else {
            const next = string.charCodeAt(i + 1);
            if (c <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
                c = 0x10000 + (((c & 0x3FF) << 10) | (next & 0x3FF));
                piece = hexTable[0xF0 | (c >> 18)] + hexTable[0x80 | ((c >> 12) & 0x3F)] + hexTable[0x80 | ((c >> 6) & 0x3F)] + hexTable[0x80 | (c & 0x3F)];
                i += 1;
            } else {
                piece = '%EF%BF%BD';
            }
        }
        /* the characters kept since the last escape, then this one */
        if (pieces) {
            if (run < i) pieces.push(string.slice(run, c >= 0x10000 ? i - 1 : i));
            pieces.push(piece);
        } else {
            if (run < i) out += string.slice(run, c >= 0x10000 ? i - 1 : i);
            out += piece;
        }
        run = i + 1;
    }
    if (pieces) {
        if (run < length) pieces.push(string.slice(run));
        return out + pieces.join('');
    }
    return run < length ? out + string.slice(run) : out;
}

const arrayPrefixGenerators = {
    brackets: function brackets(prefix) {
        return prefix + '[]';
    },
    comma: 'comma',
    indices: function indices(prefix, key) {
        return prefix + '[' + key + ']';
    },
    repeat: function repeat(prefix) {
        return prefix;
    },
};

const push = Array.prototype.push;
const pushToArray = (arr, valueOrArray) => {
    push.apply(arr, isArray(valueOrArray) ? valueOrArray : [valueOrArray]);
};

const toISO = Date.prototype.toISOString;

/* comma lists join nested arrays into one value: their Dates serialized the same way, an array already
 * being joined as '' */
function serializeJoinedDates(value, serializeDate, ancestors) {
    if (value instanceof Date) return serializeDate(value);
    if (!isArray(value) || value.toString !== arrayToString || value.join !== arrayJoin) return value;
    const joining = ancestors || new Map();
    if (joining.has(value)) return '';
    joining.set(value, true);
    let copy;
    for (let i = 0; i < value.length; i += 1) {
        const serialized = serializeJoinedDates(value[i], serializeDate, joining);
        if (!copy && serialized !== value[i]) {
            copy = [];
            for (let j = 0; j < i; j += 1) copy[j] = value[j];
        }
        if (copy) copy[i] = serialized;
    }
    joining.delete(value);
    return copy || value;
}

const stringifyDefaults = {
    addQueryPrefix: false,
    allowDots: false,
    allowEmptyArrays: false,
    arrayFormat: 'indices',
    charset: 'utf-8',
    charsetSentinel: false,
    commaRoundTrip: false,
    delimiter: '&',
    depth: Infinity,
    encode: true,
    encodeDotInKeys: false,
    encoder: encode,
    encodeValuesOnly: false,
    filter: undefined,
    format: formats.default,
    formatter: formats.formatters[formats.default],
    indices: false,
    serializeDate: function serializeDate(date) {
        return toISO.call(date);
    },
    skipNulls: false,
    strictNullHandling: false,
};

const isNonNullishPrimitive = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'symbol' || typeof v === 'bigint';

/* only an object can be part of a cycle; without a filter function a primitive stays one */
const cannotCycle = (value, filter) => typeof filter !== 'function' && (!value || (typeof value !== 'object' && typeof value !== 'function'));

const encodeKeysOnly = (encoder, encodedValue) => function (str, defaultEncoder, charset, type, format) {
    return type === 'value' && str === encodedValue ? str : encoder(str, defaultEncoder, charset, type, format);
};

const DOT = /\./g;

/* One value under `prefix`: a list of "key=value" strings, or one string for an empty array kept by
 * allowEmptyArrays. `seen` maps each object on the current path to its nearest occurrence; a cycle throws
 * once an object repeats at the same distance. */
function stringifyValue(object, prefix, encoder, o, currentDepth) {
    if (currentDepth > o.depth) throw new RangeError('Input depth exceeded depth option of ' + o.depth);

    const ancestor = cannotCycle(object, o.filter) ? undefined : o.seen.get(object);
    let step = 0;
    if (ancestor && ancestor.depth > 0) {
        step = currentDepth - ancestor.depth;
        if (ancestor.step === step) throw new RangeError('Cyclic object value');
    }

    let obj = typeof o.filter === 'function' ? o.filter(prefix, object) : object;
    if (obj instanceof Date) obj = o.serializeDate(obj);
    else if (o.generateArrayPrefix === 'comma' && isArray(obj)) obj = maybeMap(obj, (value) => serializeJoinedDates(value, o.serializeDate));

    const { charset, format, formatter, encodeValuesOnly } = o;
    if (obj === null) {
        if (o.strictNullHandling) return formatter(encoder && !encodeValuesOnly ? encoder(prefix, encode, charset, 'key', format) : prefix);
        obj = '';
    }

    if (isNonNullishPrimitive(obj) || isBuffer(obj)) {
        if (encoder) {
            const keyValue = encodeValuesOnly ? prefix : encoder(prefix, encode, charset, 'key', format);
            return [formatter(keyValue) + '=' + formatter(encoder(obj, encode, charset, 'value', format))];
        }
        return [formatter(prefix) + '=' + formatter(String(obj))];
    }

    const values = [];
    if (typeof obj === 'undefined') return values;

    let objKeys;
    if (o.generateArrayPrefix === 'comma' && isArray(obj)) {
        if (encoder) obj = maybeMap(obj, (v) => (v == null ? v : encoder(v, encode, charset, 'value', format)));
        objKeys = [{ value: obj.length > 0 ? obj.length === 1 && obj[0] == null ? null : toCoercible(obj).join(',') : undefined }];
    } else if (isArray(o.filter)) {
        objKeys = o.filter;
    } else {
        const keys = Object.keys(obj);
        objKeys = o.sort ? keys.sort(o.sort) : keys;
    }

    const encodedPrefix = String(prefix);
    const adjustedPrefix = o.commaRoundTrip && isArray(obj) && obj.length === 1 ? encodedPrefix + '[]' : encodedPrefix;

    if (o.allowEmptyArrays && isArray(obj) && obj.length === 0 && Object.keys(obj).length === 0) {
        return formatter(encoder && !encodeValuesOnly ? encoder(adjustedPrefix, encode, charset, 'key', format) : adjustedPrefix) + '[]';
    }

    o.seen.set(object, { depth: currentDepth, step });

    for (let j = 0; j < objKeys.length; ++j) {
        const key = objKeys[j];
        const value = typeof key === 'object' && key && typeof key.value !== 'undefined' ? key.value : obj[key];
        if (key == null || (o.skipNulls && value === null)) continue;

        const encodedKey = o.allowDots && o.encodeDotInKeys ? String(key).replace(DOT, '%2E') : String(key);
        const keyPrefix = isArray(obj)
            ? typeof o.generateArrayPrefix === 'function' ? o.generateArrayPrefix(adjustedPrefix, encodedKey) : adjustedPrefix
            : adjustedPrefix + (o.allowDots ? '.' + encodedKey : '[' + encodedKey + ']');

        pushToArray(values, stringifyValue(value, keyPrefix,
            o.generateArrayPrefix === 'comma' && encoder && isArray(obj) ? (!encodeValuesOnly && encodeKeysOnly(encoder, value)) || null : encoder,
            o, currentDepth + 1));
    }

    if (ancestor) o.seen.set(object, ancestor);
    else o.seen.delete(object);
    return values;
}

function normalizeStringifyOptions(opts) {
    if (!opts) return stringifyDefaults;
    if (typeof opts.allowEmptyArrays !== 'undefined' && typeof opts.allowEmptyArrays !== 'boolean') {
        throw new TypeError('`allowEmptyArrays` option can only be `true` or `false`, when provided');
    }
    if (typeof opts.encodeDotInKeys !== 'undefined' && typeof opts.encodeDotInKeys !== 'boolean') {
        throw new TypeError('`encodeDotInKeys` option can only be `true` or `false`, when provided');
    }
    if (opts.encoder !== null && typeof opts.encoder !== 'undefined' && typeof opts.encoder !== 'function') {
        throw new TypeError('Encoder has to be a function.');
    }
    const charset = opts.charset || stringifyDefaults.charset;
    if (typeof opts.charset !== 'undefined' && opts.charset !== 'utf-8' && opts.charset !== 'iso-8859-1') {
        throw new TypeError('The charset option must be either utf-8, iso-8859-1, or undefined');
    }
    let format = formats.default;
    if (typeof opts.format !== 'undefined') {
        if (!has.call(formats.formatters, opts.format)) throw new TypeError('Unknown format option provided.');
        format = opts.format;
    }
    const formatter = formats.formatters[format];
    let filter = stringifyDefaults.filter;
    if (typeof opts.filter === 'function' || isArray(opts.filter)) filter = opts.filter;

    let arrayFormat;
    if (has.call(arrayPrefixGenerators, opts.arrayFormat)) arrayFormat = opts.arrayFormat;
    else if ('indices' in opts) arrayFormat = opts.indices ? 'indices' : 'repeat';
    else arrayFormat = stringifyDefaults.arrayFormat;

    if (typeof opts.commaRoundTrip !== 'undefined' && typeof opts.commaRoundTrip !== 'boolean') {
        throw new TypeError('`commaRoundTrip` must be a boolean, or absent');
    }
    const allowDots = typeof opts.allowDots === 'undefined' ? opts.encodeDotInKeys === true ? true : stringifyDefaults.allowDots : !!opts.allowDots;

    return {
        addQueryPrefix: typeof opts.addQueryPrefix === 'boolean' ? opts.addQueryPrefix : stringifyDefaults.addQueryPrefix,
        allowDots,
        allowEmptyArrays: typeof opts.allowEmptyArrays === 'boolean' ? !!opts.allowEmptyArrays : stringifyDefaults.allowEmptyArrays,
        arrayFormat,
        charset,
        charsetSentinel: typeof opts.charsetSentinel === 'boolean' ? opts.charsetSentinel : stringifyDefaults.charsetSentinel,
        commaRoundTrip: !!opts.commaRoundTrip,
        delimiter: typeof opts.delimiter === 'undefined' ? stringifyDefaults.delimiter : opts.delimiter,
        depth: typeof opts.depth === 'number' ? opts.depth : stringifyDefaults.depth,
        encode: typeof opts.encode === 'boolean' ? opts.encode : stringifyDefaults.encode,
        encodeDotInKeys: typeof opts.encodeDotInKeys === 'boolean' ? opts.encodeDotInKeys : stringifyDefaults.encodeDotInKeys,
        encoder: typeof opts.encoder === 'function' ? opts.encoder : stringifyDefaults.encoder,
        encodeValuesOnly: typeof opts.encodeValuesOnly === 'boolean' ? opts.encodeValuesOnly : stringifyDefaults.encodeValuesOnly,
        filter,
        format,
        formatter,
        serializeDate: typeof opts.serializeDate === 'function' ? opts.serializeDate : stringifyDefaults.serializeDate,
        skipNulls: typeof opts.skipNulls === 'boolean' ? opts.skipNulls : stringifyDefaults.skipNulls,
        sort: typeof opts.sort === 'function' ? opts.sort : null,
        strictNullHandling: typeof opts.strictNullHandling === 'boolean' ? opts.strictNullHandling : stringifyDefaults.strictNullHandling,
    };
}

function stringify(object, opts) {
    let obj = object;
    const options = normalizeStringifyOptions(opts);

    let objKeys;
    let filter;
    if (typeof options.filter === 'function') {
        filter = options.filter;
        obj = filter('', obj);
    } else if (isArray(options.filter)) {
        /* a copy: sort must not reorder the caller's array, and nested levels take their keys from it */
        filter = options.filter.slice();
        objKeys = filter;
    }

    const keys = [];
    if (typeof obj !== 'object' || obj === null) return '';

    const generateArrayPrefix = arrayPrefixGenerators[options.arrayFormat];
    if (!objKeys) objKeys = Object.keys(obj);
    if (options.sort) objKeys.sort(options.sort);

    const o = {
        generateArrayPrefix,
        commaRoundTrip: generateArrayPrefix === 'comma' && options.commaRoundTrip,
        allowEmptyArrays: options.allowEmptyArrays,
        strictNullHandling: options.strictNullHandling,
        skipNulls: options.skipNulls,
        encodeDotInKeys: options.encodeDotInKeys,
        filter,
        sort: options.sort,
        allowDots: options.allowDots,
        serializeDate: options.serializeDate,
        format: options.format,
        formatter: options.formatter,
        encodeValuesOnly: options.encodeValuesOnly,
        charset: options.charset,
        seen: new Map(),
        depth: options.depth,
    };
    const encoder = options.encode ? options.encoder : null;
    for (let i = 0; i < objKeys.length; ++i) {
        const key = objKeys[i];
        if (typeof key === 'undefined' || key === null) continue;
        const value = obj[key];
        if (options.skipNulls && value === null) continue;
        const encodedKey = options.encodeDotInKeys ? String(key).replace(DOT, '%2E') : String(key);
        pushToArray(keys, stringifyValue(value, encodedKey, encoder, o, 0));
    }

    const joined = keys.join(options.delimiter);
    let prefix = options.addQueryPrefix === true ? '?' : '';
    if (options.charsetSentinel) {
        prefix += (options.charset === 'iso-8859-1' ? 'utf8=%26%2310003%3B' : 'utf8=%E2%9C%93') + options.delimiter;
    }
    return joined.length > 0 ? prefix + joined : '';
}

module.exports = { formats, parse, stringify };
