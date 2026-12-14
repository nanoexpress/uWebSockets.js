/* src/express/lib/escape-html.js against escape-html as Express 5.3.0 resolves it: the documented
 * example, edge cases and a seeded random set. CHECK_SEED and CHECK_SCALE change the random part. */
const escapeHtml = require('../../../src/express/lib/escape-html.js');
const reference = require(require.resolve('escape-html', { paths: [require.resolve('express')] }));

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
    const actual = outcome(() => escapeHtml(input));
    const expected = outcome(() => reference(input));
    if (actual !== expected && ++failures <= 10) {
        console.error(`differs: ${what} ${JSON.stringify(String(input)).slice(0, 200)}\n  expected ${expected.slice(0, 300)}\n  actual   ${actual.slice(0, 300)}`);
    }
};

if (escapeHtml('foo & bar') !== 'foo &amp; bar') {
    failures++;
    console.error('the documented example differs');
}

const EDGE = ['', '"', '&', "'", '<', '>', '"&\'<>', 'plain text', '<a href="x">it\'s & done</a>', '&amp;', 'é<ü>\u2028',
    '😀<', 'a'.repeat(100000) + '<', '<' + 'a'.repeat(100000), '<>'.repeat(50000), 'x'.repeat(100000)];
for (const input of EDGE) check('edge', input);
for (const input of [undefined, null, 0, -0, 12.5, true, false, NaN, {}, [], ['<a>', 'b'], { toString: () => '<b>' }, Symbol('x'), 10n]) check('non-string', input);

const PIECES = ['a', 'b', ' ', 'x y', '"', '&', "'", '<', '>', '&lt;', 'é', '€', '😀', '\ud800', '\n', '=', '/'];
const ROUNDS = 100000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    let input = '';
    for (let n = Math.floor(random() * 12); n > 0; n--) input += pick(PIECES);
    check('random', input);
}

console.log(`escape-html: ${cases} cases + the documented example, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
