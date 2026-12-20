'use strict';

/* src/express/lib/qs.js against qs@6.17.2:
 * - the exports and formats;
 * - parse: the qs.parse calls of qs's own suite that take a literal string (510 string and option pairs,
 *   kept as data at the end of this file) and its empty-key cases, each with its own options and with every
 *   option set below (Express's query parser, body-parser's extended and simple forms, each option alone);
 * - security: prototype pollution through __proto__, constructor and prototype in brackets, dots and percent
 *   escapes, keys named after Object.prototype properties, with and without allowPrototypes and
 *   plainObjects (Object.prototype and Array.prototype are checked untouched at the end); parameterLimit,
 *   arrayLimit (a huge index stays an object key), depth and strictDepth, throwOnLimitExceeded; big inputs:
 *   many parameters, many duplicates of one key, very deep keys;
 * - random query strings: keys with brackets and dots (balanced or not), indices around arrayLimit,
 *   repeated keys, empty brackets, percent escapes (malformed ones too), comma lists, ']=' and charset
 *   sentinels, crossed with random option sets (invalid values too) and decoders that log their calls;
 * - random object input: sparse arrays, shared and cyclic references, null prototypes, keys with brackets;
 * - stringify: hand-written cases, random values (nested objects and arrays, Dates, Buffers, null,
 *   undefined, symbols, bigints, lone surrogates) with random options (array formats, encoders that log
 *   their calls, filters, sort, formats, charsets, depth), cyclic values, and parse(stringify(x)).
 * Results are compared deeply (prototypes, own keys in order, property attributes), errors by class and
 * message. */

const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('qs');
const mine = inHouse('qs');
const check = new Check('qs');

const show = (v) => (typeof v === 'string' ? JSON.stringify(v) : v === undefined ? 'undefined' : typeof v === 'function' ? 'function'
    : v instanceof RegExp ? String(v) : typeof v === 'object' && v !== null && !Array.isArray(v)
        ? '{' + Object.keys(v).map((k) => k + ': ' + show(v[k])).join(', ') + '}' : String(v));

/* the exports */
check.compare('exported keys', () => Reflect.ownKeys(ref), () => Reflect.ownKeys(mine));
/* formats, with each formatter written as its name */
const formatsOf = (formats) => JSON.parse(JSON.stringify(formats, (key, value) => (typeof value === 'function' ? 'function ' + value.name : value)));
check.compare('formats', () => formatsOf(ref.formats), () => formatsOf(mine.formats));
check.compare('formats: own keys', () => Reflect.ownKeys(ref.formats).concat(Reflect.ownKeys(ref.formats.formatters)),
    () => Reflect.ownKeys(mine.formats).concat(Reflect.ownKeys(mine.formats.formatters)));
for (const key of ['parse', 'stringify']) check.ok(key + ': same length', ref[key].length === mine[key].length);
for (const name of Object.keys(ref.formats.formatters)) {
    const a = ref.formats.formatters[name], b = mine.formats.formatters[name];
    check.ok('formatters.' + name + ': same name, length and own keys', a.name === b.name && a.length === b.length && Reflect.ownKeys(a).join() === Reflect.ownKeys(b).join());
    for (const value of ['a%20b', '%20%20', 'x', '', 5, null, ['a%20', 'b'], { toString: () => '%20' }]) {
        check.compare('formatters.' + name + '(' + show(value) + ')', () => a(value), () => b(value));
    }
}

/* parse: a string with options made anew for each side; a decoder can log into `log` */
const parseOutcome = (module, str, makeOpts) => {
    const log = [];
    const result = module.parse(str, makeOpts(log));
    return log.length ? [result, log] : result;
};
const parseCase = (label, str, makeOpts) => check.compare(label, () => parseOutcome(ref, str, makeOpts), () => parseOutcome(mine, str, makeOpts));

const OPTION_SETS = [
    () => undefined,
    () => ({}),
    /* Express's query parser, and body-parser's urlencoded parser, extended and not */
    () => ({ allowPrototypes: true }),
    () => ({ allowPrototypes: true, arrayLimit: 100, depth: 32, charsetSentinel: undefined, interpretNumericEntities: undefined, charset: 'utf-8', parameterLimit: 1000, strictDepth: true }),
    () => ({ allowPrototypes: true, arrayLimit: 3, depth: 0, charsetSentinel: undefined, interpretNumericEntities: undefined, charset: 'utf-8', parameterLimit: 1000, strictDepth: true }),
    () => ({ plainObjects: true }), () => ({ allowDots: true }), () => ({ decodeDotInKeys: true }), () => ({ allowDots: true, allowPrototypes: true }),
    () => ({ comma: true }), () => ({ charset: 'iso-8859-1', interpretNumericEntities: true }), () => ({ charsetSentinel: true }),
    () => ({ strictNullHandling: true }), () => ({ allowEmptyArrays: true }), () => ({ allowSparse: true }), () => ({ parseArrays: false }),
    () => ({ depth: 0 }), () => ({ depth: 1, strictDepth: true }), () => ({ depth: false }), () => ({ arrayLimit: 0 }), () => ({ arrayLimit: 1, throwOnLimitExceeded: true }),
    () => ({ parameterLimit: 2 }), () => ({ parameterLimit: 2, throwOnLimitExceeded: true }), () => ({ duplicates: 'first' }), () => ({ duplicates: 'last' }),
    () => ({ delimiter: ';' }), () => ({ delimiter: /[;,] */ }), () => ({ ignoreQueryPrefix: true }), () => ({ strictMerge: false }),
    () => ({ comma: true, arrayLimit: 2, throwOnLimitExceeded: true }), () => ({ parseArrays: false, allowDots: true, plainObjects: true }),
    (log) => ({ decoder: (str, defaultDecoder, charset, type) => {
        log.push([str, charset, type]);
        return defaultDecoder(str, defaultDecoder, charset);
    } }),
];

/* the suite, with a copy of its options for each side */
const EMPTY_KEY_CASES = ['&&', '&', '&=&', '&=&=&', '&=&=', '&=', '=&&&', '=&', '=&=&=&', '=', '[0]=a&[1]=b&a[0]=1&a[1]=2', '%5B0%5D=a&%5B1%5D=b', '=a',
    'a[0]=b&a=c&=', 'a==a', '=&a[]=b', '=a&=b', '[]=a&[]=b& []=1', 'a=b&a[0]=c&=', '=&a[]=b&a[1]=c', 'a=b&a[]=c&=', 'a[]=b&a=c&=', '=&a[]=b&a[]=c&a[2]=d',
    '=a&foo=b', '[deep]=a&[deep]=2'];
const suiteStrings = [];
for (const [str, opts] of suite()) {
    parseCase('suite: parse(' + show(str) + ', ' + show(opts) + ')', str, () => (opts ? Object.assign({}, opts) : opts));
    if (suiteStrings.indexOf(str) === -1) suiteStrings.push(str);
}
for (const str of [...suiteStrings, ...EMPTY_KEY_CASES]) {
    OPTION_SETS.forEach((makeOpts, i) => parseCase('parse(' + show(str) + ', option set ' + i + ': ' + show(makeOpts([])) + ')', str, makeOpts));
}

/* argument and option errors */
for (const str of [undefined, null, '', 5, true, Symbol('s'), () => 1, 'a=b']) parseCase('parse(' + show(str) + ')', str, () => undefined);
for (const opts of [{ allowEmptyArrays: 'yes' }, { decodeDotInKeys: 1 }, { decoder: 'x' }, { decoder: null }, { charset: 'latin1' }, { charset: null },
    { throwOnLimitExceeded: 'yes' }, { duplicates: 'bogus' }, { duplicates: null }, { delimiter: 5 }, { depth: '3' }, { arrayLimit: '3' }, false, 0, '', 'x', 5]) {
    parseCase('parse("a[b]=1&a[c]=2", ' + show(opts) + ')', 'a[b]=1&a[c]=2', () => opts);
}

/* security */
const POLLUTION = ['__proto__[polluted]=1', '__proto__.polluted=1', 'constructor[prototype][polluted]=1', 'constructor.prototype.polluted=1',
    'a[__proto__][polluted]=1', 'a[constructor][prototype][polluted]=1', '[__proto__][polluted]=1', '__proto__=1', '__proto__[]=1',
    '%5F%5Fproto%5F%5F[polluted]=1', '__proto__%5Bpolluted%5D=1', 'a%5B__proto__%5D%5Bpolluted%5D=1', '__pro__proto__to__[polluted]=1',
    'hasOwnProperty=1', 'hasOwnProperty[x]=1', 'toString=1', 'toString[]=1', 'valueOf=1&a=2', 'constructor=1', 'a[hasOwnProperty]=1&a[b]=2',
    'a[toString]=1', 'a[__proto__]=1&a[b]=2', 'a.__proto__.polluted=1', 'a[b]=1&a[__proto__][c]=2&a[b]=3', 'prototype[polluted]=1',
    '__proto__[length]=1', 'a[length]=5', 'a[0]=1&a[length]=1000000000', '[toString]=1', 'a[[__proto__]]=1', '__proto__[__proto__][polluted]=1'];
const SECURITY_SETS = [() => undefined, () => ({ allowPrototypes: true }), () => ({ plainObjects: true }), () => ({ allowDots: true }),
    () => ({ allowDots: true, allowPrototypes: true }), () => ({ depth: 0 }), () => ({ depth: 0, allowPrototypes: true }), () => ({ decodeDotInKeys: true, allowPrototypes: true }),
    () => ({ parseArrays: false, allowPrototypes: true }), () => ({ allowPrototypes: true, arrayLimit: 100, depth: 32, parameterLimit: 1000, strictDepth: true })];
for (const str of POLLUTION) SECURITY_SETS.forEach((makeOpts, i) => parseCase('security: parse(' + show(str) + ', ' + show(makeOpts()) + ')', str, makeOpts));
for (const str of ['a[999999999]=1', 'a[4294967295]=1', 'a[21]=1&a[0]=2', 'a[]=1&a[100]=2', 'a[1e9]=1', 'a[0x10]=1', 'a[-1]=1', 'a[ 1]=1', 'a[01]=1']) {
    for (const makeOpts of [() => undefined, () => ({ throwOnLimitExceeded: true }), () => ({ arrayLimit: 1000 })]) parseCase('limits: parse(' + show(str) + ', ' + show(makeOpts()) + ')', str, makeOpts);
}
const deep = (n) => 'a' + '[b]'.repeat(n) + '=1';
for (const [str, makeOpts] of [[deep(7), () => undefined], [deep(7), () => ({ strictDepth: true })], [deep(40), () => ({ depth: 32, strictDepth: true })],
    [deep(1000), () => ({ depth: Infinity })], [deep(1000) + '&' + deep(1000).replace(/=1$/, '[c]=2'), () => ({ depth: Infinity })], [deep(1000), () => ({ depth: 0 })]]) {
    parseCase('deep key of ' + str.length + ' characters, ' + show(makeOpts()), str, makeOpts);
}
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('&');
for (const [label, str, makeOpts] of [
    ['5000 parameters, limit 1000', many(5000, (i) => 'k' + i + '=v'), () => undefined],
    ['5000 parameters, limit 1000, throwOnLimitExceeded', many(5000, (i) => 'k' + i + '=v'), () => ({ throwOnLimitExceeded: true })],
    ['20000 parameters, no limit', many(20000, (i) => 'k' + i + '=v'), () => ({ parameterLimit: Infinity })],
    ['20000 duplicates', many(20000, (i) => 'a=' + i), () => ({ parameterLimit: Infinity })],
    ['20000 duplicates, body-parser', many(20000, (i) => 'a=' + i), () => ({ allowPrototypes: true, arrayLimit: 20000, depth: 32, parameterLimit: 20000, strictDepth: true })],
    ['20000 a[]', many(20000, (i) => 'a[]=' + i), () => ({ parameterLimit: Infinity })],
    ['20000 a[i]', many(20000, (i) => 'a[' + i + ']=' + i), () => ({ parameterLimit: Infinity, arrayLimit: 100000 })],
    ['20000 a[b][i]', many(20000, (i) => 'a[b][k' + i + ']=' + i), () => ({ parameterLimit: Infinity })],
    ['20000 duplicates, throwOnLimitExceeded', many(20000, (i) => 'a=' + i), () => ({ parameterLimit: Infinity, throwOnLimitExceeded: true })],
    ['comma list of 20000', 'a=' + many(20000, (i) => i).replace(/&/g, ','), () => ({ comma: true })],
    ['one value of 1 MB', 'a=' + 'x%20'.repeat(250000), () => undefined],
]) {
    parseCase('big: ' + label, str, makeOpts);
}

/* numeric entities: iso-8859-1 forms send characters outside latin1 as &#NNNN;, percent-encoded */
const ENTITIES = ['%26%2310003%3B', '%26%231114111%3B', '%26%231114112%3B', '%26%2355357%3B%26%2356832%3B', '%26%2355357%3B', '%26%2356832%3B',
    '%26%2355357%3B%26%2365%3B', '%26%2355357%3B%26%2357344%3B', '%26%2355357%3B%26%2365536%3B', '%26%2356832%3B%26%2355357%3B', '%26%2399999999999%3B', '%26%2365%3B%26%2366%3Bx%26%23%3B', '%26%2355357%3B%26%2355357%3B%26%2356832%3B'];
for (const entity of ENTITIES) {
    const str = 'a=' + entity + '&b[]=' + entity + ',' + entity;
    for (const makeOpts of [() => ({ charset: 'iso-8859-1', interpretNumericEntities: true }), () => ({ charset: 'iso-8859-1', interpretNumericEntities: true, comma: true }),
        () => ({ charsetSentinel: true, interpretNumericEntities: true }), () => ({ interpretNumericEntities: true })]) {
        parseCase('entities: parse(' + show(str) + ', ' + show(makeOpts()) + ')', str, makeOpts);
        parseCase('entities: parse(utf8 sentinel & ' + show(str) + ', ' + show(makeOpts()) + ')', 'utf8=%26%2310003%3B&' + str, makeOpts);
    }
}

/* the limit options crossed */
const LIMIT_STRINGS = ['a=1&a=2&a=3', 'a[]=1&a[]=2&a[]=3', 'a[]=1,2&a[]=3', 'a=1,2,3&a=4', 'a[0]=1&a[1]=2&a[2]=3', 'a[1]=1&a[]=2&a=3', 'a=1&a[]=2&a[5]=3',
    'a[]=1&a[b]=2&a[]=3', 'a[b]=1&a=2&a=3', 'a=1&a[b]=2', 'a[]=&a[]=&a[]=', 'a[]=1,&a[]=,2', 'a[2]=1&a[2]=2', 'a[]=1&a[]=2&b=3&b=4,5', 'a=1&a[1]=2&a[]=3,4'];
for (const str of LIMIT_STRINGS) {
    for (const duplicates of ['combine', 'first', 'last']) {
        for (const arrayLimit of [0, 1, 2, 3]) {
            for (let flags = 0; flags < 8; flags++) {
                const makeOpts = () => ({ duplicates, arrayLimit, throwOnLimitExceeded: !!(flags & 1), comma: !!(flags & 2), strictMerge: !(flags & 4) });
                parseCase('limits crossed: parse(' + show(str) + ', ' + show(makeOpts()) + ')', str, makeOpts);
            }
        }
    }
}

/* object input with values that are objects but not containers */
const OPAQUE_INPUTS = [() => ({ 'a[b]': 'x', a: new Date(0) }), () => ({ a: new Date(0), 'a[b]': 'x' }), () => ({ 'a[b]': 'x', a: /re/g }), () => ({ 'a[]': 'x', a: new Date(0) }),
    () => ({ a: [new Date(0)], 'a[b]': 'y' }), () => ({ 'a[0]': 'x', 'a[1]': new Date(1), a: 'z' }), () => ({ a: { b: new Date(0) }, 'a[b]': 'y', 'a[b][c]': 'z' }),
    () => ({ 'a[b]': 'x', 'a[c]': 'y', a: Buffer.from('q') }), () => ({ 'a[b]': 'x', a: Object.create(null) }), () => ({ 'a[b]': 'x', a: new Map([[1, 2]]) }),
    /* arrays with named properties, merged into objects that stand for arrays past arrayLimit */
    () => ({ 'a[25]': 'x', a: Object.assign(['p'], { n: 'q' }), 'a[0]': 'z' }), () => ({ 'a[25]': 'x', a: Object.assign(['p'], { n: 'q' }), 'a[]': 'z', 'a[1]': 'w' }),
    () => ({ 'a[25]': 'x', a: ['p'], 'a[0]': 'z' }), () => ({ 'a[]': Object.assign(['p', 'r'], { n: 'q' }), a: ['s'] })];
OPAQUE_INPUTS.forEach((makeInput, i) => {
    for (const opts of [undefined, { strictMerge: false }, { strictMerge: false, arrayLimit: 1 }, { strictMerge: false, arrayLimit: 1, throwOnLimitExceeded: true },
        { arrayLimit: 1, throwOnLimitExceeded: true }, { plainObjects: true, strictMerge: false }, { allowPrototypes: true, strictMerge: false }]) {
        check.compare('object input ' + i + ', ' + show(opts), () => ref.parse(makeInput(), opts), () => mine.parse(makeInput(), opts));
    }
});

/* random query strings with random options */
const NAMES = ['a', 'b', 'c', 'a.b', 'x y', 'x+y', '0', '1', '__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'length', '', 'utf8', '%61',
    'a%2Eb', 'a%2eb', '%5F%5Fproto%5F%5F', 'é', '%C3%A9', 'a%5Bb%5D', '[', ']', '.a'];
const SEGMENTS = ['[]', '[0]', '[1]', '[2]', '[19]', '[20]', '[21]', '[100]', '[-1]', '[01]', '[a]', '[b]', '[c]', '[__proto__]', '[constructor]', '[prototype]',
    '[toString]', '[length]', '[]]', '[[a]]', '[', ']', '.a', '.b', '..', '.', '%5B%5D', '%5Ba%5D', '%5b0%5d', '[a.b]', '[%2E]', '[ ]', '[=]', '[>=]', '[a%2Eb]'];
const VALUES = ['', '1', 'x', 'a,b', 'a,,b', ',', 'x=y', '%20', '+', 'a+b', '%E2%9C%93', '%', '%zz', '%C3', '%ff', '&#10003;', '&#55357;&#56832;', '&#1114112;',
    '&#55357;', 'é', '%E9', 'null', '[1]', ']=', 'a%2Cb', '%5B%5D', '%26%2310003%3B', '%26%231114112%3B', '%26%2355357%3B%26%2356832%3B', '%26%2355357%3B',
    '%26%2356832%3Bx', '%26%2355357%3B%26%2365%3B'];
const randomKey = (g) => {
    let key = g.pick(NAMES);
    for (let n = g.pick([0, 0, 0, 1, 1, 2, 3, 6]); n > 0; n--) key += g.pick(SEGMENTS);
    return key;
};
const randomQuery = (g) => {
    const parts = [];
    const keys = [];
    for (let n = g.int(8) + (g.chance(0.05) ? 25 : 0); n > 0; n--) {
        const key = keys.length && g.chance(0.3) ? g.pick(keys) : randomKey(g);
        keys.push(key);
        parts.push(g.chance(0.85) ? key + '=' + g.pick(VALUES) + (g.chance(0.05) ? '=' + g.pick(VALUES) : '') : key);
    }
    if (g.chance(0.05)) parts.splice(g.int(parts.length + 1), 0, g.pick(['utf8=%E2%9C%93', 'utf8=%26%2310003%3B', 'utf8=x', 'UTF8=%e2%9c%93']));
    const query = parts.join(g.chance(0.9) ? '&' : g.pick([';', '&&', ', ', '&;']));
    return g.chance(0.1) ? '?' + query : query;
};
const randomOptions = (g) => {
    if (g.chance(0.1)) return undefined;
    if (g.chance(0.1)) return { allowPrototypes: true };
    const o = {};
    const maybe = (p, key, values) => {
        if (g.chance(p)) o[key] = g.pick(values);
    };
    maybe(0.15, 'allowDots', [true, false, 1, undefined]);
    maybe(0.1, 'allowEmptyArrays', [true, false]);
    maybe(0.004, 'allowEmptyArrays', ['yes']);
    maybe(0.3, 'allowPrototypes', [true, false]);
    maybe(0.1, 'allowSparse', [true, false]);
    maybe(0.3, 'arrayLimit', [0, 1, 2, 3, 5, 20, 100, -1, NaN, Infinity, '5']);
    maybe(0.1, 'charset', ['utf-8', 'iso-8859-1']);
    maybe(0.004, 'charset', ['latin1']);
    maybe(0.1, 'charsetSentinel', [true, false]);
    maybe(0.15, 'comma', [true, false]);
    maybe(0.1, 'decodeDotInKeys', [true, false]);
    maybe(0.004, 'decodeDotInKeys', ['x']);
    maybe(0.1, 'delimiter', ['&', ';', /[;&]/, '&&', ', ', ']', '[', '%5D', /[&\]]/]);
    maybe(0.3, 'depth', [0, 1, 2, 5, 32, false, -1, Infinity, '2']);
    maybe(0.1, 'duplicates', ['combine', 'first', 'last']);
    maybe(0.004, 'duplicates', ['bogus']);
    maybe(0.1, 'ignoreQueryPrefix', [true, false, 1]);
    maybe(0.1, 'interpretNumericEntities', [true, false]);
    maybe(0.2, 'parameterLimit', [1, 2, 5, 1000, Infinity, 0, -1, NaN, 2.5]);
    maybe(0.1, 'parseArrays', [true, false]);
    maybe(0.15, 'plainObjects', [true, false]);
    maybe(0.2, 'strictDepth', [true, false]);
    maybe(0.1, 'strictMerge', [true, false]);
    maybe(0.1, 'strictNullHandling', [true, false]);
    maybe(0.2, 'throwOnLimitExceeded', [true, false]);
    maybe(0.004, 'throwOnLimitExceeded', [1]);
    maybe(0.05, 'decoder', ['log', 'null for b', 'upper', 'number', 'date', 'one array']);
    return o;
};
/* a decoder named in the options, made for one side */
const decoders = (opts, log) => {
    if (!opts || typeof opts.decoder !== 'string') return opts;
    const o = Object.assign({}, opts);
    const kind = opts.decoder;
    /* the same array for every value: the parser must not change what a decoder returns */
    const shared = ['s'];
    o.decoder = (str, defaultDecoder, charset, type) => {
        log.push([str, charset, type]);
        if (kind === 'null for b' && type === 'key' && str === 'b') return null;
        if (kind === 'upper') return defaultDecoder(str, defaultDecoder, charset).toUpperCase();
        if (kind === 'number' && type === 'value') return Number(str);
        if (kind === 'date' && type === 'value' && str !== '') return new Date(str.length);
        if (kind === 'one array' && type === 'value') return shared;
        return defaultDecoder(str, defaultDecoder, charset);
    };
    return o;
};

const next = random(0x95);
const rounds = 20000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    const str = randomQuery(next);
    const opts = randomOptions(next);
    parseCase('random #' + i + ': parse(' + show(str) + ', ' + show(opts) + ')', str, (log) => decoders(opts, log));
}

/* random object input, made anew for each side from one seed; the input must come out unchanged */
const randomInput = (g, depth = 0) => {
    const obj = g.chance(0.1) ? { __proto__: null } : {};
    for (let n = g.int(4) + 1; n > 0; n--) {
        const key = g.chance(0.5) ? randomKey(g) : g.pick(['a', 'b', '0', '1', '__proto__', 'a[b]', 'a.b', '[]', 'x[0]', 'x[]']);
        const kind = depth > 2 ? 0 : g.int(6);
        let value;
        if (kind === 0) value = g.pick(['x', '', 'a,b', null, undefined, 0, false, new Date(0), /re/]);
        else if (kind === 1 || kind === 2) value = randomInput(g, depth + 1);
        else {
            value = [];
            for (let m = g.int(4); m > 0; m--) value[g.int(25)] = g.chance(0.6) ? g.pick(['x', 'y', null, undefined]) : randomInput(g, depth + 1);
            if (g.chance(0.1)) value[g.pick(['n', 'b', '0x'])] = g.pick(['q', null]);
        }
        if (key === '__proto__') Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true });
        else obj[key] = value;
    }
    if (g.chance(0.05)) obj.self = obj;
    if (g.chance(0.05)) obj.shared1 = obj.shared2 = ['s', undefined, 't'];
    return obj;
};
const inputOutcome = (module, seed, opts) => {
    const input = randomInput(random(seed));
    return [module.parse(input, opts), input];
};
for (let i = 0; i < rounds / 6; i++) {
    const seed = next.int(2 ** 30);
    const opts = randomOptions(next);
    if (opts && typeof opts.decoder === 'string') delete opts.decoder;
    check.compare('random input #' + i + ' (seed ' + seed + '), ' + show(opts), () => inputOutcome(ref, seed, opts), () => inputOutcome(mine, seed, opts));
}

/* stringify */
const stringifyCase = (label, makeValue, makeOpts) => {
    const outcome = (module) => {
        const log = [];
        const out = module.stringify(makeValue(), makeOpts(log));
        return log.length ? [out, log] : out;
    };
    check.compare(label, () => outcome(ref), () => outcome(mine));
};
/* one symbol for both sides: symbols are equal only to themselves */
const SYMBOL = Symbol('t');
const cyclic = () => {
    const a = { b: 'x' };
    a.self = a;
    return a;
};
const STRINGIFY_VALUES = [
    () => ({ a: 'b' }), () => ({ a: 1, b: true, c: null, d: undefined, e: '' }), () => ({ a: ['b', 'c', 'd'] }), () => ({ a: [] }), () => ({ a: [[]] }),
    () => ({ a: { b: { c: 'd', e: 'f' } } }), () => ({ a: [{ b: 'c' }, { d: ['e', 'f'] }] }), () => ({ 'a.b': { 'c.d': 'e' } }), () => ({ a: new Date(0) }),
    () => ({ a: [new Date(0), new Date(1e12)] }), () => ({ a: Buffer.from('x y') }), () => ({ a: 'é😀' + String.fromCharCode(0xD800) + '~*()!\'' }),
    () => ({ a: 5n, b: SYMBOL, c: [SYMBOL] }), () => ({ a: [null, undefined, '', 'x'] }), () => ({ a: [, 'x', , 'y'] }), () => ({ 'a b': 'c d', '&': '=' }),
    () => ({ a: { __proto__: null, b: 'c' } }), () => ({ a: Object.create({ inherited: 1 }) }), () => ({ a: { toString: null, valueOf: () => 'v' } }),
    () => ({ a: [{ toString: null }] }), () => ({ a: -0, b: NaN, c: 1e21, d: 1.5 }), () => [1, 2, { a: 'b' }], () => 'string', () => 5, () => null,
    () => undefined, () => ({ a: ['x'] }), () => ({ a: [['x', 'y'], 'z'] }), () => ({ a: [['x', new Date(0)], 'z'] }), () => ({ a: 'x'.repeat(2000) + 'é' }), () => ({ a: 'x'.repeat(1100) + '😀y' + String.fromCharCode(0xDBFF) + '~(*)' + 'z'.repeat(5) }),
    () => ({ a: '%20+&=' }), () => ({ a: { b: [] } }), () => ({ a: Object.assign([], { x: 'y' }), b: Object.assign(['c'], { d: 'e' }) }), () => ({ a: [null] }), () => ({ a: [undefined] }), cyclic, () => ({ a: [cyclic()] }),
];
const STRINGIFY_OPTION_SETS = [
    () => undefined, () => ({ arrayFormat: 'brackets' }), () => ({ arrayFormat: 'repeat' }), () => ({ arrayFormat: 'comma' }), () => ({ arrayFormat: 'comma', commaRoundTrip: true }),
    () => ({ indices: false }), () => ({ indices: true, arrayFormat: 'bogus' }), () => ({ encode: false }), () => ({ encodeValuesOnly: true }),
    () => ({ allowDots: true }), () => ({ allowDots: true, encodeDotInKeys: true }), () => ({ encodeDotInKeys: true }), () => ({ allowEmptyArrays: true }),
    () => ({ skipNulls: true }), () => ({ strictNullHandling: true }), () => ({ format: 'RFC1738' }), () => ({ format: 'WHATWG' }), () => ({ charset: 'iso-8859-1' }),
    () => ({ charsetSentinel: true }), () => ({ charset: 'iso-8859-1', charsetSentinel: true }), () => ({ addQueryPrefix: true }), () => ({ delimiter: ';' }),
    () => ({ sort: (a, b) => (a < b ? 1 : a > b ? -1 : 0) }), () => ({ filter: ['a', 'b', 0, 2] }), () => ({ filter: (prefix, value) => (prefix === 'a' ? undefined : value) }),
    () => ({ serializeDate: (d) => d.getTime() }), () => ({ depth: 1 }), () => ({ depth: 0 }), () => ({ arrayFormat: 'comma', encodeValuesOnly: true }),
    () => ({ arrayFormat: 'comma', allowEmptyArrays: true }), () => ({ arrayFormat: 'brackets', strictNullHandling: true, skipNulls: true }),
    (log) => ({ encoder: (str, defaultEncoder, charset, type, format) => {
        log.push([typeof str === 'symbol' ? String(str) : str, charset, type, format]);
        return defaultEncoder(str, defaultEncoder, charset, type, format);
    } }),
    (log) => ({ arrayFormat: 'comma', encoder: (str, defaultEncoder, charset, type, format) => {
        log.push([typeof str === 'symbol' ? String(str) : str, charset, type, format]);
        return defaultEncoder(str, defaultEncoder, charset, type, format);
    } }),
    () => ({ encodeDotInKeys: 'yes' }), () => ({ allowEmptyArrays: 1 }), () => ({ encoder: 'x' }), () => ({ charset: 'latin1' }), () => ({ format: 'bogus' }),
    () => ({ commaRoundTrip: 'yes' }), () => ({ filter: 'a' }), () => ({ arrayFormat: 'comma', commaRoundTrip: true, allowEmptyArrays: true }),
    () => ({ filter: (prefix, value) => (prefix === '' ? { r: 'x', s: [1, 2], t: value && value.a } : prefix === 's[1]' ? undefined : value) }),
    () => ({ filter: (prefix) => (prefix === '' ? 'not an object' : undefined) }), () => ({ allowEmptyArrays: true, arrayFormat: 'brackets' }),
];
STRINGIFY_VALUES.forEach((makeValue, v) => STRINGIFY_OPTION_SETS.forEach((makeOpts, o) => {
    stringifyCase('stringify(value ' + v + ', option set ' + o + ': ' + show(makeOpts([])) + ')', makeValue, makeOpts);
}));

/* random values and options */
const STRINGS = ['a', 'b c', 'é', '😀', String.fromCharCode(0xD800), String.fromCharCode(0xDC00) + 'x', '~*()', '%', '+', '&=', '[]', '.', 'a.b', '', ' ', 'x'.repeat(30) + '/'];
const randomValue = (g, depth = 0) => {
    const kind = depth > 3 ? g.int(3) : g.int(7);
    if (kind === 0) return g.pick(STRINGS);
    if (kind === 1) return g.pick([0, 1, -1.5, NaN, true, false, null, undefined, 7n, new Date(0), Buffer.from('b u'), SYMBOL]);
    if (kind === 2) return g.pick(STRINGS) + g.pick(STRINGS);
    if (kind === 3 || kind === 4) {
        const obj = g.chance(0.1) ? { __proto__: null } : {};
        for (let n = g.int(4); n > 0; n--) obj[g.pick(STRINGS)] = randomValue(g, depth + 1);
        return obj;
    }
    const arr = [];
    for (let n = g.int(4); n > 0; n--) arr[g.chance(0.1) ? g.int(6) : arr.length] = randomValue(g, depth + 1);
    return arr;
};
const randomStringifyOptions = (g) => {
    if (g.chance(0.1)) return () => undefined;
    const o = {};
    const maybe = (p, key, values) => {
        if (g.chance(p)) o[key] = g.pick(values);
    };
    maybe(0.4, 'arrayFormat', ['indices', 'brackets', 'repeat', 'comma', 'bogus']);
    maybe(0.1, 'indices', [true, false]);
    maybe(0.2, 'encode', [true, false]);
    maybe(0.2, 'encodeValuesOnly', [true, false]);
    maybe(0.2, 'allowDots', [true, false]);
    maybe(0.15, 'encodeDotInKeys', [true, false]);
    maybe(0.15, 'allowEmptyArrays', [true, false]);
    maybe(0.15, 'skipNulls', [true, false]);
    maybe(0.15, 'strictNullHandling', [true, false]);
    maybe(0.2, 'format', ['RFC1738', 'RFC3986', 'WHATWG']);
    maybe(0.15, 'charset', ['utf-8', 'iso-8859-1']);
    maybe(0.1, 'charsetSentinel', [true, false]);
    maybe(0.1, 'addQueryPrefix', [true, false]);
    maybe(0.1, 'delimiter', [';', '&', '']);
    maybe(0.15, 'commaRoundTrip', [true, false]);
    maybe(0.1, 'depth', [0, 1, 2, Infinity]);
    const sort = g.chance(0.1), filter = g.chance(0.1) ? g.int(2) : -1, encoder = g.chance(0.1);
    return (log) => {
        const opts = Object.assign({}, o);
        if (sort) opts.sort = (a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
        if (filter === 0) opts.filter = ['a', 'b c', 0, 1, 'é'];
        if (filter === 1) opts.filter = (prefix, value) => (typeof value === 'number' ? undefined : value);
        if (encoder) {
            opts.encoder = (str, defaultEncoder, charset, type, format) => {
                log.push([typeof str === 'symbol' ? String(str) : typeof str === 'bigint' ? str + 'n' : str, charset, type, format]);
                return defaultEncoder(str, defaultEncoder, charset, type, format);
            };
        }
        return opts;
    };
};
for (let i = 0; i < rounds / 3; i++) {
    const seed = next.int(2 ** 30);
    const makeOpts = randomStringifyOptions(next);
    const makeValue = () => {
        const g = random(seed);
        const obj = {};
        for (let n = 1 + g.int(4); n > 0; n--) obj[g.pick(STRINGS)] = randomValue(g);
        return obj;
    };
    stringifyCase('random stringify #' + i + ' (seed ' + seed + ', options ' + show(makeOpts([])) + ')', makeValue, makeOpts);
    if (i % 4 === 0) {
        check.compare('round trip #' + i, () => ref.parse(ref.stringify(makeValue())), () => mine.parse(mine.stringify(makeValue())));
    }
}

/* nothing polluted */
check.ok('Object.prototype untouched', Object.getOwnPropertyNames(Object.prototype).every((key) => !/polluted|^[0-9]+$|^x$|^b$/.test(key))
    && ({}).polluted === undefined && [].polluted === undefined && Object.prototype.toString.call({}) === '[object Object]');

/* A server whose requests all bring the same string: V8 must not put the optimization of a function of the
 * parser off with every call (parseValues was, see lastKey in qs.js). Each string in a process of its own,
 * where V8 prints a line each time it puts a function off */
if (!process.versions.bun) {
    const { spawnSync } = require('child_process');
    const file = require.resolve('../../../src/express/lib/qs');
    const CALLS = 20000;
    for (const str of ['filter[id]=42', 'ids[]=7', 'ids[]=7&ids[]=8', 'a[b][c]=d', 'a.b=c', 'q=express', `${'k'.repeat(140)}[id]=42`, `${'k'.repeat(1000)}[id]=42`]) {
        const script = `const { parse } = require(${JSON.stringify(file)}); let n = 0;
            for (let i = 0; i < ${CALLS}; i++) n += Object.keys(parse(${JSON.stringify(str)}, { allowPrototypes: true, allowDots: ${str.includes('.')} })).length;`;
        const { stdout } = spawnSync(process.execPath, ['--trace-opt-verbose', '-e', script], { encoding: 'utf8', maxBuffer: 1 << 28 });
        const delayed = new Map();
        for (const [, name] of stdout.matchAll(/^\[delaying optimization of (\S+), IC changed\]$/gm)) delayed.set(name, (delayed.get(name) ?? 0) + 1);
        const [name, times] = [...delayed].sort((a, b) => b[1] - a[1])[0] ?? ['none', 0];
        check.ok(`${str}: no function put off with every call (the most: ${name}, ${times} times in ${CALLS} calls)`, times < CALLS / 100);
    }
}

check.done();

/* qs@6.17.2's test/parse.js: the qs.parse calls that take a literal string and literal options */
function suite() {
    return [
        ['0=foo'],
        ['foo=c++'],
        ['a[>=]=23'],
        ['a[<=>]==23'],
        ['a[==]=23'],
        ['a%5B>=%5D=23'],
        ['a[b=c]=d'],
        ['a[b]=c]=d'],
        ['a[b]=c[d]=e'],
        ['foo', { strictNullHandling: true }],
        ['foo'],
        ['foo='],
        ['foo=bar'],
        [' foo = bar = baz '],
        ['foo=bar=baz'],
        ['foo=bar&bar=baz'],
        ['foo2=bar2&baz2='],
        ['foo=bar&baz', { strictNullHandling: true }],
        ['foo=bar&baz'],
        ['cht=p3&chd=t:60,40&chs=250x100&chl=Hello|World'],
        ['a+b=c+d'],
        ['a+b%21=c+d%2Be'],
        ['a+b=c+%E9', { charset: 'iso-8859-1' }],
        ['a+b', { strictNullHandling: true }],
        ['a[]=b&a[]=c'],
        ['a[0]=b&a[1]=c'],
        ['a=b,c'],
        ['a=b&a=c'],
        ['a[]=b&a[]=c', { comma: true }],
        ['a[0]=b&a[1]=c', { comma: true }],
        ['a=b,c', { comma: true }],
        ['a=b&a=c', { comma: true }],
        ['a[b]=1,2,3[]=x', { comma: true }],
        ['a[b]=1,2[]=3', { comma: true }],
        ['a[]=1,2,3', { comma: true }],
        ['a.b=c'],
        ['a.b=c', { allowDots: true }],
        ['outer[a.b]=1', { allowDots: true }],
        ['outer[a.b]=1', { allowDots: false }],
        ['a].b=c', { allowDots: true }],
        ['a]].b[c.d]=e', { allowDots: true }],
        ['name%252Eobj.first=John&name%252Eobj.last=Doe', { allowDots: false, decodeDotInKeys: false }],
        ['name.obj.first=John&name.obj.last=Doe', { allowDots: true, decodeDotInKeys: false }],
        ['name%252Eobj.first=John&name%252Eobj.last=Doe', { allowDots: true, decodeDotInKeys: false }],
        ['name%252Eobj.first=John&name%252Eobj.last=Doe', { allowDots: true, decodeDotInKeys: true }],
        ['name%252Eobj%252Esubobject.first%252Egodly%252Ename=John&name%252Eobj%252Esubobject.last=Doe', { allowDots: false, decodeDotInKeys: false }],
        ['name.obj.subobject.first.godly.name=John&name.obj.subobject.last=Doe', { allowDots: true, decodeDotInKeys: false }],
        ['name%252Eobj%252Esubobject.first%252Egodly%252Ename=John&name%252Eobj%252Esubobject.last=Doe', { allowDots: true, decodeDotInKeys: true }],
        ['name%252Eobj.first=John&name%252Eobj.last=Doe'],
        ['name%252Eobj%252Esubobject.first%252Egodly%252Ename=John&name%252Eobj%252Esubobject.last=Doe', { decodeDotInKeys: true }],
        ['name%252Eobj.first=John', { allowDots: false, decodeDotInKeys: true }],
        ['foo[]&bar=baz', { decodeDotInKeys: 'foobar' }],
        ['foo[]&bar=baz', { decodeDotInKeys: 0 }],
        ['foo[]&bar=baz', { decodeDotInKeys: null }],
        ['foo[]&bar=baz', { allowEmptyArrays: true }],
        ['foo[]&bar=baz', { allowEmptyArrays: false }],
        ['foo[]&bar=baz', { allowEmptyArrays: 'foobar' }],
        ['foo[]&bar=baz', { allowEmptyArrays: null }],
        ['testEmptyArray[]', { strictNullHandling: true, allowEmptyArrays: true }],
        ['a[b]=c'],
        ['a[b][c]=d'],
        ['a[b][c][d][e][f][g][h]=i'],
        ['a[b][c]=d', { depth: 1 }],
        ['a[b][c][d]=e', { depth: 1 }],
        ['a[0]=b&a[1]=c', { depth: 0 }],
        ['a[0][0]=b&a[0][1]=c&a[1]=d&e=2', { depth: 0 }],
        ['a.b=c', { depth: 0, allowDots: true }],
        ['toString=foo', { depth: 0 }],
        ['toString=foo', { depth: 0, allowPrototypes: true }],
        ['hasOwnProperty=bar', { depth: 0 }],
        ['toString=foo&a=b', { depth: 0 }],
        ['[toString]=foo', { depth: 0 }],
        ['[hasOwnProperty]=bar', { depth: 0 }],
        ['%5BhasOwnProperty%5D=bar', { depth: 0 }],
        ['[toString]=foo&a=b', { depth: 0 }],
        ['.toString=foo', { depth: 0, allowDots: true }],
        ['[a]=b&[toString]=foo', { depth: 0 }],
        ['[toString]=foo', { depth: 0, allowPrototypes: true }],
        ['[toString]=foo', { depth: 0, plainObjects: true }],
        ['[a]=b', { depth: 0 }],
        ['[[toString]]=foo', { depth: 0 }],
        ['x[toString]=foo', { depth: 0 }],
        ['a[]=b'],
        ['a[]=b&a[]=c&a[]=d'],
        ['a=b&a[]=c'],
        ['a[]=b&a=c'],
        ['a[0]=b&a=c'],
        ['a=b&a[0]=c'],
        ['a[1]=b&a=c', { arrayLimit: 20 }],
        ['a[]=b&a=c', { arrayLimit: 0 }],
        ['a=b&a[1]=c', { arrayLimit: 20 }],
        ['a=b&a[]=c', { arrayLimit: 0 }],
        ['a[b][]=c&a[b][]=d'],
        ['a[>=]=25'],
        ['search[withbracket[]]=foobar'],
        ['a[b[]]=c'],
        ['list[][x[]]=y'],
        ['a[b[c[]]]=d'],
        ['a[b[c[]]][d]=e', { depth: 1 }],
        ['a[[]b=c'],
        ['q=%5B1%5D=2'],
        ['role=guest%5Bx%5Dy%5D=z'],
        ['role=guest%5D=admin'],
        ['q=x%5B%5D=1'],
        ['next=/search?filter%5Bname%5D=x'],
        ['a=%5Bx%5D=1&b=%5By%5D=2'],
        ['a[1]=c&a[0]=b&a[2]=d'],
        ['a[1]=c&a[0]=b'],
        ['a[1]=c', { arrayLimit: 20 }],
        ['a[1]=c', { arrayLimit: 0 }],
        ['a[1]=c'],
        ['a[19]=a', { arrayLimit: 20 }],
        ['a[20]=a', { arrayLimit: 20 }],
        ['a[19]=a'],
        ['a[20]=a'],
        ['a[12b]=c'],
        ['he%3Dllo=th%3Dere'],
        ['a[b%20c]=d'],
        ['a[b]=c%20d'],
        ['pets=["tobi"]'],
        ['operators=[">=", "<="]'],
        [''],
        ['foo[0]=bar&foo[bad]=baz'],
        ['foo[bad]=baz&foo[0]=bar'],
        ['foo[bad]=baz&foo[]=bar'],
        ['foo[]=bar&foo[bad]=baz'],
        ['foo[bad]=baz&foo[]=bar&foo[]=foo'],
        ['foo[0][a]=a&foo[0][b]=b&foo[1][a]=aa&foo[1][b]=bb'],
        ['a[]=b&a[t]=u&a[hasOwnProperty]=c', { allowPrototypes: false }],
        ['a[]=b&a[t]=u&a[hasOwnProperty]=c', { allowPrototypes: true }],
        ['a[]=b&a[hasOwnProperty]=c&a[x]=y', { allowPrototypes: false }],
        ['a[]=b&a[hasOwnProperty]=c&a[x]=y', { allowPrototypes: true }],
        ['foo[0].baz=bar&fool.bad=baz', { allowDots: true }],
        ['foo[0].baz=bar&fool.bad.boo=baz', { allowDots: true }],
        ['foo[0][0].baz=bar&fool.bad=baz', { allowDots: true }],
        ['foo[0].baz[0]=15&foo[0].bar=2', { allowDots: true }],
        ['foo[0].baz[0]=15&foo[0].baz[1]=16&foo[0].bar=2', { allowDots: true }],
        ['foo.bad=baz&foo[0]=bar', { allowDots: true }],
        ['foo.bad=baz&foo[]=bar', { allowDots: true }],
        ['foo[]=bar&foo.bad=baz', { allowDots: true }],
        ['foo.bad=baz&foo[]=bar&foo[]=foo', { allowDots: true }],
        ['foo[0].a=a&foo[0].b=b&foo[1].a=aa&foo[1].b=bb', { allowDots: true }],
        ['a[2]=b&a[99999999]=c'],
        ['{%:%}', { strictNullHandling: true }],
        ['{%:%}='],
        ['foo=%:%}'],
        ['_r=1&'],
        ['constructor[prototype][bad]=bad'],
        ['bad[constructor][prototype][bad]=bad'],
        ['a[][b]=c'],
        ['a[0][b]=c'],
        ['a[]=b&a[]=&a[]=c'],
        ['a[0]=b&a[1]&a[2]=c&a[19]=', { strictNullHandling: true, arrayLimit: 20 }],
        ['a[]=b&a[]&a[]=c&a[]=', { strictNullHandling: true, arrayLimit: 0 }],
        ['a[0]=b&a[1]=&a[2]=c&a[19]', { strictNullHandling: true, arrayLimit: 20 }],
        ['a[]=b&a[]=&a[]=c&a[]', { strictNullHandling: true, arrayLimit: 0 }],
        ['a[]=&a[]=b&a[]=c'],
        ['a[10]=1&a[2]=2', { arrayLimit: 20 }],
        ['a[1][b][2][c]=1', { arrayLimit: 20 }],
        ['a[1][2][3][c]=1', { arrayLimit: 20 }],
        ['a[1][2][3][c][1]=1', { arrayLimit: 20 }],
        ['a[4]=1&a[1]=2', { allowSparse: true }],
        ['a[1][b][2][c]=1', { allowSparse: true }],
        ['a[1][2][3][c]=1', { allowSparse: true }],
        ['a[1][2][3][c][1]=1', { allowSparse: true }],
        ['[]=&a=b'],
        ['[]&a=b', { strictNullHandling: true }],
        ['[foo]=bar'],
        ['a[3]=d&a[1]=b&a[3]=e&a[0]=a', { arrayLimit: 10 }],
        ['a[2][b]=c&a[2][d]=e&a[0]=x', { arrayLimit: 10 }],
        ['a=b'],
        ['a=b;c=d', { delimiter: ';' }],
        ['a=b; c=d', { delimiter: /[;,] */ }],
        ['a=b&c=d', { delimiter: true }],
        ['a=b&c=d', { parameterLimit: 1 }],
        ['a=b&c=d', { parameterLimit: Infinity }],
        ['a[0]=b', { arrayLimit: -1 }],
        ['a[0]=b', { arrayLimit: 0 }],
        ['a[-1]=b', { arrayLimit: -1 }],
        ['a[-1]=b', { arrayLimit: 0 }],
        ['a[0]=b&a[1]=c', { arrayLimit: -1 }],
        ['a[0]=b&a[1]=c', { arrayLimit: 0 }],
        ['a[0]=b&a[1]=c', { parseArrays: false }],
        ['a[]=b', { parseArrays: false }],
        ['?foo=bar', { ignoreQueryPrefix: true }],
        ['foo=bar', { ignoreQueryPrefix: true }],
        ['?foo=bar', { ignoreQueryPrefix: false }],
        ['foo=bar,tee', { comma: true }],
        ['foo[bar]=coffee,tee', { comma: true }],
        ['foo=', { comma: true }],
        ['foo', { comma: true }],
        ['foo', { comma: true, strictNullHandling: true }],
        ['a[0]=c'],
        ['a[]=c'],
        ['a[]=c', { comma: true }],
        ['a[0]=c&a[1]=d'],
        ['a[]=c&a[]=d'],
        ['a=c,d', { comma: true }],
        ['a=y,z', { comma: true, arrayLimit: 0 }],
        ['foo[]=1,2,3&foo[]=4,5,6', { comma: true }],
        ['foo[]=1,2,3&foo[]=', { comma: true }],
        ['foo[]=1,2,3&foo[]=,', { comma: true }],
        ['foo[]=1,2,3&foo[]=a', { comma: true }],
        ['foo%5B%5D=1,2,3&foo%5B%5D=4,5,6', { comma: true }],
        ['foo%5B%5D=1,2,3&foo%5B%5D=', { comma: true }],
        ['foo%5B%5D=1,2,3&foo%5B%5D=,', { comma: true }],
        ['foo%5B%5D=1,2,3&foo%5B%5D=a', { comma: true }],
        ['foo=a%2Cb', { comma: true }],
        ['foo=a%2C%20b,d', { comma: true }],
        ['foo=a%2C%20b,c%2C%20d', { comma: true }],
        ['a=b&c=d'],
        ['a[hasOwnProperty]=b', { allowPrototypes: false }],
        ['hasOwnProperty=b', { allowPrototypes: false }],
        ['toString', { allowPrototypes: false }],
        ['a[hasOwnProperty]=b', { allowPrototypes: true }],
        ['hasOwnProperty=b', { allowPrototypes: true }],
        ['toString', { allowPrototypes: true }],
        ['frozenProp', { allowPrototypes: false }],
        [']=toString'],
        [']]=toString'],
        [']hello]=toString'],
        ['[=toString'],
        ['[[=toString'],
        ['[hello[=toString'],
        ['a[b]=c&a=d', { strictMerge: false }],
        ['a[b]=c&a=toString', { strictMerge: false }],
        ['a[b]=c&a=toString', { strictMerge: false, allowPrototypes: true }],
        ['a[b]=c&a=toString', { strictMerge: false, plainObjects: true }],
        ['a[b]=c&a=', { strictMerge: false }],
        ['a[b]=c&a', { strictMerge: false, strictNullHandling: true }],
        ['a[b]=c&a=', { strictMerge: false, plainObjects: true }],
        ['a[b]=c&a=d'],
        ['a=d&a[b]=c'],
        ['a[b]=c&a=toString'],
        ['a[b]=c&a=toString', { plainObjects: true }],
        ['a[z]=o&a=p&a[y]=q&a[2]=keep&[a]=r'],
        ['a[z]=o&a=p&a[2]=keep&a[y]=q&[a]=r'],
        ['a[b]=1&a=x&a[c]=2&[a]=y'],
        ['a=x&a[]=y&a[c]=2&[a]=z'],
        ['a=x&a[b]=1&a[c]=2&[a]=y', { strictMerge: false }],
        ['a=x&a[b]=1&a[c]=2&[a]=y'],
        ['a=x&a[b]=1&a[2]=keep&a[c]=2&[a]=y'],
        ['a=x&a[b]=1&a[c]=2&[a]=y', { arrayLimit: 2, throwOnLimitExceeded: true }],
        ['a[z]=v0&a=v1&a[y]=v2&[a]=v3&[a]x=v4&a[2]=v5&[a]x1=v6', { arrayLimit: 2 }],
        ['a[2]=v1&a=v5&a=v7&[a]x=v9', { parseArrays: false, arrayLimit: 1 }],
        ['a[1]=x&a[0]=y', { arrayLimit: 0 }],
        ['a[][x]=1&a[][y]=2', { arrayLimit: 0 }],
        ['a[2]=x&a=y&a=z', { arrayLimit: 1 }],
        ['a[2]=x&a[]=y&a[]=z', { arrayLimit: 1 }],
        ['a[5]=x&a[]=y&a[]=z', { arrayLimit: 1 }],
        ['a[x]=v0&a=v1&a=v2&a[]=v3', { arrayLimit: 1 }],
        ['a=v0&a[1]=v1&a[x]=v2&a[]=v3', { arrayLimit: 1 }],
        ['a[x]=v0&a[0]=v1&a[]=v2', { arrayLimit: 0 }],
        ['a[x]=v0&a[25]=v1&a[30]=v2&a=v3'],
        ['a[x]=v0&a[25]=v1&a[40x]=v2&a=v3'],
        ['a=val1&a.b=val2', { allowDots: true }],
        ['a.b=val2&a=val1', { allowDots: true }],
        ['a.b=val2&a=val1&a.c=val3', { allowDots: true }],
        ['a.b=val2&a=val1&a=val3', { allowDots: true }],
        ['a=val1&a.b=val2&a=val3', { allowDots: true }],
        ['a=val1&a=val2&a=val3&a.b=val4', { allowDots: true }],
        ['a=val1&a.b=val2&a.b=val3', { allowDots: true }],
        ['a.b.c=val3&a.b=val2&a=val1', { allowDots: true }],
        ['categories[__proto__]=cats&categories[__proto__]=dogs&categories[some][json]=toInject', { allowPrototypes: true }],
        ['foo[__proto__][hidden]=value&foo[bar]=stuffs', { allowPrototypes: true }],
        ['foo[__proto__][hidden]=value&foo[bar]=stuffs', { allowPrototypes: true, plainObjects: true }],
        ['__proto__=a&b=c'],
        ['__proto__=a&b=c', { plainObjects: true }],
        ['__proto__=a&__proto__=b', { allowPrototypes: true }],
        ['__proto__=a&b=c', { allowPrototypes: true, plainObjects: true }],
        ['a[b]=c&a[hasOwnProperty]=d', { plainObjects: true }],
        ['a[]=b&a[c]=d', { plainObjects: true }],
        ['a[]=b', { parseArrays: false, plainObjects: true }],
        ['a[]=b&a[hasOwnProperty]=c', { parseArrays: false, plainObjects: true }],
        ['a=b', { charset: 'foobar' }],
        ['%A2=%BD', { charset: 'iso-8859-1' }],
        ['utf8=%e2%9c%93&a=%C3%B8', { charsetSentinel: true, charset: 'iso-8859-1' }],
        ['utf8=%E2%9c%93&a=%C3%B8', { charsetSentinel: true, charset: 'iso-8859-1' }],
        ['utf8=%26%2310003%3b&a=%F8', { charsetSentinel: true, charset: 'utf-8' }],
        ['x=%26%2355357%3B,%26%2356832%3B', { charset: 'iso-8859-1', comma: true, interpretNumericEntities: true }],
        ['utf8=%26%2310003%3B&x=%26%2355296%3B', { charsetSentinel: true, interpretNumericEntities: true }],
        ['foo=%26%2355357%3B%26%2356832%3B,%26%2355357%3B%26%2356832%3B', { charset: 'iso-8859-1', comma: true, interpretNumericEntities: true }],
        ['a=b,c,d', { comma: true, charset: 'iso-8859-1', interpretNumericEntities: true, arrayLimit: 2 }],
        ['a=b,c,d', { comma: true, charset: 'iso-8859-1', interpretNumericEntities: true, arrayLimit: 2, throwOnLimitExceeded: true }],
        ['%u263A=%u263A', { charset: 'iso-8859-1' }],
        ['a=1&b=2&c=3', { parameterLimit: 5, throwOnLimitExceeded: true }],
        ['a=1&b=2&c=3&d=4&e=5&f=6', { parameterLimit: 3, throwOnLimitExceeded: 'true' }],
        ['a=1&b=2&c=3&d=4&e=5&f=6', { parameterLimit: 3, throwOnLimitExceeded: true }],
        ['a=1&b=2', { parameterLimit: 1, throwOnLimitExceeded: true }],
        ['a=1&b=2&c=3&d=4&e=5', { parameterLimit: 3 }],
        ['a=1&b=2&c=3&d=4&e=5', { parameterLimit: 3, throwOnLimitExceeded: false }],
        ['a=1&b=2', { parameterLimit: 2, throwOnLimitExceeded: true }],
        ['a=1&b=2&c=3&d=4&e=5&f=6', { parameterLimit: Infinity }],
        ['a=1&b=2&c=3&d=4&e=5&f=6', { parameterLimit: Infinity, throwOnLimitExceeded: true }],
        ['a[]=1&a[]=2&a[]=3', { arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a[]=1&a[]=2&a[]=3&a[]=4', { arrayLimit: 3, throwOnLimitExceeded: 'true' }],
        ['a[]=1&a[]=2&a[]=3&a[]=4', { arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[]=1&a[]=2&a[]=3', { arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[1]=1&a[2]=2&a[3]=3&a[4]=4&a[5]=5&a[6]=6', { arrayLimit: 5 }],
        ['a[1001]=b', { arrayLimit: 1000, throwOnLimitExceeded: true }],
        ['a[0]=1&a[1]=2&a[2]=3&a[10]=4', { arrayLimit: 6, throwOnLimitExceeded: true, allowSparse: true }],
        ['a[2]=b', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[4]=b', { arrayLimit: 5, throwOnLimitExceeded: true, allowSparse: true }],
        ['a[1001]=b', { arrayLimit: 1000 }],
        ['a[]=1&a[]=2&a[]=3&a[]=4&a[]=5&a[]=6', { arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=1,2,3&a=4,5,6', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=v,v,v,v,v&a=v,v,v,v,v&a=v,v,v,v,v', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=x&a=y', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[]=x&a[]=y', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a=x&a[0]=y', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[0]=1&a[1]=2&a=3', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[0]=x&a=y', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[0]=x&a=y', { arrayLimit: 1 }],
        ['a[0]=x&a[]=y', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[0]=x&a[]=y', { arrayLimit: 1 }],
        ['a[]=new&a[19]=19&a[0]=0'],
        ['a[]=new&a[19]=19&a[0]=0', { throwOnLimitExceeded: true }],
        ['a[0]=w&a[19]=x&a[]=y'],
        ['a[19]=x&a=y'],
        ['a[19]=x&a=y', { throwOnLimitExceeded: true }],
        ['a=y&a[1]=x&a[0]=z', { arrayLimit: 2, throwOnLimitExceeded: true }],
        ['a[1]=x&a[]=y&a[]=z', { arrayLimit: 2 }],
        ['a[1]=x&a[]=y&a[]=z', { arrayLimit: 2, throwOnLimitExceeded: true }],
        ['a=y&a[19]=x'],
        ['a=y&a[19]=x', { throwOnLimitExceeded: true }],
        ['a=y&a[1]=x', { arrayLimit: 2 }],
        ['a=y&a[1]=x', { arrayLimit: 2, allowSparse: true, throwOnLimitExceeded: true }],
        ['a[0]=x&a[10]=y'],
        ['a[10]=y'],
        ['a[10]=y&a[b]=z'],
        ['a[19]=x&a[19][b]=y&a[0]=z'],
        ['[a]=x&a=y', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[b]=x&a=y', { arrayLimit: 1, throwOnLimitExceeded: true }],
        ['[a]=x&a=y', { arrayLimit: 1 }],
        ['a[b]=x&a=y', { arrayLimit: 1 }],
        ['a[b]=x&a=y', { arrayLimit: 2, throwOnLimitExceeded: true }],
        ['a=1,2,3&a=4', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=x,y&a=z', { comma: true, arrayLimit: 2, throwOnLimitExceeded: true }],
        ['a=x&a=y,z', { comma: true, arrayLimit: 2, throwOnLimitExceeded: true }],
        ['a=x,y&a=z', { comma: true, arrayLimit: 2, throwOnLimitExceeded: true, duplicates: 'first' }],
        ['a=x,y&a=z', { comma: true, arrayLimit: 2, throwOnLimitExceeded: true, duplicates: 'last' }],
        ['a=1,2,3&a=4,5,6', { comma: true, arrayLimit: 5 }],
        ['a=1,2,3,4,5,6&a=7,8', { comma: true, arrayLimit: 5 }],
        ['a[]=1&a[]=2&a[]=3&a[]=4,5', { comma: true, arrayLimit: 2 }],
        ['a=1,2,3,4,5,6&a=7,8&a=9,10', { comma: true, arrayLimit: 5 }],
        ['a=1,2,3,4,5,6&a=7,8', { comma: true, arrayLimit: 5, plainObjects: true }],
        ['a=1,2,3,4,5,6&a=7,8', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=y,z&a=x', { comma: true, arrayLimit: 1 }],
        ['a=x&a=y,z', { comma: true, arrayLimit: 2 }],
        ['a=x&a=y,z,w', { comma: true }],
        ['a[]=x&a[]=y,z', { comma: true, arrayLimit: 5 }],
        ['a[]=,', { comma: true, arrayLimit: 0 }],
        ['a=x&a=y,z,w', { comma: true, arrayLimit: 2, throwOnLimitExceeded: true }],
        ['a=x&a=y,z,w', { comma: true, arrayLimit: 2 }],
        ['a=x&a=y,z', { comma: true, arrayLimit: 1 }],
        ['a=x&a=y&a=1,2,3,4', { comma: true, arrayLimit: 3 }],
        ['a=x&a=y,z,w&a=v', { comma: true, arrayLimit: 2 }],
        ['a=x&a=y,z,w', { comma: true, arrayLimit: 2, plainObjects: true }],
        ['a=1,2,3&a=4,5,6', { comma: true, arrayLimit: 2 }],
        ['a[]=&a[]=,', { comma: true, arrayLimit: 0 }],
        ['a[]=x&a[]=y,z', { comma: true, arrayLimit: 0 }],
        ['a[]=1,2,3&a[]=4,5,6', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=1,2,3,4,5,6', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=1,2', { comma: true, arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[b]=1,2,3,4,5,6', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=1,2,3', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a=1,2,3,4,5', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a[]=1,2,3,4,5,6', { comma: true, arrayLimit: 5, throwOnLimitExceeded: true }],
        ['a[]=1,2,3,4', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[]=1,2', { comma: true, arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a[b][]=1,2,3,4', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[][]=1,2,3,4', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[]=5&a[]=1,2,3,4', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[]=1,2,3,4&a[]=5', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[]=1,2,3,4&a[]=5', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true, duplicates: 'first' }],
        ['a[]=5&a[]=1,2,3,4', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true, duplicates: 'last' }],
        ['a[]=1,2,3', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[]=1,2,3&a[]=4,5,6&a[]=7', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[b][]=1,2,3', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a[]=1,2,3,4', { comma: true, arrayLimit: 3 }],
        ['a[]=1,2,3', { comma: true, arrayLimit: 0, throwOnLimitExceeded: true }],
        ['a[0]=1,2,3,4', { comma: true, arrayLimit: 3 }],
        ['a=1,2,3&a=y', { comma: true, arrayLimit: 2, throwOnLimitExceeded: true, duplicates: 'last' }],
        ['a=x&a=1,2,3', { comma: true, arrayLimit: 2, throwOnLimitExceeded: true, duplicates: 'first' }],
        ['a[01]=x'],
        ['a[%2B1]=x'],
        ['a[1e1]=x'],
        ['a[1.0]=x'],
        ['a[1]=x'],
        ['a[0]=b&a[0]=c'],
        ['a[0]=b&a[0]=c', { duplicates: 'first' }],
        ['a[0]=b&a[0]=c', { duplicates: 'last' }],
        ['a[z]=o&a=p'],
        ['a[z]=o&a=p&a[y]=q'],
        ['a[20]=x&a=y'],
        ['a[][b]=c&a[][d]=e'],
        ['a[][b]=c&a[][b]=e'],
        ['a[0][b]=c&a[1][d]=e'],
        ['a[]=1&a[]=2', { depth: 0, duplicates: 'last' }],
        ['a[]=1&a[]=2', { depth: 0, duplicates: 'first' }],
        ['a[b][]=1&a[b][]=2', { depth: 1, duplicates: 'last' }],
        ['r[]=a,b&r[]=c', { depth: 0, comma: true }],
        ['a[0]=b,c', { depth: 0, comma: true }],
        ['toString=&toString=', { arrayLimit: -1 }],
        ['toString[0]=1', { arrayLimit: 0, throwOnLimitExceeded: true }],
        ['toString[n][toString]=', { depth: 1, strictDepth: true }],
        ['a[b][__proto__]=x'],
        ['a[b][__proto__]=x', { allowPrototypes: true }],
        ['a[b][__proto__]=x', { plainObjects: true }],
        ['a.=x', { allowDots: true }],
        ['a..b=x', { allowDots: true }],
        ['a.[b]=x', { allowDots: true }],
        ['r.r=x&r[r]=y', { allowDots: true, duplicates: 'last' }],
        ['r.r=x&r[r]=y', { allowDots: true, duplicates: 'first' }],
        ['r[r]=x&r[r]=y', { allowDots: true, duplicates: 'last' }],
        ['[a]=x&a=y', { duplicates: 'last' }],
        ['a=%20%'],
        ['a=%20%zz'],
        ['a=%20%', { charset: 'iso-8859-1' }],
        ['a%252eb=x&a%252Eb=y', { decodeDotInKeys: true }],
        ['a%252eb=x&a%252eb=y', { decodeDotInKeys: true, duplicates: 'last' }],
        ['a%252eb=x&a%252Eb=y', { allowDots: true, decodeDotInKeys: false, duplicates: 'last' }],
        ['a%253ab=x', { decodeDotInKeys: true }],
        ['a%252eb=x&a%252Eb=y', { decodeDotInKeys: true, duplicates: 'last' }],
        ['a%252eb=x&a%252Eb=y', { decodeDotInKeys: true, duplicates: 'first' }],
        ['a%252eb&a%252Eb=y', { decodeDotInKeys: true, duplicates: 'last' }],
        ['a.b%252ec=x&a.b%252Ec=y', { allowDots: true, decodeDotInKeys: true, duplicates: 'last' }],
        ['foo=bar&foo=baz'],
        ['foo=bar&foo=baz', { duplicates: 'combine' }],
        ['foo=bar&foo=baz', { duplicates: 'first' }],
        ['foo=bar&foo=baz', { duplicates: 'last' }],
        ['a=1&a=2&b[]=1&b[]=2', { duplicates: 'last' }],
        ['b[]=1&b[]=2', { duplicates: 'last' }],
        ['b[]=1&b[]=2', { duplicates: 'first' }],
        ['a=1&a=2&b[]=1&b[]=2', { duplicates: 'first' }],
        ['b[]=1&b[]', { duplicates: 'first' }],
        ['b[]=1&b[]', { duplicates: 'last' }],
        ['b[]&b[]=1', { duplicates: 'last' }],
        ['b[]=1&b[]', { duplicates: 'first', strictNullHandling: true }],
        ['[]=1&[]', { duplicates: 'first' }],
        ['a[0]=b&a[1]=c', { duplicates: 'first' }],
        ['a[0]=b&a[1]=c', { duplicates: 'last' }],
        ['a=b,c', { duplicates: 'first' }],
        ['a=b,c', { duplicates: 'last' }],
        ['a[b]=1&a[b]=2[]=3', { duplicates: 'last' }],
        ['a[b]=1&a[b]=2[]=3', { duplicates: 'first' }],
        ['a[b]=1&a[b]=2[]=3', { duplicates: 'combine' }],
        ['a[]=1&a=2', { duplicates: 'combine' }],
        ['a=1&a[b]=2', { duplicates: 'combine' }],
        ['a.b=1&a=2', { allowDots: true, duplicates: 'combine' }],
        ['a[b]=1&a=2', { depth: 0, duplicates: 'first' }],
        ['a[b]=1&a=2', { depth: 0, duplicates: 'last' }],
        ['[]=1&=2', { duplicates: 'first' }],
        ['[]=1&=2', { duplicates: 'last' }],
        ['a[b][c][d][e][f][g][h][i]=j', { depth: 1, strictDepth: true }],
        ['a[0][1][2][3][4]=b', { depth: 3, strictDepth: true }],
        ['a[b][c][0][d][e]=f', { depth: 3, strictDepth: true }],
        ['a[b][c][d][e]=true&a[b][c][d][f]=42', { depth: 3, strictDepth: true }],
        ['a[b][c][d][e]=true&a[b][c][d][f]=42', { depth: 0, strictDepth: true }],
        ['a[b]=c', { depth: 1, strictDepth: true }],
        ['a[b][c][d][e][f][g][h][i]=j', { depth: 1 }],
        ['a[b]=c', { depth: 1 }],
        ['a[b][c]=d', { depth: 2, strictDepth: true }],
        ['a[]=1&a[]=2&a[]=3', { arrayLimit: 3 }],
        ['a[]=1&a[]=2&a[]=3&a[]=4', { arrayLimit: 3 }],
        ['a[]=1', { arrayLimit: 1 }],
        ['a[]=1&a[]=2', { arrayLimit: 1 }],
        ['a=1,2,3', { comma: true, arrayLimit: 5 }],
        ['a=1,2,3,4', { comma: true, arrayLimit: 3 }],
        ['a=1,2,3,4', { comma: true, arrayLimit: 3, throwOnLimitExceeded: true }],
        ['a=1,2,3', { comma: true, arrayLimit: 1, throwOnLimitExceeded: true }],
        ['a=1,2,3', { comma: true, arrayLimit: 3 }],
        ['a[]=b&a[c]=d'],
        ['a[0]=b&a[c]=d'],
        ['a=b&a[]=c', { arrayLimit: 20 }],
        ['a=x&a=y&a[]=z', { arrayLimit: 1 }],
        ['a=x&a=y&a[]=z&a[]=w', { arrayLimit: 1 }],
        ['a[]=z&a=x&a=y', { arrayLimit: 1 }],
        ['a[0]=v0&a=v1&a=v2&a[]=v3', { arrayLimit: 1 }],
        ['a=x&a=y&a=z&a[1]=w', { arrayLimit: 2 }],
        ['a=v0&a[5]=v1&a[2]=v2&a[]=v3', { arrayLimit: 1 }],
        ['a[0][b]=1&a[1]=y&a[]=z&a[0][c]=2', { arrayLimit: 1 }],
        ['a=v0&a=v1&a[][x]=y', { arrayLimit: 1 }],
        ['a=,x&a[0]=y', { arrayLimit: 1, comma: true }],
        ['[a]=0&a[25]=v3&a[0]=v4', { arrayLimit: 20 }],
        ['a[y]=v0&a=v1&a[2]=v2&a[]=v3', { arrayLimit: 2 }],
        ['m[a]=1&m='],
        ['m=&m[a]=1'],
        ['a[b][c]=1&a[b]='],
        ['a[a]=x&a.a=', { allowDots: true }],
        ['m[a]=1&m', { strictNullHandling: true }],
        ['a[]=b&a=c', { arrayLimit: 20 }],
        ['a=b&a[0]=c', { arrayLimit: 20 }],
        ['a=b&a=c&a=d', { arrayLimit: 20 }],
        ['a=b&a=c&a=d', { arrayLimit: 1 }],
        ['m[20]=y&m=x'],
        ['m=x&m[20]=y&m=w'],
        ['m=x&m[0]=y', { arrayLimit: 0 }],
        ['m=x&m[]=y', { arrayLimit: 0 }],
        ['m=x&m[20]=y', { throwOnLimitExceeded: true }],
        ['m=x&m[20]=y'],
        ['m=x&m[20]=y&m[21]=z'],
        ['m=x&m[21]=z&m[20]=y'],
        ['m=x&m[1]=y', { arrayLimit: 0 }],
        ['m[k]=x&m[k][20]=y'],
        ['m=x&m[20][b]=y'],
        ['m=x&m[20]=y', { plainObjects: true }],
        ['a[]=b&a[1]=c&a=d', { arrayLimit: -1 }],
        ['a[]=b&a[1]=c&a=d', { arrayLimit: 0 }],
        ['a[]=b&a[1]=c&a=d', { arrayLimit: 1 }],
    ];
}
