/* src/express/lib/content-type.js against content-type as Express 5.3.0 resolves it (2.x: parse() of a
 * string with the options comma, start and parameters; format()): the cases of its test suite, edge
 * cases and a seeded random set. The parsed object is compared with its field order and the
 * prototype-less parameters. CHECK_SEED and CHECK_SCALE change the random part. */
const contentType = require('../../../src/express/lib/content-type.js');
const reference = require(require.resolve('content-type', { paths: [require.resolve('express')] }));

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const describe = (value) => {
    if (typeof value !== 'object' || value === null) return typeof value === 'string' ? JSON.stringify(value) : String(value);
    const kind = value instanceof Object ? '' : 'no-prototype ';
    return `${kind}{${Object.keys(value).map((key) => `${JSON.stringify(key)}: ${describe(value[key])}`).join(', ')}}`;
};
/* the TypeErrors an engine raises on misuse (a number for a string) quote the code's own expressions:
 * those are compared by their class */
const ENGINE_ERROR = /is not a function|is not an object|Cannot read properties/;
const outcome = (fn) => {
    try {
        return describe(fn());
    } catch (error) {
        return `throws ${error.name}: ${ENGINE_ERROR.test(error.message) ? '(engine)' : error.message}`;
    }
};

let cases = 0;
let failures = 0;
const compare = (what, input, actual, expected) => {
    cases++;
    if (actual !== expected && ++failures <= 10) {
        console.error(`differs: ${what} ${describe(input)}\n  expected ${expected}\n  actual   ${actual}`);
    }
};
const checkParse = (what, header, options) => {
    compare(`parse ${what}`, [header, options], outcome(() => contentType.parse(header, options)), outcome(() => reference.parse(header, options)));
};
const checkFormat = (what, obj) => {
    compare(`format ${what}`, obj, outcome(() => contentType.format(obj)), outcome(() => reference.format(obj)));
};

/* the test suite of content-type 2.1.0 */
const PARSE = [
    [''], ['text/html'], [' '], ['null'], ['undefined'], ['/'], ['text / plain'], ['text/$plain'], ['text/"plain"'], ['text/p£ain'],
    ['text/(plain)'], ['text/@plain'], ['text/plain,wrong'], ['image/svg+xml'], [' text/html '], ['text/html; charset=utf-8; foo=bar'],
    ['text/html ; charset=utf-8 ; foo=bar'], ['text/html; charset='], ['text/html; charset=""'], ['text/html; charset= '],
    ['text/html; charset = utf-8'], ['IMAGE/SVG+XML'], ['text/html; Charset=UTF-8'], ['text/html; charset="UTF-8"'],
    ['text/html; charset = "UT\\F-\\\\\\"8\\""'], ['text/html; param="charset=\\"utf-8\\"; foo=bar"; bar=foo'],
    ['text/html;;;; charset=utf-8;; foo=bar;'], ['text/plain; foo="bar'], ['text/plain; foo="bar\\'], ['text/plain; foo="bar"baz'],
    ['text/plain; foo="bar"baz; charset=utf-8'], ['text/plain; foo=bar"baz'], ['text/plain; foo=bar=baz'],
    ['text/html; charset=utf-8; charset=iso-8859-1'], ['text/html; Charset=utf-8; charset=iso-8859-1'],
    ['text/html; Charset="utf-8"; charset="iso-8859-1"'], ['text/html; charset=utf-8; foo=bar', { parameters: false }],
    ['ignored, text/html; charset=utf-8', { start: 9 }], ['text/html, application/json;q=0.9, */*;q=0.8', { comma: true }],
    ['text/html, application/json;q=0.9, */*;q=0.8', { comma: true, start: 10 }], ['text/html, application/json;q=0.9, */*;q=0.8', { comma: true, start: 34 }],
    ['text/html, application/json', { comma: true }], ['text/html; charset=utf-8, application/json; charset=utf-16', { comma: true }],
    ['text/html; invalid, application/json', { comma: true }], ['text/html; profile="compact,print"; charset=utf-8, application/json', { comma: true }],
    ['text/html, application/json']
];
for (const [header, options] of PARSE) checkParse('suite', header, options);
const FORMAT = [
    { type: 'text/html' }, { type: 'image/svg+xml' }, { type: 'IMAGE/SVG+XML' }, { type: 'text/html', parameters: { Charset: 'utf-8' } },
    { type: 'text/html', parameters: { Charset: 'utf-8', charset: 'iso-8859-1' } }, { type: 'text/html', parameters: { charset: 'utf-8' } },
    { type: 'text/html', parameters: { foo: 'bar or "baz"' } }, { type: 'text/html', parameters: { foo: '' } },
    { type: 'text/html', parameters: { charset: 'utf-8', foo: 'bar', bar: 'baz' } }, { type: 'text/' }, { type: ' text/html' },
    { type: 'image/svg', parameters: { 'foo/': 'bar' } }, { type: 'image/svg', parameters: { foo: 'bar\u0000' } },
    { type: 'text/html', parameters: { foo: 'bar\tbaz' } }, { type: 'text/html', parameters: { foo: 'bar\u000bbaz' } }
];
for (const obj of FORMAT) checkFormat('suite', obj);

/* what Express does with it: the charset of a Content-Type set to utf-8 */
for (const type of ['text/html', 'text/html; charset=iso-8859-1', 'application/json; charset="utf-8"; x=1', 'text/plain;charset=utf-8', 'TEXT/HTML ; Q=1', 'bad type', 'x/y; a=b"']) {
    const setCharset = (module) => () => {
        const parsed = module.parse(type);
        parsed.parameters.charset = 'utf-8';
        return module.format(parsed);
    };
    compare('setCharset', type, outcome(setCharset(contentType)), outcome(setCharset(reference)));
}

const EDGE = [
    ['\t text/html \t; \tq\t=\t1\t'], ['text/html;'], ['text/html; ;'], ['text/html; ='], ['text/html; =x'], ['text/html; a'], ['text/html; a=b; c'],
    ['text/html; a="b\\'], ['text/html; a="\\"'], ['text/html; a="\\\\"'], ['text/html; a=""b'], ['text/html; a="x"  ;b=y'], ['a; b="c,d", e', { comma: true }],
    [',,', { comma: true }], [', a', { comma: true, start: 1 }], ['a,', { comma: true, start: 2 }], ['a', { start: 5 }], ['abc', { start: -1 }],
    ['İ/x'], ['TEXT/\u212a'], ['text/html; İ=1'], ['text/html; __proto__=x; constructor=y; toString=z'], ['text/html; 1=a; 0=b; x=c'],
    ['text/html; q=1; Q=2'], ['a/b', null], ['a/b', {}], ['a/b', { comma: 1 }], ['a/b', { parameters: 0 }], ['a/b;c=d', { parameters: null }],
    ['\ud800/x; y="\udfff"'], ['text/html; charset=utf-8'.repeat(1000)]
];
for (const [header, options] of EDGE) checkParse('edge', header, options);
for (const header of [undefined, null, 42, {}, ['a/b']]) checkParse('non-string', header);
const FORMAT_EDGE = [
    { type: 'a/b', parameters: { x: undefined } }, { type: 'a/b', parameters: { x: null } }, { type: 'a/b', parameters: { x: 5 } },
    { type: 'a/b', parameters: { x: {} } }, { type: 'a/b', parameters: { x: ['a b'] } }, { type: 'a/b', parameters: { x: ['ab'] } },
    { type: 'a/b', parameters: { x: 'é' } }, { type: 'a/b', parameters: { x: 'Ā' } }, { type: 'a/b', parameters: { x: '\\"' } },
    { type: 'a/b', parameters: { x: '\x7f' } }, { type: 'a/b', parameters: { é: 'x' } }, { type: 'a/b', parameters: { '': 'x' } },
    { type: 'a/b', parameters: { 'a b': 'x' } }, { type: 'a/b', parameters: null }, { type: 'a/b', parameters: 'xy' }, { type: 'a/b', parameters: [1, 2] },
    { type: '' }, {}, { type: 'a' }, { type: 'a/' }, { type: '/b' }, { type: 'a/b/c' }, { type: 'a/b ' }, { type: 'aĀ/b' }, { type: ['a/b'] },
    { type: ['a/b'], parameters: { x: 'y' } }, { type: 7 }, { type: { toString: () => 'a/b' } }, { type: Symbol('x') },
    { type: { toString: () => 'a/b', valueOf: () => 'c/d' }, parameters: { x: 'y' } }, { type: 'a/b', parameters: { x: Symbol('x') } },
    { type: 'a/b', parameters: { x: { toString: () => 'tok', valueOf: () => 'v' } } }, { type: 'a/b', parameters: { x: 5n } },
    { type: 'a/b', parameters: { x: { toString: () => 'q r', valueOf: () => 'v' } } }
];
for (const obj of FORMAT_EDGE) checkFormat('edge', obj);
/* how many times format() converts a parameter value to a string */
const conversions = (impl) => {
    let count = 0;
    const value = { toString: () => (count++, 'tok') };
    return `${impl.format({ type: 'a/b', parameters: { x: value, y: value } })} after ${count}`;
};
compare('format conversions', 'a counting toString', outcome(() => conversions(contentType)), outcome(() => conversions(reference)));
for (const obj of [undefined, null, 'text/html', 5]) checkFormat('non-object', obj);

const TYPES = ['text/html', 'TEXT/Plain', 'application/json', '*/*', 'image/*', 'a', '', ' ', 'x/y+z', 'b@d/t', 'İ', 'text/ html'];
const NAMES = ['charset', 'Charset', 'q', 'Q', 'foo', 'level', '', ' ', 'a b', 'x;y', 'é'];
const VALUES = ['utf-8', 'UTF-8', '0.5', '', ' ', '"quoted"', '"a;b,c"', '"es\\"c\\\\aped"', '"unterminated', '"x"y', 'a=b', ' padded ', '\t', 'é', '"\\'];
const SEPARATORS = [';', '; ', ' ;', ';;', ' ; ', ',', ', ', ';\t'];
const header = () => {
    let str = pick(['', ' ', '\t']) + pick(TYPES);
    for (let n = Math.floor(random() * 4); n > 0; n--) {
        str += pick(SEPARATORS);
        const roll = random();
        str += roll < 0.15 ? pick(TYPES) : roll < 0.25 ? pick(NAMES) : pick(NAMES) + pick(['=', ' =', '= ', ' = ']) + pick(VALUES);
    }
    return str;
};
const options = (str) => {
    const roll = random();
    if (roll < 0.3) return undefined;
    if (roll < 0.4) return { parameters: false };
    return { comma: random() < 0.7, start: random() < 0.5 ? undefined : Math.floor(random() * (str.length + 2)) };
};
const ROUNDS = 50000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    const str = header();
    checkParse('random', str, options(str));
    if (round % 4 === 0) {
        const parameters = {};
        for (let n = Math.floor(random() * 4); n > 0; n--) parameters[pick(NAMES)] = random() < 0.95 ? pick(VALUES) : pick([undefined, 1, null]);
        checkFormat('random', { type: pick(TYPES), parameters });
    }
}

console.log(`content-type: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
