/* src/express/lib/content-disposition.js against content-disposition as Express 5.3.0 resolves it (2.x:
 * create(), parse(), format(), encodeExtended(), decodeExtended()): the documented examples, the cases
 * of its test suite, edge cases and a seeded random set, with round trips. Parsed objects are compared
 * with their field order and the prototype-less parameters. CHECK_SEED and CHECK_SCALE change the
 * random part. */
const contentDisposition = require('../../../src/express/lib/content-disposition.js');
const reference = require(require.resolve('content-disposition', { paths: [require.resolve('express')] }));

const SCALE = Number(process.env.CHECK_SCALE) || 1;
let seed = Number(process.env.CHECK_SEED) || 1;
const random = () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const describe = (value) => {
    if (typeof value !== 'object' || value === null) return typeof value === 'string' ? JSON.stringify(value) : String(value);
    const kind = value instanceof Object ? '' : 'no-prototype ';
    return `${kind}{${Object.keys(value).map((key) => `${JSON.stringify(key)}: ${describe(value[key])}`).join(', ')}}`;
};
/* the TypeErrors an engine raises on misuse (a number for a string) quote the code's own expressions:
 * those are compared by their class */
const ENGINE_ERROR = /is not a function|is not an object|Cannot read properties|Cannot destructure|Right side of assignment/;
const outcome = (fn) => {
    try {
        return describe(fn());
    } catch (error) {
        return `throws ${error.name}: ${ENGINE_ERROR.test(error.message) ? '(engine)' : error.message}`;
    }
};

let cases = 0;
let failures = 0;
const fail = (message) => {
    if (++failures <= 10) console.error(message);
};
const check = (what, method, args) => {
    cases++;
    const actual = outcome(() => contentDisposition[method](...args));
    const expected = outcome(() => reference[method](...args));
    if (actual !== expected) fail(`differs: ${what} ${method}(${args.map(describe).join(', ')})\n  expected ${expected}\n  actual   ${actual}`);
    return expected;
};

/* the documented examples of content-disposition 2.0.1 */
const DOCUMENTED = [
    ['create', ['\u222b maths.pdf'], "attachment; filename=\"? maths.pdf\"; filename*=UTF-8''%E2%88%AB%20maths.pdf"],
    ['parse', ["attachment; filename=\"EURO rates.txt\"; filename*=UTF-8''%e2%82%ac%20rates.txt"],
        'no-prototype {"filename": "\u20ac rates.txt", "filename*": "UTF-8\'\'%e2%82%ac%20rates.txt"}'],
    ['parse', ['form-data; name="file"; filename="the %22plans%22.pdf"', { multipart: true }], 'no-prototype {"name": "file", "filename": "the \\"plans\\".pdf"}'],
    ['format', [{ type: 'attachment', parameters: { filename: '\u20ac rates.txt' } }], "attachment; filename*=UTF-8''%E2%82%AC%20rates.txt"],
    ['format', [{ type: 'form-data', parameters: { name: 'file', filename: '\u20ac rates.txt' } }, { multipart: true }],
        'form-data; name="file"; filename="\u20ac rates.txt"']
];
for (const [method, args, expected] of DOCUMENTED) {
    cases++;
    const result = contentDisposition[method](...args);
    const actual = method === 'parse' ? describe(result.parameters) : result;
    if (actual !== expected) fail(`documented ${method}(${args.map(describe).join(', ')}) is ${actual}, not ${expected}`);
}

/* the test suite of content-disposition 2.0.1 (src/*.spec.ts): the arguments of its calls */
const SUITE = [
    ['create'],
    ['create'],
    ['create', 'plans.pdf'],
    ['create', ''],
    ['create', '/path/to/plans.pdf'],
    ['create', '\\path\\to\\plans.pdf'],
    ['create', 'C:\\path\\to\\plans.pdf'],
    ['create', '/path/to/plans.pdf/'],
    ['create', '\\path\\to\\plans.pdf\\'],
    ['create', 'C:\\path\\to\\plans.pdf\\'],
    ['create', '/path/to/plans.pdf///'],
    ['create', '\\path\\to\\plans.pdf\\\\\\'],
    ['create', 'C:\\path\\to\\plans.pdf\\\\\\'],
    ['create', 'plans.pdf'],
    ['create', 'the "plans".pdf'],
    ['create', '\u00abplans\u00bb.pdf'],
    ['create', 'the "plans" (1\u00b5).pdf'],
    ['create', 'foo-\u00e4.html'],
    ['create', '\u043f\u043b\u0430\u043d\u044b.pdf'],
    ['create', '\u00a3 and \u20ac rates.pdf'],
    ['create', '\u20ac rates.pdf'],
    ['create', "\u20ac'*%().pdf"],
    ['create', 'the%20plans.pdf'],
    ['create', '\u20ac%20\u00a3.pdf'],
    ['create', '\u20ac rates.pdf'],
    ['create', '\u00a3 and \u20ac rates.pdf', { fallback: false }],
    ['create', '\u043f\u043b\u0430\u043d\u044b.pdf', { fallback: false }],
    ['create', '\u00a3 rates.pdf', { fallback: false }],
    ['create', '\u00a3 and \u20ac rates.pdf', { fallback: true }],
    ['create', '\u00a3 rates.pdf', { fallback: true }],
    ['create', '\u00a3 rates.pdf', { fallback: '\u00a3 rates.pdf', }],
    ['create', '\u00a3 and \u20ac rates.pdf', { fallback: 'GBP and EURO rates.pdf', }],
    ['create', '"\u00a3 rates".pdf', { fallback: 'GBP rates.pdf' }],
    ['create', 'plans.pdf', { fallback: 'plans.pdf' }],
    ['create', '\u20ac rates.pdf', { fallback: '/path/to/EURO rates.pdf', }],
    ['create', '\u20ac rates.pdf', { fallback: '\\path\\to\\EURO rates.pdf', }],
    ['create', '\u20ac rates.pdf', { fallback: 'C:\\path\\to\\EURO rates.pdf', }],
    ['create', undefined, { fallback: 'plans.pdf' }],
    ['create'],
    ['create', undefined, { type: 'invalid;type' }],
    ['create', undefined, { type: 'inline' }],
    ['create', 'plans.pdf', { type: 'inline' }],
    ['create', undefined, { type: 'INLINE' }],
    ['format', { type: 'attachment' }],
    ['format', { type: 'attachment', parameters: { filename: 'plans.pdf', foo: 'bar' }, }],
    ['format', { type: 'attachment', parameters: { filename: 'the plans.pdf' }, }],
    ['format', { type: 'attachment', parameters: { filename: '' }, }],
    ['format', { type: 'attachment', parameters: { filename: 'the "plans" \\.pdf' }, }],
    ['format', { type: 'attachment', parameters: { filename: '\u00a3 rates.pdf' }, }],
    ['format', { type: 'attachment', parameters: { filename: '\u20ac rates.pdf' }, }],
    ['format', { type: 'Attachment', parameters: { Filename: 'Plans.pdf' }, }],
    ['format', { type: 'attachment', parameters: { filename: '\u00a3 rates.pdf' }, }, { extended: false }],
    ['format', { type: 'attachment', parameters: { 'filename*': "UTF-8''%E2%82%AC%20rates.pdf" }, }, { extended: false }],
    ['format', {}],
    ['format', { type: 'invalid type' }],
    ['format', { type: 'attachment', parameters: { 'file name': 'plans.pdf' }, }],
    ['format', { type: 'form-data', parameters: { name: 'file', filename: 'plans.pdf' }, }, { multipart: true }],
    ['format', { type: 'form-data', parameters: { name: 'a\r\nb', filename: 'the "plans".pdf' }, }, { multipart: true }],
    ['format', { type: 'form-data', parameters: { name: 'upload', filename: '\u20ac rates.pdf' }, }, { multipart: true }],
    ['format', { type: 'form-data', parameters: { filename: '\\plans.pdf' }, }, { multipart: true }],
    ['parse', '"attachment"'],
    ['parse', 'attachment;'],
    ['parse', 'attachment'],
    ['parse', 'inline'],
    ['parse', 'form-data'],
    ['parse', 'attachment \t '],
    ['parse', 'ATTACHMENT'],
    ['parse', 'attachment; filename="rates.pdf";'],
    ['parse', 'attachment; filename@="rates.pdf"'],
    ['parse', 'attachment; filename='],
    ['parse', 'attachment; filename=trolly,trains'],
    ['parse', 'attachment; filename=total/; foo=bar'],
    ['parse', 'attachment; filename=foo; filename=bar'],
    ['parse', 'filename="plans.pdf"'],
    ['parse', '; filename="plans.pdf"'],
    ['parse', 'attachment; FILENAME="plans.pdf"'],
    ['parse', 'attachment; filename="plans.pdf"'],
    ['parse', 'attachment; filename="the \\"plans\\".pdf"'],
    ['parse', 'attachment; filename="plans.pdf"; foo=bar'],
    ['parse', 'attachment;filename="plans.pdf" \t; \t\t foo=bar'],
    ['parse', 'attachment; filename=plans.pdf'],
    ['parse', 'attachment; filename="\u00a3 rates.pdf"'],
    ['parse', 'attachment; filename*="UTF-8\'\'%E2%82%AC%20rates.pdf"'],
    ['parse', "attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf"],
    ['parse', "attachment; filename*=utf8''%E2%82%AC%20rates.pdf"],
    ['parse', "attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf"],
    ['parse', "attachment; filename*=UTF-8''%E4%20rates.pdf"],
    ['parse', "attachment; filename*=ISO-8859-1''%A3%20rates.pdf"],
    ['parse', "attachment; filename*=ISO-8859-1''%82%20rates.pdf"],
    ['parse', "attachment; filename*=ISO-8859-1''ABC.pdf"],
    ['parse', "attachment; filename*=utf-8''%E2%82%AC%20rates.pdf"],
    ['parse', "attachment; filename*=ISO-8859-2''%A4%20rates.pdf"],
    ['parse', "attachment; filename*=UTF-8'en'%E2%82%AC%20rates.pdf"],
    ['parse', 'attachment; filename="EURO rates.pdf"; filename*=UTF-8\'\'%E2%82%AC%20rates.pdf'],
    ['parse', 'attachment; filename*=UTF-8\'\'%E2%82%AC%20rates.pdf; filename="EURO rates.pdf"'],
    ['parse', "attachment; filename*=UTF-8''first.html; filename*=UTF-8''second.html"],
    ['parse', "attachment; filename*=UTF-8''%E4%20rates.pdf; filename*=UTF-8''second.html"],
    ['parse', 'attachment; filename="EURO rates.pdf"; filename*=ISO-8859-2\'\'%A4%20rates.pdf'],
    ['parse', "attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf", { extended: false, }],
    ['parse', 'attachment; filename="EURO rates.pdf"; filename*=UTF-8\'\'%E2%82%AC%20rates.pdf', { extended: false }],
    ['parse', 'inline'],
    ['parse', '"inline"'],
    ['parse', 'inline; filename="foo.html"'],
    ['parse', 'inline; filename="Not an attachment!"'],
    ['parse', 'inline; filename="foo.pdf"'],
    ['parse', 'attachment'],
    ['parse', '"attachment"'],
    ['parse', 'ATTACHMENT'],
    ['parse', 'attachment; filename="foo.html"'],
    ['parse', 'attachment; filename="0000000000111111111122222"'],
    ['parse', 'attachment; filename="00000000001111111111222222222233333"'],
    ['parse', 'attachment; filename="f\\oo.html"'],
    ['parse', 'attachment; filename="\\"quoting\\" tested.html"'],
    ['parse', 'attachment; filename="Here\'s a semicolon;.html"'],
    ['parse', 'attachment; foo="bar"; filename="foo.html"'],
    ['parse', 'attachment; foo="\\"\\\\";filename="foo.html"'],
    ['parse', 'attachment; FILENAME="foo.html"'],
    ['parse', 'attachment; filename=foo.html'],
    ['parse', 'attachment; filename=foo,bar.html'],
    ['parse', 'attachment; filename=foo.html ;'],
    ['parse', 'attachment; ;filename=foo'],
    ['parse', 'attachment; filename=foo bar.html'],
    ['parse', "attachment; filename='foo.bar'"],
    ['parse', 'attachment; filename="foo-\u00e4.html"'],
    ['parse', 'attachment; filename="foo-\u00c3\u00a4.html"'],
    ['parse', 'attachment; filename="foo-%41.html"'],
    ['parse', 'attachment; filename="50%.html"'],
    ['parse', 'attachment; filename="foo-%\\41.html"'],
    ['parse', 'attachment; name="foo-%41.html"'],
    ['parse', 'attachment; filename="\u00e4-%41.html"'],
    ['parse', 'attachment; filename="foo-%c3%a4-%e2%82%ac.html"'],
    ['parse', 'attachment; filename ="foo.html"'],
    ['parse', 'attachment; filename="foo.html"; filename="bar.html"'],
    ['parse', 'attachment; filename=foo[1](2).html'],
    ['parse', 'attachment; filename=foo-\u00e4.html'],
    ['parse', 'attachment; filename=foo-\u00c3\u00a4.html'],
    ['parse', 'filename=foo.html'],
    ['parse', 'x=y; filename=foo.html'],
    ['parse', '"foo; filename=bar;baz"; filename=qux'],
    ['parse', 'filename=foo.html, filename=bar.html'],
    ['parse', '; filename=foo.html'],
    ['parse', ': inline; attachment; filename=foo.html'],
    ['parse', 'inline; attachment; filename=foo.html'],
    ['parse', 'attachment; inline; filename=foo.html'],
    ['parse', 'attachment; filename="foo.html".txt'],
    ['parse', 'attachment; filename="bar'],
    ['parse', 'attachment; filename=foo"bar;baz"qux'],
    ['parse', 'attachment; filename=foo.html, attachment; filename=bar.html'],
    ['parse', 'attachment; foo=foo filename=bar'],
    ['parse', 'attachment; filename=bar foo=foo'],
    ['parse', 'attachment filename=bar'],
    ['parse', 'filename=foo.html; attachment'],
    ['parse', 'attachment; xfilename=foo.html'],
    ['parse', 'attachment; filename="/foo.html"'],
    ['parse', 'attachment; filename="\\\\foo.html"'],
    ['parse', 'attachment; creation-date="Wed, 12 Feb 1997 16:29:51 -0500"'],
    ['parse', 'attachment; modification-date="Wed, 12 Feb 1997 16:29:51 -0500"'],
    ['parse', 'foobar'],
    ['parse', 'attachment; example="filename=example.txt"'],
    ['parse', "attachment; filename*=iso-8859-1''foo-%E4.html"],
    ['parse', "attachment; filename*=UTF-8''foo-%c3%a4-%e2%82%ac.html"],
    ['parse', "attachment; filename*=''foo-%c3%a4-%e2%82%ac.html"],
    ['parse', "attachment; filename*=UTF-8''foo-a%cc%88.html"],
    ['parse', "attachment; filename*=iso-8859-1''foo-%c3%a4-%e2%82%ac.html"],
    ['parse', "attachment; filename *=UTF-8''foo-%c3%a4.html"],
    ['parse', "attachment; filename*= UTF-8''foo-%c3%a4.html"],
    ['parse', "attachment; filename* =UTF-8''foo-%c3%a4.html"],
    ['parse', 'attachment; filename*="UTF-8\'\'foo-%c3%a4.html"'],
    ['parse', 'attachment; filename*="foo%20bar.html"'],
    ['parse', "attachment; filename*=UTF-8'foo-%c3%a4.html"],
    ['parse', "attachment; filename*=UTF-8''foo%"],
    ['parse', "attachment; filename*=UTF-8''f%oo.html"],
    ['parse', "attachment; filename*=UTF-8''A-%2541.html"],
    ['parse', "attachment; filename*=UTF-8''%5cfoo.html"],
    ['parse', 'attachment; filename*0="foo."; filename*1="html"'],
    ['parse', 'attachment; filename*0="foo"; filename*1="\\b\\a\\r.html"'],
    ['parse', 'attachment; filename*0*=UTF-8\'\'foo-%c3%a4; filename*1=".html"'],
    ['parse', 'attachment; filename*0="foo"; filename*01="bar"'],
    ['parse', 'attachment; filename*0="foo"; filename*2="bar"'],
    ['parse', 'attachment; filename*1="foo."; filename*2="html"'],
    ['parse', 'attachment; filename*1="bar"; filename*0="foo"'],
    ['parse', 'attachment; filename="foo-ae.html"; filename*=UTF-8\'\'foo-%c3%a4.html'],
    ['parse', 'attachment; filename*=UTF-8\'\'foo-%c3%a4.html; filename="foo-ae.html"'],
    ['parse', "attachment; filename*0*=ISO-8859-15''euro-sign%3d%a4; filename*=ISO-8859-1''currency-sign%3d%a4"],
    ['parse', 'attachment; foobar=x; filename="foo.html"'],
    ['parse', 'attachment; filename==?ISO-8859-1?Q?foo-=E4.html?='],
    ['parse', 'attachment; filename="=?ISO-8859-1?Q?foo-=E4.html?="'],
    ['parse', 'form-data; name="upload"; filename="the %22plans%22.pdf"', { multipart: true, }],
    ['parse', 'form-data; name="upload"; filename="foo%0abar%0d.txt"', { multipart: true, }],
    ['parse', 'form-data; name="upload"; filename="foo%0Abar%0D.txt"', { multipart: true, }],
    ['parse', 'form-data; name="upload"; filename="foo%2"', { multipart: true, }],
    ['parse', 'form-data; name="upload"; filename="\u20ac rates.pdf"', { multipart: true, }],
    ['parse', 'form-data; name="foo%20bar"; filename="foo%41bar.txt"', { multipart: true, }],
    ['parse', reference.format({ type: 'form-data', parameters: { name: 'foo\nbar', filename: '"foo\rbar".txt' }, }), { multipart: true, }],
    ['format', { type: 'form-data', parameters: { name: 'foo\nbar', filename: '"foo\rbar".txt' }, }],
];
for (const [method, ...args] of SUITE) check('suite', method, args);

const EDGE = [
    ['parse', [null]], ['parse', [undefined]], ['parse', [42]], ['parse', [{}]], ['parse', [[]]], ['parse', [['attachment']]],
    ['parse', [new String('attachment; filename="a b"')]], ['parse', ['']], ['parse', [' \t ']], ['parse', [';']], ['parse', [';;;']],
    ['parse', ['attachment; filename']], ['parse', ['attachment; =x']], ['parse', ['attachment; *=UTF-8\'\'x']], ['parse', ['attachment; a=b; a=c']],
    ['parse', ['attachment; a*=UTF-8\'\'%41; a=b']], ['parse', ['attachment; a=b; a*=UTF-8\'\'%41']], ['parse', ['attachment; a*="UTF-8\'\'%41"']],
    ['parse', ['attachment; a*=UTF-8\'\'%41', { extended: false }]], ['parse', ['attachment; a*=UTF-8\'\'%41', { extended: 0 }]],
    ['parse', ['attachment; a*=UTF-8\'\'%41', { extended: null }]], ['parse', ['form-data; a="%22"', { multipart: 1 }]],
    ['parse', ['form-data; a="%0d%0A%22%2"', { multipart: true }]], ['parse', ['form-data; a="b\\"c"', { multipart: true }]],
    ['parse', ['form-data; a="%22', { multipart: true }]], ['parse', ['form-data; a="%2', { multipart: true }]], ['parse', ['a; b="c\\']],
    ['parse', ['a; b="c\\"']], ['parse', ['a; b="c\\\\"']], ['parse', ['a; b="c"d; e=f']], ['parse', ['a; b = "c" ; d = e ']],
    ['parse', ['a; __proto__=x; constructor=y; toString=z']], ['parse', ['a; b*=iso-8859-1\'\'%A3%2']], ['parse', ['a; b*=ISO-8859-1\'en\'%e2%82%ac']],
    ['parse', ['a; b*=utf8\'\'%e2%82']], ['parse', ['a; b*=\'\'x']], ['parse', ['a; b*=utf-8\'x']], ['parse', ['a; b*=utf-16\'\'x']],
    ['parse', ['\ud800; \udc00="\ud800"']], ['parse', ['ATTACHMENT; FILENAME="X"']], ['parse', ['attachment; filename="a;b"; c=d']],
    ['parse', ['attachment; filename="a\tb"']], ['parse', [`attachment${'; a=b'.repeat(1000)}`]],
    ['format', [null]], ['format', [undefined]], ['format', [{ type: ['attachment'] }]], ['format', [{ type: ['attachment'], parameters: { a: 'b' } }]],
    ['format', [{ type: 7 }]], ['format', [{ type: Symbol('x') }]], ['format', [{ type: 'a', parameters: 'xy' }]], ['format', [{ type: 'a', parameters: [1, 2] }]],
    ['format', [{ type: 'a', parameters: null }]], ['format', [{ type: 'a', parameters: { a: null } }]], ['format', [{ type: 'a', parameters: { a: 5 } }]],
    ['format', [{ type: 'a', parameters: { a: {} } }]], ['format', [{ type: 'a', parameters: { a: ['b c'] } }]], ['format', [{ type: 'a', parameters: { a: ['bc'] } }]],
    ['format', [{ type: 'a', parameters: { a: Symbol('x') } }]], ['format', [{ type: 'a', parameters: { a: '\ud800' } }]],
    ['format', [{ type: 'a', parameters: { a: '\ud800' } }, { extended: false }]], ['format', [{ type: 'a', parameters: { a: 5 } }, { multipart: true }]],
    ['format', [{ type: 'a', parameters: { a: '\x7f' } }]], ['format', [{ type: 'a', parameters: { a: '\u0100' } }, { extended: 0 }]],
    ['format', [{ type: 'a', parameters: { a: "'()*!~" } }]], ['format', [{ type: 'a', parameters: { 'a*': 'x y' } }]], ['format', [{ type: 'a', parameters: { '': 'x' } }]],
    ['format', [{ type: 'a', parameters: Object.create({ inherited: 'x' }) }]], ['format', [{ type: 'a', parameters: { a: 'b' } }, { multipart: 'yes' }]],
    ['create', [null]], ['create', [42]], ['create', [true]], ['create', [{}]], ['create', [['a b']]], ['create', [['ab']]], ['create', [Symbol('x')]],
    ['create', [5n]], ['create', ['\ud800']], ['create', ['\ud83d\ude00.png']], ['create', ['a\x00b']], ['create', ['a\x7fb']], ['create', ['%41']], ['create', ['%4']],
    ['create', ['caf\u00e9', { fallback: 1 }]], ['create', ['caf\u00e9', { fallback: 0 }]], ['create', ['caf\u00e9', { fallback: null }]],
    ['create', ['caf\u00e9', { fallback: '' }]], ['create', ['caf\u00e9', { fallback: 'caf\u00e9' }]], ['create', ['cafe', { fallback: 'cafe' }]],
    ['create', [42, { fallback: '42' }]], ['create', [{}, { fallback: 'x' }]], ['create', ['a', { type: '' }]], ['create', ['a', { type: 0 }]],
    ['create', ['a', { type: 'in line' }]], ['create', ['a', { type: ['inline'] }]], ['create', ['a', null]], ['create', ['a', 'inline']],
    ['encodeExtended', ['\u20ac rates']], ['encodeExtended', ["'()*!~-_."]], ['encodeExtended', [42]], ['encodeExtended', ['\ud800']], ['encodeExtended', [null]],
    ['decodeExtended', ["UTF-8''%E2%82%AC"]], ['decodeExtended', ["utf8'en'%41"]], ['decodeExtended', ["iso-8859-1''%A3%41%4"]], ['decodeExtended', ["''x"]],
    ['decodeExtended', ["utf-8'x"]], ['decodeExtended', ["utf-8''%E2%82"]], ['decodeExtended', ['']], ['decodeExtended', [42]], ['decodeExtended', [null]],
    ['decodeExtended', [["utf-8", "'", "'", 'x']]], ['decodeExtended', [new String("utf-8''%41")]]
];
for (const [method, args] of EDGE) check('edge', method, args);

/* random headers, objects and file names from pieces, and round trips */
const TYPES = ['attachment', 'inline', 'form-data', 'ATTACHMENT', '"attachment"', '', 'x-type', 'a b', '\u00e9'];
const NAMES = ['filename', 'FileName', 'filename*', 'name', 'creation-date', 'foo', 'filename@', '*', '', 'x y', 'a*b*'];
const VALUES = ['plans.pdf', '"plans.pdf"', '"the \\"plans\\".pdf"', '"a\\\\b"', '"unterminated', '"x"junk', '', ' ', 'a b', '"%22q%22"', '"%0d%0a"', '"a;b"',
    "UTF-8''%E2%82%AC%20rates.pdf", "utf-8'en'%41%42", "ISO-8859-1''%A3%20rates", "iso-8859-1''%A", "utf8''%ZZ", "UTF-16''x", "''x", "x'y", '\u00e9t\u00e9.txt',
    '"\u00e9t\u00e9"', '\ud83d\ude00', '\ud800', '"\\', '\\', '%25', '"\t"'];
const SPACES = ['', '', ' ', '\t', '  '];
const header = () => {
    let str = pick(SPACES) + pick(TYPES) + pick(SPACES);
    for (let n = Math.floor(random() * 4); n > 0; n--) {
        str += pick([';', ';', ';;', ',']) + pick(SPACES) + pick(NAMES) + pick(SPACES);
        if (random() < 0.9) str += '=' + pick(SPACES) + pick(VALUES) + pick(SPACES);
    }
    return str;
};
const OPTIONS = [undefined, undefined, {}, { multipart: true }, { extended: false }, { multipart: true, extended: false }];
const TEXTS = ['plans', '.pdf', ' ', '"', '\\', "'", '(', ')', '*', '%', '%20', '%2', ';', ',', '=', '\t', '\r\n', '\x00', '\x7f', '\u00a3', '\u00e9', '\u20ac',
    '\u043f\u043b\u0430\u043d', '\ud83d\ude00', '\ud800', '/', 'C:\\'];
const text = () => {
    let str = '';
    for (let n = Math.floor(random() * 5); n > 0; n--) str += pick(TEXTS);
    return str;
};
const parameters = () => {
    const result = {};
    for (let n = Math.floor(random() * 4); n > 0; n--) result[random() < 0.8 ? pick(NAMES) : text()] = random() < 0.95 ? text() : pick([5, null, true]);
    return result;
};
const FALLBACKS = [undefined, true, false, 'fallback.pdf', '', 'caf\u00e9.pdf', 'a "b".pdf'];
const CREATE_TYPES = [undefined, 'inline', 'INLINE', 'attachment', 'bad type', ''];
const ROUNDS = 60000 * SCALE;
for (let round = 0; round < ROUNDS; round++) {
    const roll = random();
    if (roll < 0.4) {
        const str = header();
        const options = pick(OPTIONS);
        check('random', 'parse', [str, options]);
        const parsed = outcome(() => contentDisposition.parse(str, options));
        if (!parsed.startsWith('throws')) {
            const { type, parameters } = reference.parse(str, options);
            check('round trip', 'format', [{ type, parameters: { ...parameters } }, pick(OPTIONS)]);
        }
    } else if (roll < 0.7) {
        check('random', 'format', [{ type: pick(TYPES), parameters: parameters() }, pick(OPTIONS)]);
    } else {
        const filename = random() < 0.05 ? undefined : text();
        const options = random() < 0.3 ? undefined : { type: pick(CREATE_TYPES), fallback: pick(FALLBACKS) };
        const created = check('random', 'create', [filename, options]);
        if (!created.startsWith('throws')) check('round trip', 'parse', [JSON.parse(created)]);
    }
    if (round % 10 === 0) {
        const str = random() < 0.5 ? text() : pick(VALUES);
        check('random', 'encodeExtended', [str]);
        check('random', 'decodeExtended', [str]);
    }
}

console.log(`content-disposition: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
