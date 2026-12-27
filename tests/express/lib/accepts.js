/* src/express/lib/accepts.js against accepts (with negotiator) as Express 5.3.0 resolves it: the
 * documented examples, the headers and the arguments of the test suites of both, each header with each
 * argument list, edge cases and a seeded random set, through every method name. CHECK_SEED and
 * CHECK_SCALE change the random part. */
const accepts = require('../../../src/express/lib/accepts.js');
const reference = require(require.resolve('accepts', { paths: [require.resolve('express')] }));

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

/* the TypeErrors an engine raises on misuse (a number for a type) quote the code's own expressions:
 * those are compared by their class */
const ENGINE_ERROR = /is not a function|is not an object|Cannot read properties/;
const outcome = (fn) => {
    try {
        return JSON.stringify(fn());
    } catch (error) {
        return `throws ${error.name}: ${ENGINE_ERROR.test(error.message) ? '(engine)' : error.message}`;
    }
};

let cases = 0;
let failures = 0;
const fail = (message) => {
    if (++failures <= 10) console.error(message);
};
const HEADER = { type: 'accept', encoding: 'accept-encoding', charset: 'accept-charset', language: 'accept-language' };
const METHODS = { type: ['type', 'types'], encoding: ['encoding', 'encodings'], charset: ['charset', 'charsets'], language: ['lang', 'langs', 'language', 'languages'] };
const request = (kind, header) => ({ headers: header === undefined ? {} : { [HEADER[kind]]: header } });
const check = (what, kind, header, args, method = pick(METHODS[kind])) => {
    cases++;
    const actual = outcome(() => accepts(request(kind, header))[method](...args));
    const expected = outcome(() => reference(request(kind, header))[method](...args));
    if (actual !== expected) {
        fail(`differs: ${what} ${HEADER[kind]}: ${JSON.stringify(header)}, ${method}(${args.map((arg) => outcome(() => arg)).join(', ')})\n  expected ${expected}\n  actual   ${actual}`);
    }
};

/* the documented example of accepts 2.0.0: the server's preference is json, then html */
const DOCUMENTED = [['text/html', 'html'], ['application/json', 'json'], [undefined, 'json'], ['text/*, application/json;q=0.5', 'html'], ['image/png', false]];
for (const [header, expected] of DOCUMENTED) {
    cases++;
    const actual = accepts(request('type', header)).type(['json', 'html']);
    if (actual !== expected) fail(`documented: Accept ${header} gives ${actual}, not ${expected}`);
}

/* the test suites of accepts 2.0.0 and negotiator 1.1.0: their headers, and the arguments of their
 * calls (an array or values; negotiator's "preferred" option is not one accepts passes) */
const SUITE = {
    charset: {
        headers: [undefined, '*', '*, UTF-8', '*, UTF-8;q=0', 'ISO-8859-1', 'UTF-8;q=0', 'UTF-8, ISO-8859-1', 'UTF-8;q=0.8, ISO-8859-1', 'UTF-8;q=0.9, ISO-8859-1;q=0.8, UTF-8;q=0.7', 'UTF-8;foo=bar;q=1, ISO-8859-1;q=1', 'UTF-8;foo="bar,baz", ISO-8859-1', 'utf-8, iso-8859-1;q=0.2, utf-7;q=0.5', ''],
        provided: [
            [],
            [[]],
            [['UTF-8']],
            [['UTF-8', 'ISO-8859-1']],
            [['ISO-8859-1']],
            [['iso-8859-1']],
            [['iso-8859-1', 'ISO-8859-1']],
            [['ISO-8859-1', 'iso-8859-1']],
            [['utf-8']],
            [['UTF-8', 'KOI8-R', 'ISO-8859-1']],
            [['KOI8-R']],
            [['UTF-8', 'KOI8-R']],
            [['ISO-8859-1', 'UTF-8']],
            ['utf-7', 'utf-8'],
            ['utf-16'],
            [['utf-7', 'utf-8']]
        ]
    },
    encoding: {
        headers: [undefined, '*', '*, gzip', '*, gzip;q=0', '*;q=0', '*;q=0, identity;q=1', 'identity', 'identity;q=0', 'gzip', 'gzip, compress;q=0', 'gzip, deflate', 'gzip;q=0.8, deflate', 'gzip;q=0.8, identity;q=0.5, *;q=0.3', 'gzip;foo=bar;q=1, deflate;q=1', 'gzip;foo="bar,baz", deflate', 'gzip, compress;q=0.2', ''],
        provided: [
            [],
            [[]],
            [['identity']],
            [['gzip']],
            [['gzip', 'identity']],
            [['compress', 'gzip']],
            [['gzip', 'compress']],
            [['identity', 'gzip']],
            [['compress']],
            [['deflate', 'compress']],
            [['gzip', 'deflate']],
            [['deflate', 'gzip']],
            [['deflate']],
            [['compress', 'identity']],
            [['GZIP']],
            [['gzip', 'GZIP']],
            [['GZIP', 'gzip']],
            [['identity', 'gzip', 'compress']],
            ['gzip', 'compress'],
            ['gzip', 'deflate', 'identity'],
            ['gzip', 'deflate'],
            ['compress', 'gzip']
        ]
    },
    language: {
        headers: [undefined, '*', '*, en', '*, en;q=0', '*;q=0.8, en, es', 'en', 'en;q=0', 'en;q=0.8, es', 'en;q=0.9, es;q=0.8, en;q=0.7', 'en-US, en;q=0.8', 'en-US, en-GB', 'en-US;q=0.8, es', 'nl;q=0.5, fr, de, en, it, es, pt, no, se, fi, ro', 'en-US;foo=bar;q=1, en-GB;q=1', 'en-US;foo="bar,baz", en-GB', 'en;q=0.8, es, pt', ''],
        provided: [
            [],
            [[]],
            [['en']],
            [['es', 'en']],
            [['en', 'nl']],
            [['ro', 'nl']],
            [['en-US']],
            [['en-US', 'en']],
            [['en', 'en-US']],
            [['en', 'es']],
            [['es']],
            [['en-GB', 'en-US']],
            [['en-GB', 'es']],
            [['en-US', 'en-GB']],
            [['es', 'en-US']],
            [['en-US', 'es']],
            [['nl', 'fr']],
            [['fr', 'de', 'en', 'it', 'es', 'pt', 'no', 'se', 'fi', 'ro', 'nl']],
            [['en-us', 'EN']],
            [['en-GB', 'en-US', 'en']],
            [['en', 'es', 'en-US']],
            ['es', 'en'],
            ['fr', 'au']
        ]
    },
    type: {
        headers: [undefined, '*/*', 'application/json', 'application/json;q=0', 'application/json;q=0.2, text/html', 'text/*', 'text/plain, application/json;q=0.5, text/html, */*;q=0.1', 'text/plain, application/json;q=0.5, text/html, text/xml, text/yaml, text/javascript, text/csv, text/css, text/rtf, text/markdown, application/octet-stream;q=0.2, */*;q=0.1', 'text/*, text/plain;q=0', 'text/html;LEVEL=1', 'text/html;foo="bar,text/css;";fizz="buzz,5", text/plain', 'text/html;foo="bar\\\"", application/json', '*/*;q=0.8, text/*, image/*', 'application/json;q=0.9, text/html;q=0.8, application/json;q=0.7', 'application/json, */*;q=0.1', 'application/xhtml+xml;profile="http://www.wapforum.org/xhtml"', 'text/*, text/html;level', 'text/*, text/plain;q=0.5', 'text/html;level=1', 'text/html;level=1;foo=bar', 'text/html;level=1;foo="bar"', 'text/html;foo=";level=2;"', 'text/html;LEVEL=1;level=2', 'text/html;level=2', 'text/html;level=2, text/html', 'text/html;level=2;q=0.1, text/html', 'text/html;level=2;q=0.1;level=1', 'text/html;level=2;q=0.1, text/html;level=1, text/html;q=0.5', 'application/*;q=0.2, image/jpeg;q=0.8, text/html, text/plain', '', 'text/plain, text/html', 'application/json, */*', 'application/json, text/*'],
        provided: [
            [],
            [['text/html']],
            [['text/html', 'application/json']],
            [['application/json', 'text/html']],
            [['application/JSON']],
            [['application/json']],
            [['application/json', 'text/plain', 'text/html']],
            [['image/jpeg', 'text/html']],
            [['image/jpeg', 'image/gif']],
            [['text/plain', 'text/html', 'text/xml', 'text/yaml', 'text/javascript', 'text/csv', 'text/css', 'text/rtf', 'text/markdown', 'application/json', 'application/octet-stream']],
            [['application/json', 'text/plain']],
            [['application/json', 'text/html', 'text/plain', 'text/xml', 'application/xml', 'image/gif', 'image/jpeg', 'image/png', 'audio/mp3', 'application/javascript', 'text/javascript']],
            [['boom', 'application/json']],
            [['application/json', 'text/html', 'image/jpeg']],
            [['application/xhtml+xml;profile="http://www.wapforum.org/xhtml"']],
            [['text/html', 'application/json', 'text/plain']],
            [['text/html', 'text/plain']],
            [['text/html', 'text/plain', 'text/xml']],
            [['text/html;level=1']],
            [['text/html;Level=1']],
            [['text/html;level=2']],
            [['text/html;level=1;foo=bar']],
            [['text/html;foo=bar;level=1']],
            [['text/html;level=1;foo="bar"']],
            [['text/html;foo=";level=2;"']],
            [['text/html', 'text/html;level=2']],
            [['text/html;level=2', 'text/html']],
            [['text/html;level=1', 'text/html;level=2', 'text/html']],
            [['application/json', 'text/html', 'text/plain']],
            [['image/jpeg', 'text/html', 'text/plain']],
            ['image/png', 'image/tiff'],
            ['text/html', 'text/plain', 'image/jpeg', 'application/*'],
            ['html'],
            ['.html'],
            ['txt'],
            ['.txt'],
            ['png'],
            ['bogus'],
            [['png', 'text', 'html']],
            [['png', 'html']],
            [['bogus', 'html']],
            ['png', 'text', 'html'],
            ['png', 'html'],
            ['bogus', 'html'],
            ['text/html'],
            ['text/plain'],
            ['image/png']
        ]
    },
};
for (const [kind, { headers, provided }] of Object.entries(SUITE)) {
    for (const header of headers) {
        for (const args of provided) {
            for (const method of METHODS[kind]) check('suite', kind, header, args, method);
        }
    }
}

const sparse = ['text/html'];
sparse[2] = 'application/json';
const EDGE = [
    ['type', 'text/html', [sparse]], ['type', 'application/json', [sparse]], ['type', 'text/html', [['html', 'text/html']]], ['type', 'text/html', [['text/html', 'html']]],
    ['type', 'text/html', [['HTML']]], ['type', 'text/html', [['.html']]], ['type', 'text/html', [['bogus', 'html']]], ['type', 'text/html', [[5]]],
    ['type', 'text/html', [['html', 5]]], ['type', 'text/html', [[null]]], ['type', undefined, [[5]]], ['type', '', [['html']]], ['type', '', []],
    ['type', ' , ,', []], ['type', 'text/html;q=1e309, application/json;q=Infinity', []], ['type', 'text/html;q=1e309, application/json;q=Infinity', [['json', 'html']]],
    ['type', 'text/html;q=abc, */*;q=0.1', [['html', 'json']]], ['type', 'text/html;q=-1, */*', [['html', 'json']]], ['type', 'text/html;Q=0, */*;q=0.5', [['html', 'json']]],
    ['type', 'text/html;level=1;q=0.5, text/html;q=0.7', [['text/html;level=1', 'text/html']]], ['type', 'text/html;level=*', [['text/html;level=2']]],
    ['type', 'text/html;charset=UTF-8', [['text/html; charset=utf-8', 'text/html']]], ['type', 'TEXT/HTML', [['text/html']]], ['type', 'text/html', [['TEXT/HTML']]],
    ['type', '\u0130/x, */*;q=0.5', []], ['type', 'text/html, ', []], ['type', 'text/html,,application/json', []], ['type', ['text/html'], [['html']]], ['type', 5, [['html']]],
    ['type', 'text/html', ['html', ['json']]], ['type', 'text/html', [['json'], 'html']], ['type', 'text/html', ['']], ['type', 'text/html', [0]], ['type', 'text/html', [false, 'html']],
    ['encoding', 'gzip', [['GZIP']]], ['encoding', 'GZIP', [['gzip']]], ['encoding', '*;q=0', []], ['encoding', 'identity;q=0', []], ['encoding', 'IDENTITY;q=0', [['identity']]],
    ['encoding', 'gzip;q=0.5, br;q=0.5', [['br', 'gzip']]], ['encoding', 'gzip;q=0', [['identity']]], ['encoding', 'gzip;q=0.2', []], ['encoding', 'gzip;q=abc', []],
    ['encoding', 'gzip', [[5]]], ['encoding', '', [[5]]], ['encoding', 'gzip', [sparse]], ['encoding', ', gzip', []], ['encoding', 'gzip', [['', 'gzip']]],
    ['charset', 'utf-8', [['UTF-8']]], ['charset', '', [['utf-8']]], ['charset', undefined, [[5]]], ['charset', 'utf-8;q=0.5, *;q=0.5', [['latin1', 'utf-8']]],
    ['charset', '*', [['', 'utf-8']]], ['language', 'en-US', [['en']]], ['language', 'en', [['en-US', 'en']]], ['language', 'en-us', [['EN-US']]], ['language', '*', [['']]],
    ['language', 'en', [['en US']]], ['language', 'en', [['en;q=0.5']]], ['language', 'en', [[5]]], ['language', undefined, [[5]]], ['language', 'en, *;q=0', [['fr', 'en']]],
    ['language', 'fr-CA, fr;q=0.8', [['fr', 'fr-CA', 'fr-FR']]], ['language', 'zh-Hant-TW, zh;q=0.5', [['zh-Hant', 'zh', 'zh-TW']]], ['language', '\u0130-x, i-y', []]
];
for (const [kind, header, args] of EDGE) {
    for (const method of METHODS[kind]) check('edge', kind, header, args, method);
}

/* random headers and offered values from pieces */
const PIECES = {
    type: {
        entries: ['text/html', 'text/plain', 'text/*', '*/*', 'application/json', 'application/*', 'image/png', 'image/*', 'TEXT/HTML', 'Text/Plain', 'text/html;level=1',
            'text/html;level="1"', 'text/html;charset=utf-8', 'application/xhtml+xml', 'application/xml', '*/html', 'invalid', '', 'text/html;level=*'],
        offered: ['html', 'json', 'text', 'png', 'xml', 'txt', 'HTML', 'text/html', 'text/plain', 'application/json', 'TEXT/HTML', 'text/html;level=1', 'text/html; charset=utf-8',
            'image/*', '*/*', 'bogus', '/', 'text/', 'application/xhtml+xml', 'image/png', 'Text/HTML;Level=1']
    },
    encoding: { entries: ['gzip', 'deflate', 'br', 'identity', 'IDENTITY', '*', 'compress', 'zstd', 'Gzip', ''], offered: ['gzip', 'deflate', 'br', 'identity', 'GZIP', 'zstd', 'compress', 'x'] },
    charset: { entries: ['utf-8', 'UTF-8', 'iso-8859-1', '*', 'koi8-r', 'utf-7', 'Latin1', ''], offered: ['utf-8', 'UTF-8', 'iso-8859-1', 'ISO-8859-1', 'koi8-r', 'utf-16', 'x'] },
    language: {
        entries: ['en', 'en-US', 'EN-us', 'en-GB', 'fr', 'fr-CA', '*', 'es-419', 'zh-Hant-TW', 'zh', 'de', 'i-klingon', ''],
        offered: ['en', 'en-US', 'en-us', 'en-GB', 'fr', 'fr-CA', 'fr-FR', 'es', 'zh-Hant', 'zh-Hant-TW', 'de', 'x', 'EN']
    }
};
const QUALITIES = ['', '', '', ';q=0', ';q=0.5', ';q=0.8', ';q=1', ';q=.3', ';q=0.500', ';q=abc', ';q=', ';Q=0.2', ';q=1e309', ';q=-1', ';x=y', ';q=0.5;x=y', ';level=1'];
const SEPARATORS = [',', ', ', ' ,', ' , ', ',,', ',\t'];
const header = (kind) => {
    if (random() < 0.05) return pick([undefined, '']);
    let str = '';
    for (let n = 1 + Math.floor(random() * 5); n > 0; n--) str += (str ? pick(SEPARATORS) : pick(['', '', ' '])) + pick(PIECES[kind].entries) + pick(QUALITIES);
    return str;
};
const ROUNDS = 100000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    const kind = pick(['type', 'type', 'type', 'encoding', 'charset', 'language']);
    const offered = [];
    for (let n = Math.floor(random() * 5); n > 0; n--) offered.push(pick(PIECES[kind].offered));
    check('random', kind, header(kind), random() < 0.5 ? [offered] : offered);
}

console.log(`accepts: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
