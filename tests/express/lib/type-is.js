/* src/express/lib/type-is.js against type-is as Express 5.3.0 resolves it (with media-typer and
 * content-type): typeis(req, types), .is, .hasBody, .normalize and .match on the cases of its test
 * suite, edge cases and a seeded random set. CHECK_SEED and CHECK_SCALE change the random part. */
const typeis = require('../../../src/express/lib/type-is.js');
const reference = require(require.resolve('type-is', { paths: [require.resolve('express')] }));

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

/* the TypeErrors an engine raises on misuse (a number for a string) quote the code's own expressions:
 * those are compared by their class */
const ENGINE_ERROR = /is not a function|is not an object|Cannot read properties/;
const outcome = (fn) => {
    try {
        return JSON.stringify(fn());
    } catch (error) {
        return `throws ${error.name}: ${ENGINE_ERROR.test(error.message) ? '(engine)' : error.message}`;
    }
};
const show = (args) => args.map((arg) => (typeof arg === 'function' ? 'function' : JSON.stringify(arg))).join(', ');

let cases = 0;
let failures = 0;
const check = (what, method, ...args) => {
    cases++;
    const call = (module) => () => (method === 'typeis' ? module(...args) : module[method](...args));
    const actual = outcome(call(typeis));
    const expected = outcome(call(reference));
    if (actual !== expected && ++failures <= 10) {
        console.error(`differs: ${what} ${method}(${show(args)})\n  expected ${expected}\n  actual   ${actual}`);
    }
};
/* a request with a body (chunked) and this Content-Type, as the test suite of type-is makes them */
const request = (type) => ({ headers: { 'content-type': type || undefined, 'transfer-encoding': 'chunked' } });

/* the test suite of type-is 2.1.0 */
const ANY = [undefined, null, true, function () {}];
const IS = [
    ['application/json', '*/*'], ['', ['application/json']], ['application/vnd+json', 'application/*+json'], ['application/vnd+json', 'application/json'],
    ['application/vnd+json', '*/*'], ['application/vnd+json', 'application/vnd+json'], ['application/vnd+json', '+json'],
    ['application/vnd+json', 'text/*+json'], ['application/vnd+json', '*/vnd+json'], ['application/x-www-form-urlencoded', ['json', 'urlencoded']],
    ['application/x-www-form-urlencoded', ['urlencoded', 'json']], ['application/x-www-form-urlencoded', ['urlencoded']], ['bogus', '*/*'], [],
    ['image/png', ['bogus']], ['image/png', ['image/*']], ['image/png', ['image/*', 'image/png']], ['image/png', ['image/jpeg']], ['image/png'],
    ['image/png', 'image/png', 'image/*'], ['image/png', ['image/png']], ['image/png', ['image/*', 'text/*']], ['image/png', ['*/jpeg']],
    ['image/png', ['.jpeg']], ['image/png', ['jpeg']], ['image/png', ['*/png']], ['image/png', '.png'], ['image/png', ['.png']], ['image/png', ['png']],
    ['image/png', ['something/bogus*']], ['image/png', ['text/*', 'application/*']], ['image/png', ['text/*']],
    ['image/png', ['text/html', 'text/plain', 'application/json']], ['image/png', ['text/*', 'image/*']], ['multipart/form-data', ['multipart']],
    ['multipart/form-data', ['multipart/*']], [null, ['image/*']], ['text/html**', ['text/*']], ['text/html', '*/*'], ['text/html', ['text/html/']],
    ['text/HTML', ['text/*']], ['text/html', ANY], ['text/xml', '*/*'], [undefined, ['text/*', 'image/*']],
    [request('image/png'), ['html']], [request('image/png'), ['jpeg']], [request('image/png'), ['png']]
];
for (const args of IS) check('suite', 'is', ...args);
const TYPEIS = [
    ['application/json', ['*/*']], ['application/vnd+json', ['*/*']], ['bogus', ['*/*']], ['text/html', ['*/*']], ['text/xml', ['*/*']],
    ['application/vnd+json', 'application/*+json'], ['application/vnd+json', 'application/json'], ['application/vnd+json', 'application/vnd+json'],
    ['image/png', ['bogus']], ['image/png'], ['image/png', ['image/*']], ['image/png', ['image/*', 'image/png']], ['image/png', ['image/jpeg']],
    ['image/png', 'image/png', 'image/*'], ['image/png', ['image/png']], ['image/png', ['image/*', 'text/*']], ['image/png', ['*/jpeg']],
    ['image/png', ['.jpeg']], ['image/png', ['jpeg']], ['application/vnd+json', '+json'], ['application/x-www-form-urlencoded', ['json', 'urlencoded']],
    ['multipart/form-data', ['multipart']], ['multipart/form-data', ['multipart/*']], ['image/png', ['*/png']], ['image/png', '.png'],
    ['image/png', ['.png']], ['image/png', ['png']], ['image/png', ['something/bogus*']], ['image/png', ['text/*', 'application/*']],
    ['image/png', ['text/*']], ['text/html', ['text/html/']], ['image/png', ['text/html', 'text/plain', 'application/json']],
    ['image/png', ['text/*', 'image/*']], ['application/vnd+json', 'text/*+json'], ['text/html', ['text/*']], ['text/html', ANY],
    ['application/x-www-form-urlencoded', ['urlencoded', 'json']], ['application/x-www-form-urlencoded', ['urlencoded']],
    ['application/vnd+json', '*/vnd+json'], ['text/html; charset=utf-8', ['text/*']], ['text/html ; charset=utf-8', ['text/*']],
    ['text/HTML', ['text/*']], ['text/html**', ['text/*']], [undefined, ['image/*']], ['', ['text/*']]
];
for (const [type, ...types] of TYPEIS) check('suite', 'typeis', request(type), ...types);
for (const req of [{ headers: {} }, { headers: { 'content-type': 'image/png' } }]) {
    for (const types of [[], [['image/*']], ['image/*', 'text/*'], ['*/*']]) check('suite, no body', 'typeis', req, ...types);
}
for (const headers of [{ 'content-length': '1' }, { 'content-length': '0' }, { 'content-length': 'bogus' }, { 'transfer-encoding': 'chunked' }, {}]) {
    check('suite', 'hasBody', { headers });
}
for (const type of ['*/*', 42, 'application/json', [], {}, function () {}, 'image/*', 'json', '+json', 'multipart', null, 'unknown', 'urlencoded']) {
    check('suite', 'normalize', type);
}
const MATCH = [
    [false, 'text/html'], ['*/html', 'application/html'], ['*/html', 'text/html'], ['*/html', 'text/html+xml'], ['*/html', 'text/xml'],
    ['text/*', 'application/xml'], ['text/html', 'application/html'], ['text/html', 'text/html'], ['text/html', 'text/html+xml'],
    ['text/html', 'text/plain'], ['text/html', 'text/xml'], ['*/*', 'text/html'], ['*/*', 'text/html+xml'], ['text/*', 'text/html'],
    ['text/*', 'text/html+xml'], ['text/*', 'text/xml'], ['*/*+xml', 'text/html'], ['*/*+xml', 'text/html+xml']
];
for (const args of MATCH) check('suite', 'match', ...args);

const EDGE_TYPES = ['', ' ', 'text/html', ' text/html ', '\ttext/html\t;x', 'TEXT/HTML', 'text/html;', 'text/html,text/plain', 'text /html', 'text/ html',
    'text//html', 'text/html/', '/html', 'text/', 'a/b', '0/1', 'a!#$&^_-/b!#$&^_.+-', '!a/b', 'a/!b', 'a/.b', 'a.b/c', 'a+b/c', 'a/b+c+d',
    'x'.repeat(127) + '/y', 'x'.repeat(128) + '/y', 'x/' + 'y'.repeat(127), 'x/' + 'y'.repeat(128), 'text/K', 'text/\u212a', 'İ/x', 'té/x',
    'text/html\n', 'application/vnd.api+json', 'application/ld+json; profile="x"', 'multipart/form-data; boundary=x', 'image/svg+xml',
    'application/x-www-form-urlencoded'];
const EDGE_EXPECTED = ['*', '*/*', '+', '+json', '+xml', '*/*+json', '*+json', 'text/*', '*/html', 'text/*+json', 'a/*+', 'a/+', '*/+', 'a/*+b',
    'html', 'json', 'urlencoded', 'multipart', 'png', '.png', 'x.html', '/', 'a/b/c', 'text/html', 'TEXT/HTML', '*/**', 'json+', 'K', '', 7, null];
for (const type of EDGE_TYPES) {
    check('edge', 'is', type);
    for (const expected of EDGE_EXPECTED) {
        check('edge', 'is', type, expected);
        if (typeof expected === 'string') check('edge', 'match', expected, type.trim().toLowerCase());
    }
    check('edge', 'is', type, EDGE_EXPECTED);
    check('edge', 'typeis', request(type), ...EDGE_EXPECTED.slice(0, 6));
}
for (const value of [0, 42, true, {}, [], ['text/html'], { headers: {} }]) check('non-string', 'is', value, ['text/*']);
for (const args of [[null, 'a/b'], [undefined, 'a/b'], [7, 'a/b'], ['a/b', null], ['a/b', 7], [new String('a/b'), 'a/b'], ['a/b', new String('a/b')]]) {
    check('non-string', 'match', ...args);
}
for (const value of [undefined, null, '', ' 12 ', '0x10', '1e3', 'abc', 0, NaN, [], [1], {}, true]) {
    check('edge', 'hasBody', { headers: { 'content-length': value } });
    check('edge', 'hasBody', { headers: { 'transfer-encoding': value } });
}

const TYPES = ['text', 'TEXT', 'application', 'image', 'multipart', '*', 'x-y', 'vnd', 'a', '', 'bad type'];
const SUBTYPES = ['html', 'HTML', 'json', 'plain', 'vnd+json', 'ld+json', 'svg+xml', 'x-www-form-urlencoded', 'form-data', '*', '*+json', 'a.b', '', 'x y'];
const EXPECTED = ['html', 'json', 'urlencoded', 'multipart', 'png', 'text', 'txt', 'svg', '+json', '+xml', 'bogus', '*/*', 'text/*', 'image/*',
    'application/json', 'application/*+json', '*/json', 'text/html'];
const ROUNDS = 40000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    let type = pick(['', ' ', '\t']) + pick(TYPES) + (random() < 0.95 ? '/' : '') + pick(SUBTYPES);
    if (random() < 0.3) type += pick([';', '; charset=utf-8', ' ;x=1', ', a/b']);
    const expected = Array.from({ length: Math.floor(random() * 4) }, () => (random() < 0.5 ? pick(EXPECTED) : `${pick(TYPES)}/${pick(SUBTYPES)}`));
    const roll = random();
    if (roll < 0.4) check('random', 'is', type, expected);
    else if (roll < 0.7) check('random', 'typeis', request(type), ...expected);
    else check('random', 'match', expected[0] ?? '*/*', type.trim().toLowerCase());
}

console.log(`type-is: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
