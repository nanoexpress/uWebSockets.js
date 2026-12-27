'use strict';

/* src/express/lib/statuses.js against statuses@2.0.2: the tables, the cases of its suite, every code and
 * message, the codes of Node's http module, and seeded random codes and messages. */

const http = require('http');
const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('statuses');
const mine = inHouse('statuses');
const check = new Check('statuses');

const status = (code) => check.compare('status(' + (typeof code === 'string' ? JSON.stringify(code) : String(code)) + ')', () => ref(code), () => mine(code));

for (const table of ['message', 'code', 'codes', 'redirect', 'empty', 'retry']) {
    check.compare('status.' + table, () => ref[table], () => mine[table]);
}
check.compare('exported keys', () => Reflect.ownKeys(ref), () => Reflect.ownKeys(mine));

/* the suite */
for (const code of [undefined, 200, 'OK', '200', {}, 404, 500, 0, 1000, 299, 310, 306, '404', '500', 'Not Found', 'Internal Server Error',
    'Ok', 'not found', 'INTERNAL SERVER ERROR', 'too many bugs', 'constructor', '__proto__', '299']) status(code);
for (const code of Object.keys(http.STATUS_CODES)) check.ok('has code ' + code + ' of node:http', mine.codes.indexOf(Number(code)) !== -1 && !!mine.message[code]);

/* every code and message, and what parseInt reads as a code */
for (let code = -1; code <= 1000; code++) {
    status(code);
    status(String(code));
}
for (const message of Object.values(ref.message)) {
    status(message);
    status(message.toUpperCase());
    status(' ' + message);
}
for (const code of [NaN, Infinity, -0, 404.5, 1e21, '1e3', '0x194', ' 404', '404abc', '', ' ', 'hasOwnProperty', 'toString', 'valueOf',
    "i'm a teapot", 'I’m a Teapot', null, true, [], [404], Symbol.iterator, 404n]) status(code);

/* status() reads the tables as they are now */
for (const module of [ref, mine]) {
    module.message[999] = 'Custom';
    module.code.custom = 999;
}
status(999);
status('custom');
for (const module of [ref, mine]) {
    delete module.message[999];
    delete module.code.custom;
}

/* random strings */
const next = random(0x57A7);
const PIECES = ['4', '0', '2', '9', '5', ' ', 'not', 'found', 'Not Found', 'OK', 'ok', 'a', '-', '.', 'e', 'x', 'Teapot', "I'm"];
const rounds = 20000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    let s = '';
    for (let n = 1 + next.int(4); n > 0; n--) s += next.pick(PIECES);
    status(next.chance(0.8) ? s : Number(s));
}

check.done();
