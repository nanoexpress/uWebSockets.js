'use strict';

/* src/express/lib/range-parser.js against range-parser@1.3.0: the cases of its suite (the 1.x branch, which
 * is what npm published as 1.3.0), and seeded random Range headers with and without `combine`. */

const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('range-parser');
const mine = inHouse('range-parser');
const check = new Check('range-parser');

const parse = (size, str, options) => check.compare('rangeParser(' + size + ', ' + JSON.stringify(str) + ', ' + JSON.stringify(options) + ')',
    () => ref(size, str, options), () => mine(size, str, options));

/* the suite */
parse(200, {});
for (const str of ['malformed', 'bytes=x-100', 'bytes=100-x', 'bytes=--100', 'bytes=100--200', 'bytes=-', 'bytes= - ', 'bytes=100-200-300',
    'bytes=-100-150', 'bytes=01a-150', 'bytes=100-15b0', 'bytes=500-600', 'bytes=500-600,601-700', 'bytes=500-20', 'bytes=500-999',
    'bytes=500-999,1000-1499', 'bytes=0-499', 'bytes=0-499,1000-,500-999']) parse(200, str);
for (const str of ['bytes=0-499', 'bytes=40-80', 'bytes=-400', 'bytes=400-', 'bytes=0-', 'bytes=0-0', 'bytes=-1', 'bytes=40-80,81-90,-1',
    'bytes=   40-80 , 81-90 , -1 ', 'items=0-5']) parse(1000, str);
parse(150, 'bytes=0-4,90-99,5-75,100-199,101-102', { combine: true });
parse(150, 'bytes=-1,20-100,0-1,101-120', { combine: true });

/* edges: sizes that are not positive integers, whitespace that trim() removes, empty parts */
for (const size of [0, 1, -1, NaN, Infinity, '100', null, undefined, 2.5, 1e21]) {
    for (const str of ['bytes=0-0', 'bytes=-5', 'bytes=5-', 'bytes=0-', 'bytes=-0', 'bytes=0-1,1-2']) parse(size, str);
}
for (const str of ['=', '=0-1', 'bytes=', 'bytes=,', 'bytes=0-1,', 'bytes=,0-1', 'bytes= 0-1 ', 'bytes=\t1-2\n', 'bytes=1 -2',
    'bytes=1- 2', 'bytes=1 2-3', 'bytes=+1-2', 'bytes=1e2-300', 'bytes=0x1-2', 'bytes=99999999999999999999-1', 'bytes=0-99999999999999999999',
    'a=b=0-1', 'bytes=٣-5', 'bytes=５-6', ' bytes =0-1']) {
    parse(1000, str);
    parse(1000, str, { combine: true });
}
for (const str of [undefined, null, 5, ['bytes=0-1']]) parse(1000, str);

/* random headers */
const next = random(0x4A46E);
const NUMBERS = ['0', '1', '5', '9', '10', '99', '100', '199', '200', '999', '1000', '01', '', ' 7 ', 'x', '1.5', '-'];
const rounds = 60000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    let str = next.pick(['bytes=', 'bytes=', 'items=', '=', 'bytes', 'b=c=', ' bytes=']);
    for (let n = 1 + next.int(5); n > 0; n--) {
        str += next.pick(NUMBERS) + (next.chance(0.95) ? '-' : '') + next.pick(NUMBERS) + (n > 1 ? next.pick([',', ', ', ' ,', ',,']) : '');
    }
    parse(next.pick([0, 1, 100, 200, 1000, NaN]), str, next.pick([undefined, { combine: true }, { combine: false }, {}]));
}

check.done();
