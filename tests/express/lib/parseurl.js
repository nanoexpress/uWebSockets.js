/* src/express/lib/parseurl.js against parseurl as Express 5.3.0 resolves it: the parsed object (its
 * class, fields and field order) for the cases of its test suite, edge cases and a seeded random set,
 * and the caching on req._parsedUrl / req._parsedOriginalUrl, also across the two modules.
 * CHECK_SEED and CHECK_SCALE change the random part. */
const { Url } = require('url');
const parseurl = require('../../../src/express/lib/parseurl.js');
const reference = require(require.resolve('parseurl', { paths: [require.resolve('express')] }));

/* url.parse() is deprecated (DEP0169) on Node 24 and later and on Bun: both modules call it alike */
process.noDeprecation = true;

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const describe = (value) => (value instanceof Url ? `Url ${JSON.stringify(value)}` : JSON.stringify(value));
const outcome = (fn) => {
    try {
        return describe(fn());
    } catch (error) {
        return `throws ${error.name}: ${error.message}`;
    }
};

let cases = 0;
let failures = 0;
const compare = (what, input, actual, expected) => {
    cases++;
    if (actual !== expected && ++failures <= 10) {
        console.error(`differs: ${what} ${JSON.stringify(input)}\n  expected ${expected}\n  actual   ${actual}`);
    }
};
const check = (what, url, originalUrl) => {
    compare(`${what} parseurl`, url, outcome(() => parseurl({ url, originalUrl })), outcome(() => reference({ url, originalUrl })));
    compare(`${what} original`, [url, originalUrl], outcome(() => parseurl.original({ url, originalUrl })), outcome(() => reference.original({ url, originalUrl })));
};

/* a script of reads and changes on one request: which reads return the object of the read before */
const SCRIPT = [
    ['parse'], ['parse'], ['token'], ['parse'], ['url', '/bar/baz'], ['parse'], ['original'], ['original'], ['token'], ['original'],
    ['url', '/baz'], ['original'], ['parse'], ['originalUrl', '/a?b'], ['original'], ['original'], ['url', '/foo/bar '], ['parse'],
    ['parse'], ['originalUrl', undefined], ['original'], ['parse'], ['url', undefined], ['parse'], ['original'], ['url', '/x'],
    ['parsedUrl', {}], ['parse'], ['parsedUrl', null], ['parse'], ['parsedUrl', 'string'], ['parse'], ['originalUrl', 42], ['original']
];
const play = (module, initialUrl, initialOriginal) => {
    const req = { url: initialUrl, originalUrl: initialOriginal };
    const log = [];
    let last;
    for (const [step, value] of SCRIPT) {
        if (step === 'url') req.url = value;
        else if (step === 'originalUrl') req.originalUrl = value;
        else if (step === 'parsedUrl') req._parsedUrl = value;
        else if (step === 'token' && last) last._token = 'kept';
        else if (step === 'parse' || step === 'original') {
            const result = outcome(() => (step === 'parse' ? module(req) : module.original(req)));
            const current = step === 'parse' ? req._parsedUrl : req._parsedOriginalUrl;
            log.push(`${step} ${result} ${current === last ? 'same object' : 'new object'}`);
            last = current;
        }
    }
    return log.join('\n');
};
for (const [url, original] of [['/foo/bar', '/foo/bar'], ['/foo/bar ', '/foo/bar '], ['/a?b=c', undefined], ['http://h/p?q', '/o']]) {
    compare('caching', [url, original], play(parseurl, url, original), play(reference, url, original));
}

/* an object parsed by one module is kept by the other */
for (const url of ['/foo/bar?x=1', '/a b', 'http://h/']) {
    const req = { url };
    const first = reference(req);
    compare('cache shared with the reference', url, String(parseurl(req) === first), 'true');
    const original = { url, originalUrl: url };
    const firstOriginal = parseurl.original(original);
    compare('cache shared with the reference', url, String(reference.original(original) === firstOriginal), 'true');
}

/* the test suite of parseurl 1.3.3 */
const SUITE = [['/foo/bar'], ['/foo/bar?fizz=buzz'], ['http://localhost:8888/foo/bar'], ['//todo@txt'], [undefined], ['/foo/bar ', '/foo/bar '],
    ['/foo/bar', '/foo/bar'], ['/bar', '/foo/bar'], ['/bar/baz'], [undefined, undefined]];
for (const [url, original] of SUITE) check('suite', url, original);

const EDGE = ['', '/', '/?', '/??', '/?a?b', '/#', '/a#b', '/a b', '/a\tb', '/a\nb', '/a\fb', '/a\rb', '/a\u00a0b', '/a\ufeffb', '/a\u000bb',
    '/a\u2028b', '/%20', '/a?b c', '/é', '/\u{1f600}', '/\ud800', '//a/b', '///', '/\\a', '\\a', 'a/b', '?a', '#a', '*', 'http://a:b@h:1/p?q#f',
    'HTTP://H/', 'mailto:x@y', 'javascript:alert(1)', 'http://[::1]:8080/', 'http://h:65536/', 'http://a b/', ' /a', '/a ', '\t/a', 'x'.repeat(10000)];
for (const url of EDGE) check('edge', url, random() < 0.5 ? url : undefined);
for (const url of [null, 0, 42, {}, [], ['/a'], true]) check('non-string', url, url);

const PIECES = ['/', '/', 'a', 'B', '1', '.', '..', '?', '&', '=', '#', ' ', '\t', '%', '%20', '+', ':', '@', '//', 'http:', 'https://h',
    '\u00a0', '\ufeff', 'é', '\\', ';', ',', '\r', '\n', '*', '~', '[', ']', '{'];
const ROUNDS = 30000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    let url = random() < 0.8 ? '/' : '';
    for (let n = Math.floor(random() * 10); n > 0; n--) url += pick(PIECES);
    check('random', url, random() < 0.3 ? url + pick(['', '?x', 'y']) : undefined);
}

console.log(`parseurl: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
