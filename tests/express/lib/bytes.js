'use strict';

/* src/express/lib/bytes.js against bytes@3.1.2: the cases of its suite, what body-parser and raw-body pass
 * (limits such as "100kb"), and seeded random strings, numbers and format options. */

const { reference, inHouse, random, Check, VOLUME } = require('./differential');

const ref = reference('bytes');
const mine = inHouse('bytes');
const check = new Check('bytes');

const show = (v) => (typeof v === 'string' ? JSON.stringify(v) : typeof v === 'function' ? 'function' : typeof v === 'bigint' ? v + 'n' : String(v));
const call = (fn, value, options) => check.compare(fn + '(' + show(value) + (options === undefined ? '' : ', ' + JSON.stringify(options)) + ')',
    () => (fn === 'bytes' ? ref(value, options) : ref[fn](value, options)), () => (fn === 'bytes' ? mine(value, options) : mine[fn](value, options)));

const kb = 1 << 10, mb = 1 << 20, gb = 1 << 30, tb = Math.pow(1024, 4), pb = Math.pow(1024, 5);

/* the suite */
for (const value of [false, 'foobar', function () {}, NaN, {}, null, true, undefined, 1024, '1KB', 1000]) call('bytes', value);
call('bytes', 1000, { thousandsSeparator: ' ' });
for (const value of [false, function () {}, Infinity, NaN, '', {}, null, 'string', true, undefined, 0, 1000, -100, 100, 10, 1024, kb, -kb, mb, -mb,
    gb, -gb, tb, -tb, pb, -pb, 1.2 * kb, -1.2 * mb, 1.2 * mb, 2 * kb, 2 * mb, 2 * gb, 2 * tb, 2 * pb, kb - 1]) call('format', value);
for (const options of [{ thousandsSeparator: null }, { thousandsSeparator: ' ' }, { thousandsSeparator: '' }, { thousandsSeparator: ',' },
    { thousandsSeparator: '.' }]) call('format', 1000, options);
call('format', 1005.1005 * kb, { decimalPlaces: 4, thousandsSeparator: '_' });
for (const options of [{ unitSeparator: ' ' }, { unitSeparator: '' }, { unitSeparator: null }, { unitSeparator: '\t' }]) call('format', 1024, options);
for (const [value, options] of [[1.04 * kb, { decimalPlaces: 1 }], [1.05 * kb, { decimalPlaces: 1 }], [1.1005 * kb, { decimalPlaces: 4 }],
    [12 * gb, { unit: 'mb' }], [12 * mb, { unit: 'bb' }], [12 * mb, { unit: 'b' }], [12 * mb, { unit: 'kb' }], [12 * mb, { unit: '' }],
    [12 * tb, { unit: 'gb' }], [1.4 * kb, { decimalPlaces: 0 }], [1.5 * kb, { decimalPlaces: 0 }], [kb - 1, { decimalPlaces: 0 }],
    [kb - 1, { decimalPlaces: 1 }], [kb, { decimalPlaces: 0 }], [kb, { decimalPlaces: 1 }], [kb, { decimalPlaces: 3, fixedDecimals: true }]]) call('format', value, options);
for (const value of ['0', '0.5kb', '0.5kB', '0.5Kb', '0.5KB', '0.5pb', '0.5tB', '0x11', '1.0001kb', '-1024', '1024', '-1', '1.1b', '1.5kb', '1.5PB',
    '-1.5TB', '1gb', '1mB', '1 TB', 0, 10.5, -1, 1, false, 'foobar', function () {}, NaN, {}, null, true, undefined]) call('parse', value);

/* edges: what the scan replaces of the regular expression, and option values of other types */
for (const value of ['100kb', '1mb', '50mb', '1 kb', '1   kb', '1\tkb', ' 1kb', '1kb ', '+1kb', '+-1kb', '--1kb', '1.kb', '.5kb', '1..5kb',
    '1.5.5kb', 'kb', ' kb', 'b', '1b', '1B', '1k', '1kbb', '1xb', '1KB\n', '1e3kb', '1e3', '١kb', '1ｋb', '9007199254740993kb',
    '0.0000001pb', '-0', '-0kb', '', ' ', '  12  ', '12abc', 'Infinity', '1_000', new String('1kb'), 12n, Symbol('s'), [1], -0, Infinity]) {
    call('parse', value);
    call('bytes', value);
}
for (const unit of ['KB', 'Kb', 'pb', 'B', 'x', 'constructor', '__proto__', 'toString', 'tostring', 5, true, [], {}]) call('format', 5 * mb, { unit });
for (const decimalPlaces of [0, 1, 4, 20, 100, 101, -1, '2', 'x', null, NaN, 2.7]) call('format', 1.23456789 * mb, { decimalPlaces });
for (const thousandsSeparator of ['$&', '$1', "$'", ' ', 0, 5, true, (m) => '[' + m + ']']) call('format', 123456789 * pb, { thousandsSeparator, unit: 'b' });
for (const value of [1e21 * kb, 1e300, -1e300, Number.MAX_VALUE, Number.MIN_VALUE, 0.0001, -0, 999.999 * pb]) call('format', value);

/* random */
const next = random(0xB17E5);
const PIECES = ['1', '5', '0', '9', '.', '.5', ' ', '-', '+', 'k', 'K', 'b', 'B', 'kb', 'MB', 'gB', 'Tb', 'pb', 'x', 'e'];
const UNITS = [undefined, '', 'b', 'kb', 'MB', 'gb', 'TB', 'pb', 'xb'];
const rounds = 40000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    let s = '';
    for (let n = 1 + next.int(6); n > 0; n--) s += next.pick(PIECES);
    call(next.chance(0.5) ? 'parse' : 'bytes', s);
    const value = (next.chance(0.2) ? -1 : 1) * Math.pow(1024, next.int(7)) * next() * next.pick([1, 10, 1000]);
    const options = next.chance(0.3) ? undefined : {
        decimalPlaces: next.pick([undefined, 0, 1, 2, 3]),
        fixedDecimals: next.pick([undefined, true, false]),
        thousandsSeparator: next.pick([undefined, '', ',', ' ']),
        unitSeparator: next.pick([undefined, '', ' ']),
        unit: next.pick(UNITS),
    };
    call(next.chance(0.5) ? 'format' : 'bytes', value, options);
}

check.done();
