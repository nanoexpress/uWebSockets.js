/* src/express/lib/vary.js against vary as Express 5.3.0 resolves it: the cases of its test suite, edge
 * cases and a seeded random set, for vary.append() and for vary() on a response, a plain one and an
 * http.ServerResponse. CHECK_SEED and CHECK_SCALE change the random part. */
const http = require('http');
const vary = require('../../../src/express/lib/vary.js');
const reference = require(require.resolve('vary', { paths: [require.resolve('express')] }));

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
const compare = (what, args, actual, expected) => {
    cases++;
    if (actual !== expected && ++failures <= 10) {
        console.error(`differs: ${what} ${outcome(() => args)}\n  expected ${expected}\n  actual   ${actual}`);
    }
};
const checkAppend = (what, header, field) => {
    compare(`append ${what}`, [header, field], outcome(() => vary.append(header, field)), outcome(() => reference.append(header, field)));
};

/* a response whose Vary header starts as given (undefined: none), after vary(res, field) */
const plainResponse = (initial) => {
    const headers = {};
    if (initial !== undefined) headers.vary = initial;
    return { headers, getHeader: (name) => headers[name.toLowerCase()], setHeader: (name, value) => { headers[name.toLowerCase()] = value; } };
};
const serverResponse = (initial) => {
    const res = new http.ServerResponse(new http.IncomingMessage(null));
    if (initial !== undefined) res.setHeader('Vary', initial);
    return res;
};
const checkVary = (what, initial, field, makeResponse = plainResponse) => {
    const run = (fn) => {
        const res = makeResponse(initial);
        return outcome(() => {
            fn(res, field);
            return res.getHeader('Vary');
        });
    };
    compare(`vary ${what}`, [initial, field], run(vary), run(reference));
};

/* the test suite of vary 1.1.2 */
const APPEND = [
    ['', 'Origin'], ['', ['Origin', 'User-Agent']], ['', ['ORIGIN', 'user-agent', 'AccepT']], ['Accept', 'Origin'],
    ['Accept', ['Origin', 'User-Agent']], ['Accept', 'Accept'], ['Accept', 'accEPT'], ['Accept', 'AccepT'], ['', '*'],
    ['*', 'Origin'], ['Accept, Accept-Encoding', '*'], ['Accept, Accept-Encoding, *', 'Origin'], ['', 'Accept'],
    ['', 'Accept, Accept-Encoding'], ['', '  Accept     ,     Origin    '], ['', 'Accept,*'], ['', ['Accept', 'Accept-Language']],
    ['', ['Accept', 'Accept']], ['', ['Accept', 'ACCEPT']], ['', ['Origin', 'User-Agent', '*', 'Accept']],
    ['Accept, Accept-Encoding', ['origin', 'accept', 'accept-charset']], [undefined, 'Origin'], [42, 'Origin'], ['', undefined],
    ['', 'foo'], ['', 'foo, bar'], ['', ['foo', 'bar']], ['', 'invalid:header'], ['', 'invalid header'], ['', 'invalid\nheader'],
    ['', 'invalid\u0080header'], ['', ['invalid:header']]
];
for (const [header, field] of APPEND) checkAppend('suite', header, field);
const VARY = [
    [undefined, 'Origin'], [undefined, ['Origin', 'User-Agent']], [undefined, ['ORIGIN', 'user-agent', 'AccepT']], [undefined, []],
    ['Accept', 'Origin'], ['Accept', 'Accept'], ['Accept', 'accEPT'], ['AccepT', ['accEPT', 'ORIGIN']],
    [['Accept', 'Accept-Encoding'], 'Origin'], [['Accept', 'Accept-Encoding'], ['accept', 'origin']], [undefined, '*'],
    ['*', ['Origin', 'User-Agent']], ['Accept, Accept-Encoding', '*'], ['Accept, Accept-Encoding, *', 'Origin'],
    [undefined, 'Accept'], [undefined, 'Accept, Accept-Encoding'], [undefined, '  Accept     ,     Origin    '], [undefined, 'Accept,*'],
    [undefined, ['Accept', 'Accept-Language']], [undefined, ['Accept', 'Accept']], [undefined, ['Accept', 'ACCEPT']],
    [undefined, ['Origin', 'User-Agent', '*', 'Accept']], ['Accept, Accept-Encoding', ['origin', 'accept', 'accept-charset']],
    [undefined, undefined], [undefined, 'foo'], [undefined, 'invalid:header'], [undefined, 'invalid header']
];
for (const [initial, field] of VARY) {
    checkVary('suite', initial, field);
    checkVary('suite, http.ServerResponse', initial, field, serverResponse);
}
for (const res of [undefined, null, {}, { getHeader() {} }, { setHeader() {} }]) {
    compare('vary without a response', [res], outcome(() => vary(res, 'Origin')), outcome(() => reference(res, 'Origin')));
}

const EDGE = [
    ['', ''], ['', 0], ['', []], ['', [' Accept']], ['', ['Accept ']], ['', ['']], ['', [123]], ['', [['Accept']]], ['', ['Accept', 7]],
    ['', 123], ['', true], ['', {}], ['', ','], ['', ', ,'], ['', ' '], ['', 'a b'], ['', 'a,,b'], [', ', 'Accept'], [' ', 'Accept'],
    [',', 'Accept'], ['accept', 'ACCEPT'], ['Accept ,Origin', 'origin'], ['a b, c', 'A B'], ['Accept', ['Accept', '*']],
    ['Accept,  *  ', 'Origin'], ['*', '*'], ['*', 'bad header'], [' *', 'Origin'], ['', [new String('Accept')]], ['', '\u212a']
];
for (const [header, field] of EDGE) checkAppend('edge', header, field);
for (const initial of [0, 42, '', ['a', 'b'], [], ['*'], 'x, y']) checkVary('edge', initial, 'X-Y');

const NAMES = ['Accept', 'accept', 'ACCEPT', 'Origin', 'User-Agent', 'Accept-Encoding', 'X-Custom', '*', 'a', 'b', '', ' ', 'bad name',
    'bad:name', 'é', '!#$%&\'*+-.^_`|~', 'A,B'];
const SEPARATORS = [',', ', ', ' ,', ' , ', ',,', '  ,  '];
const list = () => {
    let header = '';
    for (let n = Math.floor(random() * 4); n > 0; n--) header += (header && pick(SEPARATORS)) + pick(NAMES);
    return random() < 0.2 ? pick([' ', '  ']) + header + pick(['', ' ']) : header;
};
const ROUNDS = 50000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    const header = list();
    const field = random() < 0.4 ? Array.from({ length: Math.floor(random() * 4) }, () => pick(NAMES)) : list();
    checkAppend('random', header, field);
    if (round % 10 === 0) checkVary('random', random() < 0.2 ? header.split(',') : header || undefined, field);
}

console.log(`vary: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
