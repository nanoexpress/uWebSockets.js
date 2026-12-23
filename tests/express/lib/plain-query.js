'use strict';

/* parsePlainQuery() of src/express/utils.js against node's querystring.parse(): whatever it answers is the same object, and
 * it answers most queries as they are, but none once a program has put a querystring.unescape() of its own in place, before
 * the package loaded or after. SEED (default: a new one), VOLUME (400000 queries) */

const assert = require('assert');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const querystring = require('querystring');

const UTILS = require.resolve('../../../src/express/utils.js');

if (process.versions.bun !== undefined) {
    assert.strictEqual(require(UTILS).parsePlainQuery('a=1'), undefined);
    console.log('plain-query: PASS, Bun has its own parser of queries');
    process.exit();
}

const { parsePlainQuery } = require(UTILS);
const SEED = Number(process.env.SEED ?? crypto.randomInt(1 << 30));
const VOLUME = Number(process.env.VOLUME ?? 400000);

let state = SEED;
function random(n) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return (state >> 8) % n;
}
const pick = (list) => list[random(list.length)];

const NAMES = ['a', 'b', 'id', 'page', 'include', '__proto__', 'constructor', 'toString', '0', '1', '42', '4294967295', 'é', '日本', 'a b', 'a[b]', 'length', ''];
const ENCODED_NAMES = [...NAMES, '%61', '+', '%', '%zz', 'a+b', 'x'.repeat(40)];
const VALUES = ['', '1', 'posts', 'é', '日本', '\u{1f600}', 'x'.repeat(60), '?'];
const ENCODED_VALUES = [...VALUES, 'a=b', '=', '%20', '+', '%', '%E0%A4%A', 'é%zz', '%C3', ';', ' ', '#', '0'];

let queries = 0;
let answered = 0;

function compare(text) {
    queries++;
    const mine = parsePlainQuery(text);
    if (mine === undefined) return;
    answered++;
    const ref = querystring.parse(text);
    const where = `${JSON.stringify(text)}, SEED=${SEED}`;
    assert.strictEqual(Object.getPrototypeOf(mine), null, where);
    assert.deepStrictEqual(Reflect.ownKeys(mine), Reflect.ownKeys(ref), where);
    assert.deepStrictEqual(Object.getOwnPropertyDescriptors(mine), Object.getOwnPropertyDescriptors(ref), where);
}

for (const text of ['', '&', '=', 'a', 'a=', '=a', 'a=1', 'a=1&', '&a=1', 'a=1&&b=2', 'a=1&a=2', 'a=1&a=2&a=3', 'a=1=2', 'a=%', 'a=%zz&b=é%zz', '__proto__=1&__proto__=2']) {
    compare(text);
    compare(text);
}
/* more names than the shortcut takes, and the 1,000 that node's parser takes */
for (const count of [15, 16, 17, 999, 1000, 1001]) compare(Array.from({ length: count }, (_, i) => `k${i}=${i}`).join('&'));
for (let i = 0; i < VOLUME; i++) {
    const [names, values] = random(2) ? [NAMES, VALUES] : [ENCODED_NAMES, ENCODED_VALUES];
    let text = '';
    for (let k = random(6); k > 0; k--) text += `${text && (random(20) ? '&' : '&&')}${pick(names)}${random(15) ? '=' : ''}${pick(values)}`;
    compare(random(25) ? text : `${text}&`);
}
assert.ok(answered > queries / 5, `only ${answered} of ${queries} queries were answered`);

/* a program's own querystring.unescape(), put in place after the package loaded and taken away again */
const { unescape } = querystring;
querystring.unescape = (text) => unescape(text);
assert.strictEqual(parsePlainQuery('a=1'), undefined);
querystring.unescape = unescape;
assert.strictEqual(parsePlainQuery('a=1').a, '1');

/* and before it loaded */
const early = spawnSync(process.execPath, ['-e', `
    const querystring = require('querystring');
    const { unescape } = querystring;
    querystring.unescape = (text) => unescape(text);
    process.stdout.write(String(require(${JSON.stringify(UTILS)}).parsePlainQuery('a=1')));
`], { encoding: 'utf8' });
assert.strictEqual(early.stdout, 'undefined', `with unescape() replaced before the package loaded: ${early.stdout}${early.stderr}`);

console.log(`plain-query: PASS, ${queries} queries, ${answered} answered by the shortcut, 0 different, SEED=${SEED}, node ${process.version}`);
