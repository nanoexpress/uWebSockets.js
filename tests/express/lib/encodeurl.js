/* src/express/lib/encodeurl.js against encodeurl as Express 5.3.0 resolves it: the cases of its test
 * suite, edge cases and a seeded random set. CHECK_SEED and CHECK_SCALE change the random part. */
const encodeUrl = require('../../../src/express/lib/encodeurl.js');
const reference = require(require.resolve('encodeurl', { paths: [require.resolve('express')] }));

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const outcome = (fn) => {
    try {
        return JSON.stringify(fn());
    } catch (error) {
        return `throws ${error.name}: ${error.message}`;
    }
};

let cases = 0;
let failures = 0;
const check = (what, input) => {
    cases++;
    const actual = outcome(() => encodeUrl(input));
    const expected = outcome(() => reference(input));
    if (actual !== expected && ++failures <= 10) {
        console.error(`differs: ${what} ${JSON.stringify(String(input)).slice(0, 200)}\n  expected ${expected.slice(0, 300)}\n  actual   ${actual.slice(0, 300)}`);
    }
};

/* the test suite of encodeurl 2.0.3 */
const SUITE = [
    'http://localhost/foo/bar.html?fizz=buzz#readme', 'http://[::1]:8080/foo/bar', 'http:\\\\localhost\\foo\\bar.html',
    'http://localhost/\nsnow.html', 'http://localhost/\fsnow.html', 'http://localhost/\rsnow.html', 'http://localhost/ snow.html',
    'http://localhost/\0snow.html', 'http://localhost/%20snow.html', 'http://localhost/%F0snow.html', 'http://localhost/%foo%bar%zap%',
    '/%A', '/a%2', '/%%41', '/%2%20snow.html', '/%\\', '/%2\\', '/%^%|%[',
    'http://localhost/👻 snow.html', 'http://localhost/\uD83Dfoo\uDC7B <\uDC7B\uD83D>.html', '\uD800\uD800\uD800',
    '\uDC00\uDC00\uDC00', '\uD800👻\uDC00', 'http://localhost/\uD83D', '\uDC7Bfoo'
];
for (let row = 0; row < 16; row++) {
    let input = '/';
    for (let column = 0; column < 16; column++) input += String.fromCharCode(row * 16 + column);
    SUITE.push(input);
}
for (const run of ['a', ' ', '%', '日', '👻', '\uD800', '%20', '% 日', '%👻']) {
    SUITE.push(run.repeat(Math.floor(100000 / run.length)));
}
SUITE.push('%'.repeat(100000) + '41', '%👻'.repeat(1025) + '%%41%2%20%A');
for (const input of SUITE) check('suite', input);

const EDGE = ['', '%', '%%', '%4', '%41', '%4g', '%G1', 'a%', '\u007f', '\u0080', '\u07ff', '\u0800', '\uffff', '\ud7ff', '\ue000',
    '\u{10ffff}', '\u{10000}', '\udc00\ud800', '\ud800', '\udfff', 'x\ud800', 'x\ud800y', '/a b/c?d=e f#g h', '{}`"<>|\\^[]'];
for (const input of EDGE) check('edge', input);
for (const input of [undefined, null, 0, 1.5, true, {}, ['/a b', 'c'], { toString: () => '/a b' }, Symbol('x'), 10n]) check('non-string', input);

const PIECES = ['a', '/', '?', '#', '=', '&', ' ', '%', '%2', '%20', '%zz', '%%', '"', '<', '>', '`', '{', '}', '|', '\\', '^',
    '[', ']', '\t', '\n', '\x00', '\x7f', '\x80', '\u00e9', '\u07ff', '\u0800', '\u20ac', '\uffff', '\u{1f600}', '\ud83d', '\ude00', '\udbff', '\udc00'];
const ROUNDS = 100000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    let input = '';
    for (let n = Math.floor(random() * 14); n > 0; n--) input += pick(PIECES);
    check('random', input);
}

console.log(`encodeurl: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
