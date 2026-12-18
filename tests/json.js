/* uWS.json: parse, validate, compile and get on tables of edge cases and on a seeded random set, against JSON.parse.
 * Under Node the functions of the addon are also checked against those of src/json.js, which Bun runs, case by case.
 *
 *   node tests/json.js                 SEED=7 CASES=20000 PARSES=1000000 for another and a larger random set
 *   bun tests/json.js
 *
 * A second mode compares compile() with Ajv (draft 2020-12, ownProperties: true): verdicts, the first error and all
 * errors, on PAIRS=20000 pairs of a random schema and a value made for it, on strings near the edges of each format
 * (ajv-formats), and on the schemas of tests/json-schemas.js. It runs when ajv resolves from here or from
 * JSON_TEST_MODULES=<a node_modules>, and says it skipped when it does not. Nothing has to be installed for the
 * rest. There is no serializer to compare with fast-json-stringify: none ships, as none measured faster than
 * JSON.stringify and fast-json-stringify on realistic objects (benchmark/optimizations/json.md). */
const path = require('path');
/* the json of the addon itself, taken before index.js sets uWS.json on the same exports. musl libc has a binary of
 * its own, which index.js tells by the Node.js built for it */
const libc = process.platform === 'linux' && !('RTLD_DEEPBIND' in require('os').constants.dlopen) ? '_musl' : '';
const native = typeof Bun === 'undefined' ? require(`../dist/uws_${process.platform}_${process.arch}${libc}_${process.versions.modules}.node`).json : null;
const uWS = require('../dist/index.js');

const isBun = typeof Bun !== 'undefined';
/* dist/json.js on another addon, or on none */
const source = require('fs').readFileSync(path.join(__dirname, '../dist/json.js'), 'utf8');
const jsonOn = (versions, addon) => new Function('require', 'module', 'process', source + '\nreturn module.exports;')((id) => (id.startsWith('./') ? addon : require(id)), { exports: {} }, { ...process, platform: process.platform, arch: process.arch, versions });
/* JSON_ADDON=<a .node>: the json of that addon instead, e.g. src/Json.h built with ASan and UBSan, run with CASES=50000 */
const addon = process.env.JSON_ADDON ? require(path.resolve(process.env.JSON_ADDON)) : { json: native };
const json = process.env.JSON_ADDON ? jsonOn(process.versions, addon) : uWS.json;
/* the JavaScript implementation, to check against the addon under Node: dist/json.js as Bun runs it */
const script = isBun ? null : jsonOn({ bun: 'emulated' });
const implementations = script ? [json, script] : [json];
/* what express.json() and express.validate() take of src/json.js: the addon keeps the bodies it parses, where there is one */
const { internal } = isBun ? require('../dist/json.js') : jsonOn(process.versions, addon);
internal.keep = () => {};
/* json.get takes JSON.parse below 1 kB under Node: the addon's own, to check it on short texts too */
const addonGet = isBun ? null : addon.json.get;

let failures = 0, passes = 0;
function check(what, actual, expected) {
    if (!same(actual, expected)) {
        failures++;
        if (failures <= 40) console.error(`Test failed: ${typeof what === 'function' ? what() : what}\n  expected ${show(expected)}\n  actual   ${show(actual)}`);
    } else {
        passes++;
    }
}
function show(value) {
    try {
        return JSON.stringify(value, (k, v) => (Object.is(v, -0) ? '-0' : v === undefined ? '<undefined>' : v)).slice(0, Number(process.env.SHOW || 300));
    } catch {
        return String(value);
    }
}
let seed = Number(process.env.SEED || 1) >>> 0;
function random() {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (n) => Math.floor(random() * n);
const pick = (list) => list[int(list.length)];
/* the same JSON value, -0 apart from 0 */
function same(a, b) {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && same(a[k], b[k]));
}
function thrown(f) {
    try {
        f();
        return 'nothing';
    } catch (e) {
        return e.constructor.name;
    }
}

/* the outcome JSON.parse gives the same text: bytes are read as strict UTF-8, a BOM kept */
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function reference(input) {
    try {
        const text = typeof input === 'string' ? input.toWellFormed() : decoder.decode(input);
        return { valid: true, value: JSON.parse(text) };
    } catch {
        return { valid: false };
    }
}

/* the forms a text can be passed in */
function forms(text) {
    const bytes = typeof text === 'string' ? Buffer.from(text) : Buffer.from(text);
    const padded = new Uint8Array(bytes.length + 7);
    padded.set(bytes, 3);
    const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
    shared.set(bytes);
    const out = {
        Buffer: bytes,
        'Uint8Array at an offset': padded.subarray(3, 3 + bytes.length),
        ArrayBuffer: new Uint8Array(bytes).buffer,
        DataView: new DataView(padded.buffer, 3, bytes.length),
        SharedArrayBuffer: shared.buffer,
    };
    if (typeof text === 'string') out.string = text;
    return out;
}

/* ---------- the object ---------- */

/* uWS.json is the json() body parser of Express with the functions as its members; the json of an addon is a plain object */
check('uWS.json is a function', typeof uWS.json, 'function');
check('the json of the addon is a plain object', native === null || (Object.getPrototypeOf(native) === Object.prototype && typeof native === 'object'), true);
const members = ['parse', 'validate', 'compile', 'get'];
check('its members', Object.keys(json).sort(), members.slice().sort());
for (const name of Object.keys(json)) {
    check(`json.${name} is a function`, typeof json[name], 'function');
    check(`json.${name} is not named as a property of functions`, ['name', 'length', 'call', 'apply', 'bind', 'prototype', 'toString', 'arguments', 'caller'].includes(name), false);
}
if (script) check('src/json.js has the same members', Object.keys(script).sort(), Object.keys(json).sort());

/* ---------- validate ---------- */

const TEXTS = [
    '{}', '[]', '0', '-0', '1', '-1', '1.5', '1e5', '1E+5', '1e-5', '0.0', '123456789012345678901234567890', '1e400', '-1e400', '5e-324', '1e-400',
    'true', 'false', 'null', '""', '"a"', '" "', '"\\"\\\\\\/\\b\\f\\n\\r\\t"', '"\\u0000"', '"\\u00e9"', '"\\uD83D\\uDE00"', '"\\ud800"', '"\\udc00x"', '"é😀"',
    ' {} ', '\t[\n1\r]\n', '{"a":1}', '{"a":1,"a":2}', '{"a":[1,{"b":null}],"c":"d"}', '[1,[2,[3,[4]]]]', '{"":0}', '{"__proto__":1}',
    '', ' ', '\n', '{', '}', '[', ']', '[1,', '[1,]', '[,1]', '{"a"', '{"a":', '{"a":1', '{"a":1,', '{"a":1,}', '{,}', '{"a" 1}', '{"a"::1}', '{a:1}',
    "{'a':1}", '[1 2]', '[1;2]', '1 2', '{}{}', '[]]', '[[]', '"', '"abc', 'abc"', '"a\tb"', '"a\nb"', '"\u0001"', '"\\x"', '"\\u12"', '"\\u12G4"', '"\\U0041"',
    '01', '-01', '00', '1.', '.5', '-', '+1', '1e', '1e+', '--1', '0x1', 'NaN', 'Infinity', '-Infinity', '1_000', '١',
    'tru', 'truex', 'nul', 'nulll', 'True', 'NULL', '"abc"x', 'true false', 'null,', ',null', '\u000bnull', ' null', '﻿{}', 'null\u0000',
    '["  "]', '/* */ {}', '{} //', '[' + '1,'.repeat(1000) + '1]', '['.repeat(5000) + ']'.repeat(5000), '['.repeat(5000) + ']'.repeat(4999),
    '{"a":'.repeat(3000) + '1' + '}'.repeat(3000), '"' + 'x'.repeat(100000) + '"', '"' + '\\n'.repeat(1000) + '"',
];
for (const text of TEXTS) {
    const expected = reference(text).valid;
    for (const [form, input] of Object.entries(forms(text))) check(`validate(${form} ${show(text).slice(0, 40)})`, json.validate(input), expected);
}
/* bytes that are not UTF-8, inside a string and outside */
const BYTES = [[0x22, 0xff, 0x22], [0x22, 0xc3, 0x22], [0x22, 0xe2, 0x82, 0x22], [0x22, 0xc0, 0xaf, 0x22], [0x22, 0xed, 0xa0, 0x80, 0x22], [0x22, 0xf4, 0x90, 0x80, 0x80, 0x22],
    [0x22, 0xf0, 0x9f, 0x98, 0x80, 0x22], [0x22, 0xc3, 0xa9, 0x22], [0x5b, 0x80, 0x5d], [0xef, 0xbb, 0xbf, 0x5b, 0x5d], [0x5b, 0x5d, 0xc3]];
for (const bytes of BYTES) {
    const buffer = Buffer.from(bytes);
    check(`validate(bytes ${buffer.toString('hex')})`, json.validate(buffer), reference(buffer).valid);
}
check('validate(empty Buffer)', json.validate(Buffer.alloc(0)), false);
check('validate(a string with a lone surrogate in a string)', json.validate('"\ud800"'), true);
check('validate(a string with a lone surrogate outside)', json.validate('\ud800'), false);
for (const bad of [undefined, null, 1, {}, [], () => {}, Symbol('x')]) check(`validate(${typeof bad}) throws`, thrown(() => json.validate(bad)), 'TypeError');
{
    const buffer = new ArrayBuffer(8, { maxByteLength: 64 });
    new Uint8Array(buffer).set(Buffer.from('[1,2,3] '));
    check('validate(resizable ArrayBuffer)', json.validate(buffer), true);
    buffer.resize(3);
    check('validate(resizable ArrayBuffer, shrunk)', json.validate(buffer), false);
    const detached = new Uint8Array(Buffer.from('[1]')).buffer;
    structuredClone(detached, { transfer: [detached] });
    check('validate(detached ArrayBuffer)', json.validate(detached), false);
}

/* ---------- parse ---------- */

/* the same value as JSON.parse makes: the order of the keys, own members apart from inherited ones, their attributes */
function identical(a, b) {
    if (typeof a !== 'object' || a === null) return Object.is(a, b);
    if (typeof b !== 'object' || b === null || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b) || Array.isArray(a) !== Array.isArray(b) || !Object.isExtensible(a)) return false;
    const ka = Reflect.ownKeys(a), kb = Reflect.ownKeys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
        if (ka[i] !== kb[i]) return false;
        const da = Object.getOwnPropertyDescriptor(a, ka[i]), db = Object.getOwnPropertyDescriptor(b, kb[i]);
        if (da.writable !== db.writable || da.enumerable !== db.enumerable || da.configurable !== db.configurable || !identical(da.value, db.value)) return false;
    }
    return true;
}
function outcome(f) {
    try {
        return { value: f() };
    } catch (e) {
        return { error: `${e.constructor.name}: ${e.message}` };
    }
}
/* one text in one form, whose value is made by JSON.parse of the string */
function checkParse(parse, what, input, string) {
    const actual = outcome(() => parse(input)), expected = outcome(() => JSON.parse(string));
    if (actual.error === expected.error && identical(actual.value, expected.value)) passes++;
    else check(`${what} ${show(string)}`, actual.error || [actual.value], expected.error || [expected.value, 'and nothing else']);
}
/* The other ways to the verdict and the errors of a validator: its parse, which has the value of JSON.parse; a text that is
 * kept, when another was read since; and its value, in JavaScript. others is internal.validatorOf() of the same schema. Of
 * an object met several times the keys are known, and what a schema has left to check in it (Plan in Json.h) */
function checkParseOf(validate, others, t, what, times = 1) {
    const verdict = validate(t), { errors } = validate, bytes = Buffer.from(t);
    for (let k = 0; k < times; k++) {
        const isString = random() < 0.5, made = validate.parse(isString ? t : bytes);
        check(() => `parse of a validator ${what()}`, [verdict ? identical(made, JSON.parse(isString ? t : t.toWellFormed())) : made === undefined, validate.errors], [true, errors]);
    }
    let value;
    try {
        value = JSON.parse(t.toWellFormed());
    } catch {
        return;
    }
    check(() => `a value, ${what()}`, others.inValue(value, bytes.length), errors);
    if (internal.parseBody(bytes) === undefined) return;
    const { number } = internal;
    if (random() < 0.5) internal.parseBody(Buffer.from('[{"a":1},"another",2.5]'));
    if (random() < 0.5) json.validate('{"b":[]}');
    for (let k = 0; k < times; k++) check(() => `a kept text, ${what()}`, others.inKept(number), errors);
    if (random() < 0.5) internal.spare.push(number);
}
const parsers = { parse: json.parse, 'parse of a validator': json.compile(true).parse, ...(script && { 'parse, script': script.parse }) };

const long = (n, f) => '[' + Array.from({ length: n }, (_, i) => f(i)).join() + ']';
const wide = (n, f) => '{' + Array.from({ length: n }, (_, i) => `"${f(i)}":${i}`).join() + '}';
const VALUES = [
    '{"a":1,"b":2,"a":3}', '{"a":1,"\\u0061":2}', '{"a":{"x":1},"a":{"y":2}}', '{"a":1,"a":2,"a":3,"b":4}', '{"__proto__":{"x":1}}', '{"__proto__":null,"a":1}', '{"__proto__":1,"__proto__":2}',
    '{"b":1,"2":2,"a":3,"1":4}', '{"1":1,"1":2}', '{"01":1,"1":2,"-1":3,"1.5":4}', '{"4294967294":1,"4294967295":2,"4294967296":3,"0":4}', '{"constructor":1,"toString":2,"length":3,"hasOwnProperty":4}',
    '{"\\ud800":1,"\\udc00":2,"\\ud83d\\ude00":3,"😀":4}', '{"é":1,"\\u00e9":2}', '{"ключ":1,"é":2,"日":3}', '{"":1,"":2}', '{"\\u0000":1,"a\\u0000":2}', '{"a b":1,"\\n":2,"\\"":3}', `{"${'k'.repeat(5000)}":1}`,
    '[-0,0,-0.0,0e5,-0e-5,0.0]', '[1,-0]', '[2147483647,-2147483648]', '[2147483648]', '[-2147483649]', '[1,2.5]', '[1,"a"]', '[1.5,null,2]', '[[],[[]],{}]', '[1,[2,[3.5,[4]]]]',
    '[9007199254740991,9007199254740992,9007199254740993,18446744073709551615,18446744073709551616,12345678901234567890123]', '[1.7976931348623157e308,1.7976931348623158e308,1.7976931348623159e308,1e309,-1e309,1e99999999999]',
    '[2.2250738585072014e-308,2.2250738585072011e-308,5e-324,4.9406564584124654e-324,2.4703282292062327e-324,2.4703282292062328e-324,1e-400,1e-99999999999]', '[0.1,0.2,0.30000000000000004,1.0000000000000002,123456.789e-3,1E5,1e+5,100000000000000000000000]',
    '["","a","ab","abcdefgh","abcdefghi","active","active","active","aaaaaaaa","aaaaaaa"]', '["\\u00e9\\u00ff","\\u0100","é","ÿ","Ā","日本","😀","\\ud83d\\ude00","\\ud83d","\\ude00","\\ude00\\ud83d","\\ud83dx","\\\\ud83d"]', '["\\"","\\\\","\\/","\\b\\f\\n\\r\\t","\u2028\u2029","\\u0000"]',
    long(16, (i) => i), long(15, (i) => i / 2), long(2047, (i) => i), long(2048, (i) => i + 0.5), long(2049, (i) => i), long(4097, (i) => (i === 4096 ? 0.5 : i)), long(5000, (i) => (i === 4999 ? '"x"' : i)), long(30, (i) => (i === 29 ? '-0' : i)), long(3000, (i) => `[${i},${i / 8}]`),
    /* rows of numbers, and what is none */
    '[[],[1],[1,2],[1,2,3],[1,2,3,4],[-0],[]]', '[[1,2],[3,"a"]]', '[[1,2],{"a":[[1]]},[3,4]]', '[[1,2],[3,4],5]', '[[1,[2]],[3]]', '[3.5,[4]]', '[[1,2],[3,4],[5,6,7,8,9,10,11,12,13,14,15,16]]', '[[[1,2],[3,4]],[[5,6]]]', '[[1.5,1e400],[2147483648,-1]]', '[[ 1 , 2 ] , [ 3 , 4 ] ]',
    ...['[[1,2],[3,4]', '[[1,2],[3,4', '[[1,2],[3,', '[[1,2],', '[[1,2],]', '[[1,2],[3,]]', '[[1,2][3]]', '[[1,2],[3 4]]', '[[1,2],[01]]', '[[1,2]}', '[[1,2],[}]', '[[', '[[1', '[1,[', '[[1,2],[3,4]]]'],
    long(20, (i) => `[${Array.from({ length: i }, (_, k) => k / 2)}]`), long(2049, () => '[]'), long(2049, (i) => `[${i}]`), long(1100, (i) => `[${i},${-i}]`), long(700, (i) => `[${i},0.5,${i}]`), long(140, () => long(15, (i) => i)), long(1100, (i) => (i === 1099 ? '{}' : `[${i},1]`)), long(300, () => long(16, (i) => i)),
    /* objects whose keys are array indexes, small ones and most of a text, whole and broken */
    '{"items":{"1001":2,"1002":1}}', '{"items":{"1001":2,"1002":1},"note":"as much text as it takes to be more than the items"}', '{"1001":2,"1002":"a","x":null}', '{"1":{"a":1},"2":{"a":2}}', '{"1a":1,"2":2}', '{"a":1,"2":2,"1":3}', '[{"7":1},{"7":2},{"a":"some text to make it longer than what is before"}]',
    ...['{"1":2,}', '{"1":2', '{"1":', '{"1":2]', '{"items":{"1":2,"3"},"note":"as much text as it takes to be more than the items"}', '{"items":{"1":2}'],
    /* keys that no template takes */
    long(6, (i) => `{"имя":"Anna","возраст":${i},"город":${['null', '1.5', '"x"', '{"дом":1}', '[1]', 'true'][i]}}`), long(6, (i) => `{"prénom":"Anna","âge":${i},"__proto__":${i}}`), long(4, (i) => `{"é":${i},"\\u00e9":1}`), long(4, (i) => `{"имя":${i},"1":2}`), long(3, () => wide(130, (i) => 'ключ' + i)), long(3, () => wide(120, (i) => 'ключ' + i)), long(4, (i) => `{"\\ud800":${i},"a":1}`),
    /* what is not plain at every place of the eight bytes looked at together */
    ...Array.from({ length: 19 }, (_, n) => '[' + ['\\n', '\\u0041', '\\u00e9', '\\u0416', '\\ud83d\\ude00', '\\ud83d', 'é', 'Ж', '日', '😀', '\\x', '\\u12', '\\u12G4'].flatMap((c) => (reference(`"${c}"`).valid ? ['p'.repeat(n) + c + 'q'.repeat(19 - n), 'p'.repeat(n) + c + c, 'é' + 'p'.repeat(n) + c + 'q'.repeat(9)] : [])).map((x) => `"${x}"`).join() + ']'),
    ...Array.from({ length: 19 }, (_, n) => ['\\x', '\\u12', '\\u12G4', '\\'].flatMap((c) => [`["${'p'.repeat(n) + c + 'q'.repeat(19 - n)}"]`, `["Ж${'p'.repeat(n) + c}"]`, `{"${'p'.repeat(n) + c}":1}`])).flat(),
    `["${'Lorem ipsum dolor sit amet, "'.replace('"', '\\"').repeat(100)}"]`, `["${'Un élève à l’école '.repeat(50)}"]`, `["${'é'.repeat(300)}Ж${'x'.repeat(300)}"]`,
    wide(127, (i) => 'k' + i), wide(128, (i) => 'k' + i), wide(129, (i) => 'k' + i), wide(1500, (i) => 'k' + i), wide(200, (i) => i), wide(20, (i) => 20 - i), wide(300, (i) => 'k' + (i % 150)),
    ...[99, 100, 101, 5000].flatMap((n) => ['['.repeat(n) + ']'.repeat(n), '{"a":'.repeat(n) + '1' + '}'.repeat(n)]),
];
/* several times: what a text has in common with one before it is made another way */
for (let round = 0; round < 4; round++) {
    for (const text of [...TEXTS, ...VALUES]) {
        for (const [name, parse] of Object.entries(parsers)) {
            if (name === 'parse of a validator' && !reference(text).valid) {
                check(`${name} ${show(text)}`, parse(text), undefined);
                continue;
            }
            for (const [form, input] of Object.entries(forms(text))) checkParse(parse, `${name} (${form})`, input, text.toWellFormed());
        }
    }
}
for (const bytes of BYTES) {
    const buffer = Buffer.from(bytes), { valid, value } = reference(buffer);
    for (const parse of [json.parse, script && script.parse].filter(Boolean)) check(`parse(bytes ${buffer.toString('hex')})`, outcome(() => parse(buffer)).value, valid ? value : undefined);
    check(`parse(bytes ${buffer.toString('hex')}) throws`, thrown(() => json.parse(buffer)), valid ? 'nothing' : 'SyntaxError');
}
checkParse(json.parse, 'a string with lone surrogates', '{"a\ud800":"\udc00","b":["\ud800x"]}', '{"a\ud800":"\udc00","b":["\ud800x"]}');
for (const bad of [undefined, null, 1, {}, [], () => {}, Symbol('x')]) {
    check(`parse(${typeof bad}) throws`, thrown(() => json.parse(bad)), 'TypeError');
    check(`the parse of a validator on ${typeof bad} throws`, thrown(() => json.compile(true).parse(bad)), 'TypeError');
}
{
    /* what is made is the caller's own */
    const text = '{"id":1,"tags":["active"],"at":{"x":1.5}}', values = Array.from({ length: 6 }, () => json.parse(text));
    for (const value of values) {
        value.id = 'changed';
        value.at.x = { more: 1 };
        delete value.tags;
        value.added = value.at;
        Object.freeze(value);
    }
    checkParse(json.parse, 'after values of the same shape were changed', text, text);
    /* the texts that begin like one that was left to JSON.parse are left to it, for a while */
    for (let i = 0; i < 250; i++) checkParse(json.parse, 'one of many that begin alike', Buffer.from(`{"items":{"${i}":${i}}}`), `{"items":{"${i}":${i}}}`);
    for (let i = 0; i < 250; i++) checkParse(json.parse, 'one of many that begin alike', Buffer.from(`{"items":{"a":${i}}}`), `{"items":{"a":${i}}}`);
    /* what is inherited has no part in it */
    const inherited = ['ключ', 'shape', '7'];
    for (const key of inherited) Object.defineProperty(Object.prototype, key, { get: () => 'inherited', set() { throw new Error('a setter was called'); }, configurable: true });
    for (let i = 0; i < 6; i++) for (const t of ['{"ключ":1,"a":2}', '{"shape":1,"b":2}', '{"7":1,"b":2}', '{"a":{"7":1},"b":"some text to make it longer than that"}']) checkParse(json.parse, 'a key with a setter in Object.prototype', Buffer.from(t), t);
    for (const key of inherited) delete Object.prototype[key];
    /* past 2 MB */
    for (const item of ['"a string of some text"', '{"a":1,"b":[1,2]}', '[1.5,2]', '{"1":2}']) {
        const large = Buffer.from(long(Math.ceil((2.1 * 2 ** 20) / item.length), () => item));
        checkParse(json.parse, `a large text of ${item}`, large, large.toString());
    }
    /* the members of every type in turn */
    for (const member of ['1', '1.5', '"a"', 'null', '{"x":1}', '2147483648', 'true', '[1.5]', '1']) checkParse(json.parse, 'a member of another type', `{"shape":${member},"b":${member}}`, `{"shape":${member},"b":${member}}`);
    const schema = json.compile({ type: 'object', properties: { a: { type: 'integer', maximum: 5 } }, required: ['a'] });
    check('a value that fits', [schema.parse('{"a":5}'), schema.errors], [{ a: 5 }, null]);
    check('a value that does not', [schema.parse(Buffer.from('{"a":6}')), schema.errors && schema.errors[0].instancePath], [undefined, '/a']);
    check('a value that does after one that does not', [schema.parse(Buffer.from('{"a":4}')), schema.errors], [{ a: 4 }, null]);
    check('a text that is not JSON', [schema.parse('{"a":'), schema.errors && schema.errors[0].keyword], [undefined, 'json']);
    /* objects of the same keys, met again and again in several places of a schema: the first failure is the same as when
     * the keys are looked at */
    const tree = { properties: { v: { type: 'integer' }, l: { $ref: '#' }, r: { $ref: '#' } }, required: ['v'], additionalProperties: false };
    const either = { items: { anyOf: [{ properties: { a: { const: 1 } }, required: ['a'] }, { properties: { b: { type: 'string' } }, required: ['b', 'a'] }] } };
    const other = { properties: { b: { type: 'null' }, a: { type: 'null' } }, required: ['c'], additionalProperties: { type: 'number' }, minProperties: 2, maxProperties: 4 };
    for (const [s, ...texts] of [
        [tree, '{"v":1,"l":{"v":2,"l":{"v":3}},"r":{"v":4,"l":{"v":5}}}', '{"v":1,"l":{"v":2,"l":{"v":"3"}},"r":{"v":4,"l":{"v":5.5}}}', '{"l":{"v":1},"v":"x"}', '{"v":1,"l":{"l":{"v":1}}}', '{"v":1,"r":{"v":1,"x":1}}'],
        [either, '[{"a":1,"b":"x"},{"a":2,"b":"x"},{"a":1,"b":2}]', '[{"a":2,"b":2}]', '[{"b":"x","a":2},{"b":"x"}]'],
        [other, '{"a":null,"b":null,"c":1,"d":2}', '{"a":1,"b":1,"c":1}', '{"c":"x","d":"y","a":null}', '{"a":null,"b":null}', '{"c":1}', '{"a":null,"b":null,"c":1,"d":2,"e":3}', '{"c":1,"a":null,"c":"x"}'],
        [{ propertyNames: { maxLength: 1 }, properties: { a: { maximum: 5 } } }, '{"a":5,"b":1}', '{"a":6,"b":1}', '{"bb":1,"a":6}'],
        /* keywords that look at the keys too, where those of properties and required have passed */
        [{ patternProperties: { '^x': { type: 'string' }, a: { minimum: 1 } }, properties: { a: { maximum: 5 } }, additionalProperties: { type: 'null' } }, '{"a":5,"x1":"s","n":null}', '{"a":6,"x1":1,"n":1}', '{"a":0,"x1":"s","n":null}', '{"xa":"s"}', '{"xa":0}'],
        [{ patternProperties: { '^x': true }, additionalProperties: false }, '{"x1":1,"x2":2}', '{"x1":1,"y2":2}', '{"y1":1,"y2":2}'],
        [{ properties: { a: { maximum: 5 } }, dependentRequired: { a: ['b', 'c'], d: ['a'] } }, '{"a":5,"b":1,"c":1}', '{"a":5,"b":1}', '{"a":6,"d":1}', '{"d":1}', '{"b":1}'],
        [{ properties: { a: { maximum: 5 } }, dependentSchemas: { a: { properties: { b: { type: 'string' } }, required: ['b'] }, c: false } }, '{"a":5,"b":"x"}', '{"a":5,"b":1}', '{"a":6}', '{"b":1}', '{"c":1}'],
        [{ anyOf: [{ properties: { a: { const: 1 } }, required: ['a'] }, { properties: { b: { type: 'string' } } }], properties: { c: { maximum: 5 } }, unevaluatedProperties: false }, '{"a":1,"b":"x","c":5}', '{"a":2,"b":"x"}', '{"a":1,"b":2}', '{"a":1,"c":6}', '{"a":1,"d":1,"e":1}'],
        [{ allOf: [{ properties: { a: true } }], properties: { b: { maximum: 5 } }, unevaluatedProperties: { type: 'null' } }, '{"a":1,"b":5,"c":null}', '{"a":1,"b":6,"c":1}', '{"a":1,"b":5,"c":1}'],
        [{ properties: { a: { type: 'string', nullable: true }, b: { type: 'object', nullable: true, properties: { a: { type: 'integer', nullable: true } } } }, additionalProperties: { type: ['string'], nullable: true, maxLength: 1 } }, '{"a":null,"b":null,"c":null}', '{"a":"x","b":{"a":1},"c":"x"}', '{"a":1,"b":{"a":"x"},"c":"xx"}', '{"a":null,"b":{"a":null},"c":1}'],
        [{ additionalProperties: { format: 'date', pattern: '^2' }, properties: { tags: { uniqueItems: true, contains: { const: 'a' }, items: { format: 'email' } } } }, '{"on":"2026-12-16","tags":["a"]}', '{"on":"2026-12-16","tags":["a","a"]}', '{"on":"1999-13-01","tags":["b"]}', '{"on":"2026-12-16","tags":["a@b.cc","a"]}'],
    ]) {
        for (const options of [undefined, { allErrors: true }]) {
            const validator = json.compile(s, options), others = internal.validatorOf(s, options);
            for (let k = 0; k < 30; k++) {
                const t = texts[(k * 7) % texts.length];
                checkParseOf(validator, others, t, () => `of the same keys again, ${show(s)} ${t}`);
            }
        }
    }
}

/* ---------- get ---------- */

const DOCUMENT = '{"a":[1,{"b":"x","c":null}],"m~n":1,"a/b":2,"":{"":3},"d":"\\u00e9\\ud800","e":{"f":-0,"g":1e400},"h":1,"h":{"i":2},"__proto__":{"j":4},"k":[]}';
const POINTERS = ['', '/a', '/a/0', '/a/1', '/a/1/b', '/a/1/c', '/a/2', '/a/-', '/a/01', '/a/1/', '/m~0n', '/a~1b', '/', '//', '/d', '/e/f', '/e/g', '/h', '/h/i',
    '/__proto__', '/__proto__/j', '/toString', '/a/length', '/k/0', '/a/0/x', '/d/0', '/zz', '/a/4294967296', '/a/1/b/0'];
function navigate(value, pointer) {
    if (pointer === '') return value;
    for (const raw of pointer.slice(1).split('/')) {
        const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
        if (typeof value !== 'object' || value === null) return undefined;
        if (Array.isArray(value)) value = /^(0|[1-9][0-9]*)$/.test(token) && +token < value.length ? value[+token] : undefined;
        else value = Object.prototype.hasOwnProperty.call(value, token) ? value[token] : undefined;
    }
    return value;
}
{
    const parsed = JSON.parse(DOCUMENT);
    for (const [form, input] of Object.entries(forms(DOCUMENT))) {
        check(`get(${form}, [pointers])`, json.get(input, POINTERS), POINTERS.map((p) => navigate(parsed, p)));
    }
    for (const pointer of POINTERS) check(`get(text, ${show(pointer)})`, json.get(DOCUMENT, pointer), navigate(parsed, pointer));
    if (addonGet) {
        for (const [form, input] of Object.entries(forms(DOCUMENT))) check(`the addon's get(${form}, [pointers])`, addonGet(input, POINTERS), POINTERS.map((p) => navigate(parsed, p)));
        check('a long text', json.get(DOCUMENT + ' '.repeat(2000), POINTERS), POINTERS.map((p) => navigate(parsed, p)));
    }
    const [one, two] = json.get(DOCUMENT, ['/a/1', '/a/1']);
    check('a value pointed to twice is one value', one === two, true);
    for (const bad of [1, null, 'a', '/~2', '/a~', ['/a', 1], [undefined]]) check(`get(text, ${show(bad)}) throws`, thrown(() => json.get(DOCUMENT, bad)), 'TypeError');
    check('get(text) throws', thrown(() => json.get(DOCUMENT)), 'TypeError');
    for (const bad of ['', '{', '[1,]', Buffer.from([0x22, 0xff, 0x22]), '[' + ' '.repeat(2000)]) check(`get(${show(bad).slice(0, 20)}, '') throws`, thrown(() => json.get(bad, '')), 'SyntaxError');
    check('get(1, "") throws', thrown(() => json.get(1, '')), 'TypeError');
    check('get(text, []) is []', json.get(DOCUMENT, []), []);
}

/* ---------- compile ---------- */

/* [schema, [text, verdict]...] */
const SCHEMAS = [
    [true, ['1', true], ['{}', true], ['x', false]],
    [false, ['1', false], ['{}', false]],
    [{}, ['null', true], ['[1,{}]', true]],
    [{ type: 'integer' }, ['1', true], ['1.0', true], ['-0', true], ['1.5', false], ['1e2', true], ['1e400', false], ['123456789012345678901234567890', true], ['"1"', false], ['0.10000000000000001', false]],
    [{ type: 'number' }, ['1', true], ['1.5', true], ['1e400', false], ['-1e400', false], ['null', false]],
    [{ type: ['string', 'null'] }, ['"a"', true], ['null', true], ['1', false]],
    [{ type: 'object' }, ['{}', true], ['[]', false], ['null', false]],
    [{ type: 'array' }, ['[]', true], ['{}', false]],
    [{ type: 'boolean' }, ['true', true], ['false', true], ['0', false]],
    [{ type: 'null' }, ['null', true], ['0', false]],
    [{ minimum: 1, maximum: 3 }, ['1', true], ['3', true], ['0.999', false], ['3.0001', false], ['"5"', true], ['1e400', true], ['-1e400', true]],
    [{ exclusiveMinimum: 1, exclusiveMaximum: 3 }, ['1', false], ['3', false], ['2', true]],
    /* as Ajv: the quotient is an integer, 0.07 / 0.01 is 7.000000000000001 */
    [{ multipleOf: 0.01 }, ['0.5', true], ['0.07', false], ['1.13', false], ['0.075', false], ['1e30', false], ['0', true]],
    [{ multipleOf: 3 }, ['9', true], ['10', false], ['-9', true], ['1e300', false], ['3e20', true], ['3e21', false]],
    [{ minLength: 2, maxLength: 3 }, ['"ab"', true], ['"a"', false], ['"abcd"', false], ['"😀😀"', true], ['"\\ud83d\\ude00"', false], ['"\\ud800\\ud800"', true], ['"\\n\\t"', true], ['"é"', false], [' 5', true]],
    [{ minItems: 1, maxItems: 2 }, ['[1]', true], ['[]', false], ['[1,2,3]', false], ['{}', true]],
    [{ prefixItems: [{ type: 'string' }, { type: 'number' }], items: false }, ['["a",1]', true], ['["a"]', true], ['["a",1,2]', false], ['[1]', false]],
    [{ items: { type: 'number' } }, ['[1,2]', true], ['[1,"2"]', false], ['[]', true]],
    [{ properties: { a: { type: 'string' } }, required: ['a'] }, ['{"a":"x"}', true], ['{"a":1}', false], ['{}', false], ['{"a":1,"a":"x"}', true], ['{"a":"x","a":1}', false], ['[]', true]],
    [{ required: ['a'], additionalProperties: false }, ['{"a":1}', false], ['{}', false]],
    [{ properties: { a: true }, required: ['a'], additionalProperties: false }, ['{"a":1}', true], ['{"a":1,"b":2}', false]],
    [{ additionalProperties: { type: 'number' } }, ['{"a":1,"b":2}', true], ['{"a":1,"b":"x"}', false], ['{"b":"x","b":2}', true], ['{"b":2,"b":"x"}', false]],
    [{ minProperties: 2, maxProperties: 2 }, ['{"a":1,"b":2}', true], ['{"a":1,"a":2}', false], ['{"a":1,"b":2,"a":3}', true], ['{"a":1,"b":2,"c":3}', false]],
    [{ propertyNames: { maxLength: 2 } }, ['{"ab":1}', true], ['{"abc":1}', false], ['{"\\u0061b":1}', true]],
    [{ enum: [1, 'a', null, [1, { x: 2 }], { y: [true] }] }, ['1', true], ['1.0', true], ['"a"', true], ['null', true], ['[1,{"x":2}]', true], ['{"y":[true]}', true], ['{"y":[true],"y":[false]}', false], ['{"y":[false],"y":[true]}', true], ['2', false], ['[1]', false], ['{"y":[true],"z":1}', false]],
    [{ const: { a: [1, 2], b: 'é' } }, ['{"b":"\\u00e9","a":[1,2.0]}', true], ['{"a":[1,2]}', false], ['{"a":[2,1],"b":"é"}', false]],
    [{ const: -0 }, ['0', true], ['-0', true], ['0.0', true]],
    [{ allOf: [{ minimum: 1 }, { maximum: 2 }] }, ['1.5', true], ['3', false]],
    [{ anyOf: [{ type: 'string' }, { minimum: 5 }] }, ['"a"', true], ['6', true], ['4', false]],
    [{ oneOf: [{ minimum: 5 }, { maximum: 10 }] }, ['3', true], ['7', false], ['12', true]],
    [{ not: { type: 'string' } }, ['1', true], ['"a"', false]],
    [{ if: { type: 'number' }, then: { minimum: 5 }, else: { type: 'string' } }, ['6', true], ['4', false], ['"a"', true], ['null', false]],
    [{ $defs: { n: { type: 'integer' } }, properties: { a: { $ref: '#/$defs/n' } } }, ['{"a":1}', true], ['{"a":1.5}', false]],
    [{ definitions: { 'a/b': { const: 1 }, 'c~d': { const: 2 }, é: { const: 3 } }, prefixItems: [{ $ref: '#/definitions/a~1b' }, { $ref: '#/definitions/c~0d' }, { $ref: '#/definitions/%C3%A9' }] }, ['[1,2,3]', true], ['[1,2,4]', false]],
    [{ type: 'object', properties: { next: { $ref: '#' }, v: { type: 'integer' } } }, ['{"next":{"next":{"v":1}}}', true], ['{"next":{"next":{"v":"x"}}}', false]],
    [{ $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'https://example.com/a', title: 't', description: 'd', $comment: 'c', default: 1, examples: [1], deprecated: false, readOnly: false, writeOnly: false, type: 'integer' }, ['1', true], ['"1"', false]],
    [{ properties: { toString: { type: 'number' } }, required: ['__proto__'] }, ['{"__proto__":"x","toString":1}', true], ['{"__proto__":1}', true], ['{"toString":"x","__proto__":1}', false], ['{}', false]],
    [{ type: 'object' }, ['{"a":1,}', false], ['{', false], ['', false]],
    [{ pattern: 'a' }, ['"cab"', true], ['"c"', false], ['""', false], ['1', true], ['"\\u0061"', true]],
    [{ pattern: '^[a-z0-9_-]{2,4}$' }, ['"a-1"', true], ['"a"', false], ['"abcde"', false], ['"abc\\n"', false], ['"aé"', false]],
    /* a character is a code point, a lone surrogate one too */
    [{ pattern: '^.$' }, ['"😀"', true], ['"\\ud83d\\ude00"', true], ['"\\ud800"', true], ['"\\ud83dx"', false], ['"\\n"', false], ['"\\u2028"', false], ['"\\u0000"', true]],
    /* those that only the engine can tell */
    [{ pattern: '^(a+)b\\1$' }, ['"aabaa"', true], ['"aaba"', false], ['"\\u0061b\\u0061"', true]],
    [{ pattern: '^\\p{Lu}\\P{Lu}+$' }, ['"Éé"', true], ['"éé"', false], ['"É😀"', true]],
    [{ format: 'email' }, ['"a@b.co"', true], ['"a"', false], ['1', true]],
    [{ uniqueItems: true }, ['[1,"1",[1],[2],{"a":1},{"a":2},{"b":1},null,false,0,true,"",[],{},[[]]]', true], ['[1,2,1.0]', false], ['[0,-0]', false], ['["a","\\u0061"]', false], ['[{"a":1,"b":[2]},{"b":[2.0],"a":1}]', false],
        ['[{"a":1,"a":2},{"a":2}]', false], ['[1e400,-1e400]', true], ['[1e400,1e401]', false], ['["\\ud800","\\ud801"]', true], ['[]', true], ['{}', true]],
    [{ uniqueItems: false }, ['[1,1]', true]],
    [{ contains: { type: 'string' } }, ['[1,"a"]', true], ['[1]', false], ['[]', false], ['{}', true]],
    [{ contains: { type: 'string' }, minContains: 0 }, ['[1]', true], ['[]', true]],
    [{ contains: { type: 'string' }, minContains: 2, maxContains: 3 }, ['["a"]', false], ['["a",1,"b"]', true], ['["a","b","c","d"]', false]],
    [{ patternProperties: { '^a': { type: 'number' }, 'b$': { minimum: 5 } } }, ['{"a":1,"b":5,"ab":7,"c":"x"}', true], ['{"ab":3}', false], ['{"\\u0061x":"y"}', false], ['{"a":"x","a":1}', true], ['[]', true]],
    [{ properties: { a: true }, patternProperties: { '^x-': true }, additionalProperties: false }, ['{"a":1,"x-b":2}', true], ['{"a":1,"y":2}', false]],
    [{ propertyNames: { pattern: '^[a-z]+$', format: 'hostname' } }, ['{"ab":1}', true], ['{"aB":1}', false], ['{"":1}', false]],
    [{ dependentRequired: { a: ['b', 'c'], d: [] } }, ['{"a":1,"b":1,"c":1}', true], ['{"a":1,"b":1}', false], ['{"b":1,"d":1}', true], ['[]', true]],
    [{ dependentSchemas: { a: { required: ['b'] }, c: false } }, ['{"a":1,"b":1}', true], ['{"a":1}', false], ['{"c":1}', false], ['{"b":1}', true]],
    [{ allOf: [{ properties: { a: true } }, { $ref: '#/$defs/b' }], $defs: { b: { properties: { b: true } } }, anyOf: [{ properties: { c: { const: 1 } }, required: ['c'] }, true], unevaluatedProperties: false },
        ['{"a":1,"b":1}', true], ['{"a":1,"c":1}', true], ['{"c":2}', false], ['{"d":1}', false]],
    [{ if: { properties: { a: { const: 1 } }, required: ['a'] }, then: { properties: { b: true } }, unevaluatedProperties: { type: 'string' } }, ['{"a":1,"b":1}', true], ['{"a":1,"c":1}', false], ['{"a":2,"b":"x"}', true], ['{"a":2,"b":1}', false]],
    /* what is evaluated in an item is not in the next */
    [{ items: { anyOf: [{ properties: { a: { const: 1 } }, required: ['a'] }, true], unevaluatedProperties: false } }, ['[{"a":1}]', true], ['[{"a":1},{"a":2}]', false]],
    [{ prefixItems: [true], anyOf: [{ prefixItems: [true, { const: 1 }] }, true], unevaluatedItems: false }, ['[0,1]', true], ['[0,2]', false], ['[0]', true], ['[0,1,2]', false]],
    [{ contains: { const: 1 }, unevaluatedItems: false }, ['[1,2]', true], ['[2]', false]],
    /* the spellings of OpenAPI */
    [{ type: 'string', nullable: true }, ['"a"', true], ['null', true], ['1', false]],
    [{ type: 'integer', format: 'int32', example: 1, externalDocs: {}, xml: {}, discriminator: { propertyName: 'a' }, 'x-any': [], contentMediaType: 'a/b' }, ['1', true], ['2147483648', false], ['-2147483648', true], ['1.5', false]],
    [{ $id: 'https://example.com/a', $defs: { a: { $id: 'b', $defs: { c: { type: 'integer' } }, prefixItems: [{ $ref: '#/$defs/c' }] } }, properties: { x: { $ref: 'b' }, y: { $ref: 'https://example.com/a#/$defs/a/$defs/c' } } },
        ['{"x":[1],"y":1}', true], ['{"x":["a"]}', false], ['{"y":"a"}', false]],
    /* a name is no keyword: what is under it is a schema, whose $id counts, where a default, an enum and others hold data */
    [{ $defs: { a: { type: 'number' } }, properties: { default: { $id: 'http://x/d', $defs: { a: { type: 'string' } }, properties: { p: { $ref: '#/$defs/a' } } } } }, ['{"default":{"p":1}}', false], ['{"default":{"p":"s"}}', true]],
    ...['default', 'const', 'enum', 'example', 'examples'].map((name) => [{ properties: { [name]: { $id: 'http://x/d', type: 'string' }, b: { $ref: 'http://x/d' } } }, ['{"b":1}', false], ['{"b":"s"}', true]]),
    ...['$defs', 'definitions', 'patternProperties', 'dependentSchemas'].map((keyword) => [{ [keyword]: { enum: { $id: 'http://x/d', type: 'string' } }, properties: { b: { $ref: 'http://x/d' } } }, ['{"b":1}', false], ['{"b":"s"}', true]]),
    [{ properties: { a: { default: { $id: 'http://x/d' } }, b: { $id: 'http://x/d', type: 'string' }, c: { $ref: 'http://x/d' } } }, ['{"c":1}', false], ['{"c":"s"}', true]],
    /* a JSON Pointer is split at each /, and then decoded */
    [{ $defs: { 'a/items': { type: 'string' }, a: { items: { type: 'number' } } }, $ref: '#/$defs/a%2Fitems' }, ['1', false], ['"s"', true]],
    [{ $defs: { 'a/~%b': { type: 'string' } }, $ref: '#/$defs/a~1~0%25b' }, ['1', false], ['"s"', true]],
    /* a reference is relative to the $id around it */
    [{ $id: 'http://r/root', $defs: { b: { $id: 'b', type: 'number' }, o: { $id: 'http://o/x', $defs: { q: { $id: 'http://o/b', type: 'string' } }, properties: { p: { $ref: 'b' } } } }, properties: { o: { $ref: 'http://o/x' } } }, ['{"o":{"p":1}}', false], ['{"o":{"p":"s"}}', true]],
    [{ $id: 'http://r/a/b?q', $defs: { c: { $id: '../c/./d', type: 'number' } }, items: { $ref: '/c/d' }, prefixItems: [{ $ref: 'http://r/c/d' }, { $ref: '//r/c/d' }, { $ref: '../x/../c/d#' }] }, ['[1,1,1,1]', true], ['["",1,1]', false], ['[1,"",1]', false], ['[1,1,""]', false], ['[1,1,1,""]', false]],
    /* an empty fragment is none, and #/ the root */
    [{ $id: 'http://x/y#', type: 'object', properties: { p: { $ref: 'http://x/y' }, q: { $ref: 'http://x/y#' } } }, ['{"p":{"q":{}}}', true], ['{"p":1}', false], ['{"q":1}', false]],
    [{ $id: 'urn:t:a', type: 'object', $defs: { b: { $id: 'urn:t:b', type: 'number' } }, properties: { a: { $ref: 'urn:t:a' }, b: { $ref: 'urn:t:b' } } }, ['{"a":{"a":{}},"b":1}', true], ['{"a":1}', false], ['{"b":""}', false]],
    [{ type: 'object', properties: { a: { $ref: '#/' } } }, ['{"a":{"a":{}}}', true], ['{"a":{"a":1}}', false]],
    [{ minItems: 3, maxItems: 1 }, ['[1,2,3]', false], ['[1,2]', false], ['[]', false]],
];
const UNSUPPORTED = [{ pattern: '(' }, { pattern: 1 }, { pattern: '\\-' }, { format: 'phone' }, { format: 1 }, { uniqueItems: 1 }, { contains: 1 }, { minContains: -1 }, { patternProperties: [] }, { patternProperties: { '[': {} } },
    { dependentRequired: [] }, { dependentRequired: { a: 'b' } }, { dependentRequired: { a: ['b', 'b'] } }, { dependentSchemas: { a: 1 } }, { unevaluatedProperties: 1 }, { unevaluatedItems: null }, { nullable: true },
    { type: 'string', nullable: 'true' }, { type: 'null', nullable: false }, { dependencies: {} }, { items: [{}] }, { additionalItems: false }, { $dynamicAnchor: 'a' }, { optional: true },
    { $id: 'a', properties: { a: { $id: 'x#y' } } }, { $defs: { a: { $id: 'x' }, b: { $id: 'x' } }, $ref: 'x' }, { $ref: 'x', $defs: { a: { const: { $id: 'x' } } } },
    { $id: 'http://r/root', $defs: { b: { $id: 'b' }, o: { $id: 'http://o/x', properties: { p: { $ref: 'b' } } } } }, { $defs: { 'a/b': {} }, $ref: '#/$defs/a/b' }, { $defs: { a: { $id: '#' } }, $ref: '#/$defs/a/b' },
    { $id: 'http://x/' + 'a'.repeat(5000), $defs: { a: {} }, $ref: '#/$defs/a' }, { $anchor: 'a' }, { $dynamicRef: '#a' }, { $ref: 'other.json' }, { $ref: '#/nothing' }, { $ref: '#a' }, { type: 'float' }, { type: [] },
    { type: ['string', 'string'] }, { minLength: -1 }, { minLength: 1.5 }, { multipleOf: 0 }, { minimum: '1' }, { enum: [] }, { required: ['a', 'a'] }, { required: 'a' },
    { allOf: [] }, { properties: [] }, { $schema: 'http://json-schema.org/draft-07/schema#' }, { items: { $schema: 'https://json-schema.org/draft/2020-12/schema' } },
    { $ref: '#' }, { anyOf: [{ $ref: '#' }] }, JSON.parse('{"properties":{"__proto__":{}}}'), { $defs: { a: { $ref: '#/$defs/b' }, b: { $ref: '#/$defs/a' } }, $ref: '#/$defs/a' }, [], 1, 'x', null];
for (const [schema, ...cases] of SCHEMAS) {
    const validate = json.compile(schema);
    for (const [text, verdict] of cases) {
        check(`compile(${show(schema).slice(0, 80)})(${show(text)})`, validate(text), verdict);
        check(`compile(${show(schema).slice(0, 80)})(Buffer ${show(text)})`, validate(Buffer.from(text)), verdict);
        check('errors is null exactly when valid', validate.errors === null, verdict);
        if (!verdict && validate.errors) check('errors has one error with its fields', Object.keys(validate.errors[0]), ['instancePath', 'schemaPath', 'keyword', 'params', 'message']);
    }
}
for (const schema of UNSUPPORTED) {
    const expected = schema === null || typeof schema !== 'object' ? 'TypeError' : 'Error';
    check(`compile(${show(schema)}) throws`, thrown(() => json.compile(schema)), expected);
}
{
    const validate = json.compile({ properties: { a: { properties: { b: { items: { maximum: 2 } } } } } });
    check('errors of a deep failure', validate('{"x":0,"a":{"b":[1,3]}}') || validate.errors, [{ instancePath: '/a/b/1', schemaPath: '#/properties/a/properties/b/items/maximum', keyword: 'maximum', params: { comparison: '<=', limit: 2 }, message: 'must be <= 2' }]);
    check('errors are reset when valid', validate('{}') && validate.errors, null);
    check('errors of a text that is not JSON', validate('{') || validate.errors[0].keyword, 'json');
    const missing = json.compile({ required: ['a/b'] });
    check('errors of required', missing('{}') || missing.errors[0], { instancePath: '', schemaPath: '#/required', keyword: 'required', params: { missingProperty: 'a/b' }, message: "must have required property 'a/b'" });
    check('a validator is named validate and takes one argument', [validate.name, validate.length], ['validate', 1]);
    check('a validator is not a constructor', thrown(() => new validate('1')), 'TypeError');
    check('validator(1) throws', thrown(() => validate(1)), 'TypeError');
    check('compile() of a cyclic object throws', thrown(() => { const s = {}; s.not = s; json.compile(s); }), 'TypeError');
    check('the error of an unsupported keyword', (() => { try { json.compile({ properties: { a: { $anchor: 'x' } } }); } catch (e) { return e.message; } })(), 'schema at #/properties/a has the keyword "$anchor", which is not supported');
    /* hostile: deep values, and a schema as deep */
    const deep = json.compile({ $defs: { a: { items: { $ref: '#/$defs/a' } } }, $ref: '#/$defs/a' });
    check('a deep array by a recursive schema', deep('['.repeat(500) + ']'.repeat(500)), true);
    check('too deep for a recursive schema', deep('['.repeat(20000) + ']'.repeat(20000)) || deep.errors[0].keyword, 'maxDepth');
    check('deep, where the schema does not look', json.compile({ type: 'array' })('['.repeat(20000) + ']'.repeat(20000)), true);
    /* each level validates what is inside it twice: 2^40 steps */
    const exponential = json.compile({ $defs: { a: { anyOf: [{ items: { $ref: '#/$defs/a' }, minItems: 2 }, { items: { $ref: '#/$defs/a' } }] } }, $ref: '#/$defs/a' });
    check('a schema that takes exponential time ends', exponential('['.repeat(40) + '0' + ']'.repeat(40)) || exponential.errors[0].keyword, 'maxSteps');
}

/* ---------- the errors of compile ---------- */

/* [schema, text, the error, the errors with allErrors], as Ajv gives them: an error as [instancePath, schemaPath, params, message], with the name
 * that propertyNames refused as a fifth where it is one of its schema */
const ERRORS = [
    [{ properties: { a: { pattern: '^b' }, 10: { type: 'string', minLength: 2, format: 'date' }, 9: { enum: [1] } }, required: ['z'] }, '{"a":"c","10":"x","9":2}',
        ['', '#/required', { missingProperty: 'z' }, "must have required property 'z'"], [
            ['', '#/required', { missingProperty: 'z' }, "must have required property 'z'"], ['/9', '#/properties/9/enum', { allowedValues: [1] }, 'must be equal to one of the allowed values'],
            ['/10', '#/properties/10/minLength', { limit: 2 }, 'must NOT have fewer than 2 characters'], ['/10', '#/properties/10/format', { format: 'date' }, 'must match format "date"'],
            ['/a', '#/properties/a/pattern', { pattern: '^b' }, 'must match pattern "^b"']]],
    [{ type: ['string', 'null'] }, '1', ['', '#/type', { type: ['string', 'null'] }, 'must be string,null'], [['', '#/type', { type: ['string', 'null'] }, 'must be string,null']]],
    [{ contains: { type: 'string' }, minContains: 2, uniqueItems: true, items: { type: 'number' } }, '[1,"a",1]', ['/1', '#/items/type', { type: 'number' }, 'must be number'], [
        ['/1', '#/items/type', { type: 'number' }, 'must be number'], ['/0', '#/contains/type', { type: 'string' }, 'must be string'], ['/2', '#/contains/type', { type: 'string' }, 'must be string'],
        ['', '#/contains', { minContains: 2 }, 'must contain at least 2 valid item(s)'], ['', '#/uniqueItems', { i: 0, j: 2 }, 'must NOT have duplicate items (items ## 2 and 0 are identical)']]],
    [{ contains: { const: 1 }, maxContains: 1 }, '[1,1]', ['', '#/contains', { minContains: 1, maxContains: 1 }, 'must contain at least 1 and no more than 1 valid item(s)'],
        [['', '#/contains', { minContains: 1, maxContains: 1 }, 'must contain at least 1 and no more than 1 valid item(s)']]],
    [{ patternProperties: { '^a/~é': { maximum: 1 } }, propertyNames: { maxLength: 4, pattern: '^a' } }, '{"a/~éx":2,"b":1}', ['', '#/propertyNames', { propertyName: 'a/~éx' }, 'property name must be valid'], [
        ['', '#/propertyNames/maxLength', { limit: 4 }, 'must NOT have more than 4 characters', 'a/~éx'], ['', '#/propertyNames', { propertyName: 'a/~éx' }, 'property name must be valid'],
        ['', '#/propertyNames/pattern', { pattern: '^a' }, 'must match pattern "^a"', 'b'], ['', '#/propertyNames', { propertyName: 'b' }, 'property name must be valid'],
        ['/a~1~0éx', '#/patternProperties/%5Ea~1~0%C3%A9/maximum', { comparison: '<=', limit: 1 }, 'must be <= 1']]],
    [{ dependentRequired: { a: ['b', 'c'], d: ['e'] }, dependentSchemas: { 'a/b': { minProperties: 5 } } }, '{"a":1,"d":1,"a/b":1}',
        ['', '#/dependentRequired', { property: 'a', missingProperty: 'b', depsCount: 2, deps: 'b, c' }, 'must have properties b, c when property a is present'], [
            ['', '#/dependentRequired', { property: 'a', missingProperty: 'b', depsCount: 2, deps: 'b, c' }, 'must have properties b, c when property a is present'],
            ['', '#/dependentRequired', { property: 'a', missingProperty: 'c', depsCount: 2, deps: 'b, c' }, 'must have properties b, c when property a is present'],
            ['', '#/dependentRequired', { property: 'd', missingProperty: 'e', depsCount: 1, deps: 'e' }, 'must have property e when property d is present'],
            ['', '#/dependentSchemas/a~1b/minProperties', { limit: 5 }, 'must NOT have fewer than 5 properties']]],
    [{ properties: { a: true }, unevaluatedProperties: false }, '{"a":1,"b":1,"c":1}', ['', '#/unevaluatedProperties', { unevaluatedProperty: 'b' }, 'must NOT have unevaluated properties'], [
        ['', '#/unevaluatedProperties', { unevaluatedProperty: 'b' }, 'must NOT have unevaluated properties'], ['', '#/unevaluatedProperties', { unevaluatedProperty: 'c' }, 'must NOT have unevaluated properties']]],
    [{ prefixItems: [true], unevaluatedItems: false }, '[1,2,3]', ['', '#/unevaluatedItems', { limit: 1 }, 'must NOT have more than 1 items'], [['', '#/unevaluatedItems', { limit: 1 }, 'must NOT have more than 1 items']]],
    [{ anyOf: [{ type: 'string' }, { minimum: 5, multipleOf: 2 }], oneOf: [{ minimum: 0 }, { maximum: 9 }, true], not: { const: 3 } }, '3', ['', '#/not', {}, 'must NOT be valid'], [
        ['', '#/not', {}, 'must NOT be valid'], ['', '#/anyOf/0/type', { type: 'string' }, 'must be string'], ['', '#/anyOf/1/minimum', { comparison: '>=', limit: 5 }, 'must be >= 5'],
        ['', '#/anyOf/1/multipleOf', { multipleOf: 2 }, 'must be multiple of 2'], ['', '#/anyOf', {}, 'must match a schema in anyOf'], ['', '#/oneOf', { passingSchemas: [0, 1] }, 'must match exactly one schema in oneOf']]],
    [{ anyOf: [{ type: 'string' }, { minimum: 5, multipleOf: 2 }] }, '3', ['', '#/anyOf', {}, 'must match a schema in anyOf'], [
        ['', '#/anyOf/0/type', { type: 'string' }, 'must be string'], ['', '#/anyOf/1/minimum', { comparison: '>=', limit: 5 }, 'must be >= 5'],
        ['', '#/anyOf/1/multipleOf', { multipleOf: 2 }, 'must be multiple of 2'], ['', '#/anyOf', {}, 'must match a schema in anyOf']]],
    [{ if: { type: 'number' }, then: { minimum: 5, maximum: 1 }, else: false }, '3', ['', '#/then/maximum', { comparison: '<=', limit: 1 }, 'must be <= 1'], [
        ['', '#/then/maximum', { comparison: '<=', limit: 1 }, 'must be <= 1'], ['', '#/then/minimum', { comparison: '>=', limit: 5 }, 'must be >= 5'], ['', '#/if', { failingKeyword: 'then' }, 'must match "then" schema']]],
    [{ if: { type: 'number' }, then: { minimum: 5 }, else: false }, 'null', ['', '#/else/false schema', {}, 'boolean schema is false'],
        [['', '#/else/false schema', {}, 'boolean schema is false'], ['', '#/if', { failingKeyword: 'else' }, 'must match "else" schema']]],
    /* the paths of a schema start at its $ref, and at # where it has a $ref inside */
    [{ $defs: { a: { type: 'integer', minimum: 5 }, b: { items: { $ref: '#/$defs/a' }, maxItems: 1 } }, properties: { x: { $ref: '#/$defs/a' }, y: { $ref: '#/$defs/b' } } }, '{"x":1,"y":[2.5,"3"]}',
        ['/x', '#/$defs/a/minimum', { comparison: '>=', limit: 5 }, 'must be >= 5'], [
            ['/x', '#/$defs/a/minimum', { comparison: '>=', limit: 5 }, 'must be >= 5'], ['/y', '#/maxItems', { limit: 1 }, 'must NOT have more than 1 items'], ['/y/0', '#/$defs/a/type', { type: 'integer' }, 'must be integer'],
            ['/y/0', '#/$defs/a/minimum', { comparison: '>=', limit: 5 }, 'must be >= 5'], ['/y/1', '#/$defs/a/type', { type: 'integer' }, 'must be integer']]],
    /* a $comment beside a $ref keeps the definition a function of its own in Ajv, which then gives the error of the if */
    [{ $defs: { a: { $comment: 'x', $ref: '#/$defs/b' }, b: { type: 'number' } }, if: {}, then: { properties: { c: { $ref: '#/$defs/a' } } } }, '{"c":"d"}', ['', '#/if', { failingKeyword: 'then' }, 'must match "then" schema'],
        [['/c', '#/$defs/b/type', { type: 'number' }, 'must be number'], ['', '#/if', { failingKeyword: 'then' }, 'must match "then" schema']]],
    /* a definition that is only a $ref is passed, and the paths start at the last $ref, but where that is a URI alone */
    [{ $defs: { a: { $ref: 'http://x/0' }, b: { $id: 'http://x/0', type: 'number' } }, $ref: '#/$defs/a' }, '"x"', ['', 'http://x/0/type', { type: 'number' }, 'must be number'],
        [['', 'http://x/0/type', { type: 'number' }, 'must be number']]],
    [{ $defs: { a: { $ref: 'http://x/0' }, b: { $id: 'http://x/0', type: 'number' } }, if: {}, then: { $ref: '#/$defs/a' } }, '"x"', ['', '#/if', { failingKeyword: 'then' }, 'must match "then" schema'],
        [['', 'http://x/0/type', { type: 'number' }, 'must be number'], ['', '#/if', { failingKeyword: 'then' }, 'must match "then" schema']]],
    [{ minItems: 3, maxItems: 1 }, '[1,2,3]', ['', '#/maxItems', { limit: 1 }, 'must NOT have more than 1 items'], [['', '#/maxItems', { limit: 1 }, 'must NOT have more than 1 items']]],
    [{ minItems: 3, maxItems: 1 }, '[1,2]', ['', '#/maxItems', { limit: 1 }, 'must NOT have more than 1 items'],
        [['', '#/maxItems', { limit: 1 }, 'must NOT have more than 1 items'], ['', '#/minItems', { limit: 3 }, 'must NOT have fewer than 3 items']]],
    [{ prefixItems: [true], items: false }, '[1,2,3]', ['', '#/items', { limit: 1 }, 'must NOT have more than 1 items'], [['', '#/items', { limit: 1 }, 'must NOT have more than 1 items']]],
    [{ items: false, type: 'array' }, '[1,2]', ['/0', '#/items/false schema', {}, 'boolean schema is false'], [['/0', '#/items/false schema', {}, 'boolean schema is false'], ['/1', '#/items/false schema', {}, 'boolean schema is false']]],
];
const asError = ([instancePath, schemaPath, params, message, propertyName]) =>
    Object.assign({ instancePath, schemaPath, keyword: /[^/]*$/.exec(schemaPath)[0], params, message }, propertyName === undefined ? {} : { propertyName });
for (const { compile } of implementations) {
    for (const [schema, text, first, all] of ERRORS) {
        const validate = compile(schema), validateAll = compile(schema, { allErrors: true });
        check(`the error of compile(${show(schema)})(${text})`, [validate(text), validate.errors], [false, [asError(first)]]);
        check(`all errors of compile(${show(schema)})(${text})`, [validateAll(text), validateAll.errors], [false, all.map(asError)]);
    }
    for (const [schema, ...cases] of SCHEMAS) {
        const validate = compile(schema), validateAll = compile(schema, { allErrors: true });
        for (const [text, verdict] of cases) check(`compile(${show(schema).slice(0, 80)})(${show(text)}), all errors or one`, [validate(text), validateAll(text), validateAll.errors === null], [verdict, verdict, verdict]);
    }
    for (const options of [1, 'x', true, Symbol('x')]) check(`compile(schema, ${typeof options}) throws`, thrown(() => compile({}, options)), 'TypeError');
    for (const options of [undefined, null, {}, { allErrors: false }, { formats: undefined }, { formats: {} }]) check(`compile(schema, ${show(options)})`, compile({ items: false }, options)('[1]'), false);
    for (const formats of [{ a: 'x' }, { a: /x/ }, { a: () => true }, { a: false }]) check(`compile() with the format ${typeof formats.a} throws`, thrown(() => compile({}, { formats })), 'TypeError');
    const named = compile({ items: { format: 'email' }, prefixItems: [{ format: 'phone' }, { format: 'int32' }] }, { formats: { phone: true, email: true, int32: true } });
    check('a format that is named is not checked', [named('["x",1.5,"y"]'), named('[1,2,3]')], [true, true]);
    check('a format beside a pattern need not be known', [compile({ format: 'phone', pattern: '^\\+' })('"+1"'), compile({ format: 'phone', allOf: [{ pattern: '^\\+' }, { minLength: 9 }] })('"+1"')], [true, false]);
    check('the error of an unknown format', (() => { try { compile({ items: { format: 'phone' } }); } catch (e) { return e.message; } })(), 'schema at #/items/format is "phone", a format that is not known: name it in the option formats, or give its pattern');
    check('the error of a pattern that is none', (() => { try { compile({ items: { pattern: '(' } }); } catch (e) { return /^schema at #\/items\/pattern must be a regular expression: ./.test(e.message); } })(), true);
    const validate = compile({ items: { enum: [{ a: 1 }] } });
    validate('[1]');
    validate.errors[0].params.allowedValues[0].a = 2;
    check('an error that is written to changes nothing', validate('[{"a":2}]') || validate.errors[0].params, { allowedValues: [{ a: 1 }] });

    /* hostile: what could take a time that its length does not bound */
    const unique = compile({ uniqueItems: true }), many = Array.from({ length: 100000 }, (_, k) => k);
    check('uniqueItems of many numbers', [unique(JSON.stringify(many)), unique(JSON.stringify([...many, 5]))], [true, false]);
    check('the items that uniqueItems names', unique.errors, [asError(['', '#/uniqueItems', { i: 100000, j: 5 }, 'must NOT have duplicate items (items ## 5 and 100000 are identical)'])]);
    check('uniqueItems of many objects', unique(JSON.stringify(many.map((k) => ({ k, same: { x: [1, 2] } })))), true);
    check('uniqueItems of many long strings that are the same but for the end', unique(JSON.stringify(many.slice(0, 2000).map((k) => 'x'.repeat(1000) + k))), true);
    check('uniqueItems of deep items ends', unique(`[${'['.repeat(20000)}${']'.repeat(20000)},${'['.repeat(20000)}${']'.repeat(20000)}]`) || unique.errors[0].keyword, 'maxDepth');
    /* a text has some errors for each of its bytes at most */
    const all = compile({ items: { allOf: Array(9).fill({ type: 'string' }) } }, { allErrors: true, maxErrors: Infinity }), ones = JSON.stringify(Array(100000).fill(1));
    check('all errors of a long text end', [all(ones), all.errors.length < ones.length * 2, all.errors.at(-1).keyword], [false, true, 'maxSteps']);
    const capped = compile({ items: { allOf: Array(9).fill({ type: 'string' }) } }, { allErrors: true });
    check('allErrors of a long text keeps 1000 errors', [capped(ones), capped.errors.length, capped.errors.at(-1).keyword], [false, 1000, 'type']);
    /* each level asks the one inside it twice what it looks at: 2^40 steps */
    const $defs = { 0: { properties: { a: true } } };
    for (let k = 1; k <= 40; k++) $defs[k] = { anyOf: [{ $ref: `#/$defs/${k - 1}` }, { allOf: [{ $ref: `#/$defs/${k - 1}` }] }] };
    const asked = compile({ $defs, $ref: '#/$defs/40', unevaluatedProperties: false });
    check('unevaluatedProperties over schemas that double ends', asked('{"b":1}') || asked.errors[0].keyword, 'maxSteps');
    /* allErrors keeps maxErrors errors (1000 by default); then the rest is validated for the verdict alone */
    const strings = JSON.stringify(Array(5000).fill('x')), numbers = { items: { type: 'number' } };
    const counts = [undefined, 10, Infinity].map((maxErrors) => { const v = compile(numbers, { allErrors: true, maxErrors }); v(strings); return v.errors.length; });
    check('allErrors keeps 1000 errors, or maxErrors', counts, [1000, 10, 5000]);
    const either = compile({ anyOf: [numbers, { items: { type: 'string' } }] }, { allErrors: true, maxErrors: 10 });
    check('past maxErrors in a branch that need not hold, the verdict is that of Ajv', either(strings), true);
    check('maxErrors is a whole number from 1 on', [0, 1.5, -1, '5', NaN].map((maxErrors) => thrown(() => compile(numbers, { maxErrors }))), Array(5).fill('RangeError'));
}

/* A pattern that a RegExp takes exponential time on, where a value is validated in JavaScript: under Node.js by the
 * automaton of the addon */
if (!isBun) {
    const nested = internal.validatorOf({ type: 'string', pattern: '^([a-z]+)+$' });
    const started = Date.now(), errors = nested.inValue('a'.repeat(40) + '!', 43);
    check('a pattern that backtracks takes no time in a value', [errors && errors[0].keyword, Date.now() - started < 1000], ['pattern', true]);
    check('and passes what it takes', [nested.inValue('abc', 5), nested.inValue('ab1', 5)[0].keyword], [null, 'pattern']);
}

/* ---------- what compile() and a validation take ---------- */

/* not of an addon built with sanitizers, which takes many times as much */
if (!process.env.JSON_ADDON) {
    const { status, stdout, stderr } = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'json-growth.js')], { encoding: 'utf8' });
    console.log(stdout.trim());
    check(() => `tests/json-growth.js\n${stderr}`, status, 0);
}

/* ---------- a seeded random set ---------- */

const KEYS = ['a', 'b', 'c', 'id', 'é', '😀', '', 'a/b', 'm~n', '__proto__', 'toString', '0', '10', 'k\u0000'];
const STRINGS = ['', 'x', 'é', '😀', '\ud800', '\udc00', '"', '\\', '/', '\n', '\u0001', ' ', 'abc def', 'ab'.repeat(40)];
const NUMBERS = ['0', '-0', '1', '-1', '0.5', '1e3', '1E-3', '-2.5e+2', '1.0', '123456789012345678901234567890', '1e400', '5e-324', '0.1', '9007199254740993', '3.14159'];
const SPACE = ['', '', '', ' ', '\n', '\t', '\r\n  '];
function quote(string) {
    /* JSON.stringify, with some characters escaped that need not be */
    return JSON.stringify(string).replace(/[é\/]/g, (c) => (random() < 0.5 ? c : c === '/' ? '\\/' : '\\u00' + c.charCodeAt(0).toString(16)));
}
/* a JSON text of random values, duplicate keys and spacing included */
function text(depth = 0) {
    const s = () => pick(SPACE);
    const r = random();
    if (depth > 4 || r < 0.35) return pick([() => pick(NUMBERS), () => quote(pick(STRINGS)), () => pick(['true', 'false', 'null'])])();
    if (r < 0.65) return '[' + s() + Array.from({ length: int(5) }, () => text(depth + 1)).join(s() + ',' + s()) + s() + ']';
    return '{' + s() + Array.from({ length: int(5) }, () => quote(pick(KEYS)) + s() + ':' + s() + text(depth + 1)).join(',' + s()) + s() + '}';
}
const GARBAGE = ['', ',', ':', '[', ']', '{', '}', '"', '\\', 'x', '0', '-', '.', 'e', ' ', '\u0000', 'ÿ', '\ud800', 't', 'n'];
function mutate(t) {
    const at = int(t.length + 1);
    switch (int(3)) {
        case 0: return t.slice(0, at) + t.slice(at + 1);
        case 1: return t.slice(0, at) + pick(GARBAGE) + t.slice(at);
        default: return t.slice(0, at) + pick(GARBAGE) + t.slice(at + 1);
    }
}
/* the pointers of a value, and some that point to nothing */
function pointersOf(value, prefix = '', out = []) {
    out.push(prefix);
    if (typeof value === 'object' && value !== null) {
        for (const key of Object.keys(value)) pointersOf(value[key], prefix + '/' + key.replace(/~/g, '~0').replace(/\//g, '~1'), out);
    }
    return out;
}

/* [strings that are valid, strings that are not] for each format, near its edges */
const FORMATS = {
    'date-time': [['2026-12-16T03:12:45.123Z', '2024-02-29t23:59:60z', '2026-01-31 00:00:00+05:30', '1990-12-31T15:59:60-08:00', '2026-06-30T23:59:59.99999999999999999+0000', '0000-02-29T00:00:00-23', '2026-12-16\u00a023:59:60Z', '2000-02-29T12:30:00+14:00'],
        ['1900-02-29T12:30:00Z', '2026-12-16T03:12:45', '2026-12-16T03:12Z', '2026-12-16', '2026-12-16T24:00:00Z', '2026-13-16T03:12:45Z', '2026-12-16T03:12:45.Z', '2026-12-16T03:12:45+24:00', '2026-12-16T03:12:60Z', '2026-12-16TT3:12:45Z', ' 2026-12-16T03:12:45Z', '2026-12-16T03:12:45Z\n']],
    date: [['2026-12-16', '2024-02-29', '2000-02-29', '2026-04-30', '0000-01-01', '2026-11-30'], ['2023-02-29', '1900-02-29', '2026-04-31', '2026-00-10', '2026-10-00', '2026-1-1', '12026-01-01', '٢٠٢٦-12-16']],
    time: [['03:12:45Z', '23:59:60Z', '23:59:60.5+00:00', '22:59:60-01:00', '00:59:60+01:00', '23:59:59.9999999999999999999Z', '23:99:60+00:40', '12:00:00+05'],
        ['24:00:00Z', '12:00:00+2400', '23:59:60.99999999999999999999Z', '12:00:00', '12:00:61Z', '12:60:00Z', '12:00:00+05:60', '12:00:00.Z']],
    duration: [['P1Y2M3DT4H5M6S', 'P1W', 'PT1S', 'P1Y', 'P1YT1M', 'P2M1D', 'PT1H1S', 'PT36H', 'P1Y1D'], ['PT', 'P', 'P1D1W', 'PT1.5S', 'P1S', 'p1d', '-P1D']],
    uri: [['https://example.com/a/b?c=d&e#f', 'http://user:pa%20ss@[2001:db8::1]:8080/x//y', 'urn:isbn:123', 'a:b', 'a:/b', 'a://', 'a:/[::1]/x', 'ftp://1.2.3.4:21/', 'http://[v1.a:b]/', 'mailto:a@b.c', 'http://[::ffff:1.2.3.04]', 'http://a:b/', 'a:/u@h:1/p', 'file:///etc'],
        ['a:', 'http://a/%zz', '//a', 'a b:c', '1a:b', 'http://a/é', 'http://a/"', 'http://[::1']],
    'uri-reference': [['/a/b?c#d', '#frag', '', '?q', '//host/x', 'a/b', '../x', 'http://a"b/', 'a:b', 'http://us"er@h/', '/"x"', 'a%20b', '//[::1]:1'], ['a b', '%2', '/é', '#a#b']],
    'uri-template': [['http://example.com/~{username}/', '/a{?x,y*}{#z:3}', '{+path}/here', '{a:9999}', '{a%20b}', '{;x}', 'é'], ['{a', 'a}', '{a:10000}', '%zz', '{}', '{a,}', 'é{é}', 'a b']],
    email: [['someone@example.com', 'a.b+c@x-y.co', 'A@B.C', "o'neil@x.io"], ['a..b@c.d', '.a@b.c', 'a@b', 'a@-b.c', 'a@b-.c', 'a@b.c.', 'é@b.c', '"a b"@c.d', 'a@b@c.d']],
    hostname: [['example.com', 'a', 'a.', 'x'.repeat(63) + '.com', 'a.'.repeat(126) + 'a', 'a.'.repeat(127), 'xn--p1ai', '1.2.3.4'], ['-a.b', 'a-.b', 'a..b', 'x'.repeat(64), 'a.'.repeat(127) + 'a', 'a_b.c', '']],
    ipv4: [['1.2.3.4', '255.255.255.255', '0.0.0.0', '192.168.1.1'], ['256.1.1.1', '01.2.3.4', '1.2.3', '1.2.3.4.5', '1.2.3.4\n']],
    ipv6: [['::', '::1', '1::', '2001:db8::1', '1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7::', '::2:3:4:5:6:7:8', '1:2:3:4:5:6:1.2.3.4', '::ffff:1.2.3.4', '1:2:3:4:5::1.2.3.4', 'ABCD::ef01', '::1:2:3:4:5:1.2.3.4'],
        ['1::2::3', '1:2:3:4:5:6:7', 'fe80::1%eth0', '::1.2.3.04', '1:2:3:4:5:6::1.2.3.4', '12345::', '1:::2', ':1', '1:', '::1:2:3:4:5:6:1.2.3.4', '1::2:3:4:5:6:7:8']],
    uuid: [['123e4567-e89b-12d3-a456-426614174000', 'urn:uuid:123e4567-e89b-12d3-a456-426614174000', 'URN:UUID:123E4567-E89B-12D3-A456-426614174000'], ['123e4567e89b12d3a456426614174000', '{123e4567-e89b-12d3-a456-426614174000}', '123e4567-e89b-12d3-a456-42661417400g']],
    'json-pointer': [['', '/a/b', '/a~1b/~0', '/', '//'], ['/~2', 'a', '/~']],
    byte: [['aGVsbG8=', 'aGVsbA==', 'aGVs', '', '\n', 'a\naGVs', 'aGVs\r', 'a\u2028', '+/+/'], ['a', 'a b', 'aGVsbG8', '====']],
    regex: [['a+', '\\d', '\\Z', 'a\\\\Z', '\\p{L}', '(?<a>b)', '', '(?=a)*'], ['(', '[a', 'a\\Z', '(?<a', 'a{2,1}']],
    password: [['', 'x'], []], binary: [['\u0000'], []],
};
/* patterns: of Zod, of OpenAPI documents, and with what only the engine can tell */
const PATTERNS = ['^[a-zA-Z0-9_-]+$', '^\\d{5}(-\\d{4})?$', '^[a-z0-9]+(?:-[a-z0-9]+)*$', '^usr_.*', '.*\\.json$', '^[^A-Z]*$', '^x-', 'a', '^.$', '[^a-z]', '^(?=.*é)[^/]{1,5}$', '^(?!a)', '(a|b)*c$', '\\S+\\s\\S+', '^[\\s\\S]{0,3}$',
    '^$|[0-9]', '^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$', '^(?:[0-9a-zA-Z+/]{4})*(?:(?:[0-9a-zA-Z+/]{2}==)|(?:[0-9a-zA-Z+/]{3}=))?$', '^\\p{L}+$', '(.)\\1', '\\bb', '^(?:(?<!x)y|[é-😀])+$'];
/* schemas of the subset, and texts that may or may not fit them. Those of $defs are referred to by name */
let names = [];
function schema(depth = 0) {
    if (names.length && random() < 0.1) return { $ref: '#/$defs/' + pick(names), ...(random() < 0.2 ? schema(4) : {}) };
    if (depth > 3 || random() < 0.15) return random() < 0.8 ? {} : random() < 0.5;
    if (random() < 0.08) return unevaluated(depth + 1);
    const s = {};
    const add = (keyword, value) => (s[keyword] = value);
    if (random() < 0.5) add('type', random() < 0.7 ? pick(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']) : ['string', pick(['number', 'null', 'array'])]);
    if (random() < 0.4) {
        add('properties', Object.fromEntries(Array.from({ length: 1 + int(3) }, () => [pick(KEYS), schema(depth + 1)])));
        if (random() < 0.5) add('required', [...new Set(Array.from({ length: 1 + int(2) }, () => pick(KEYS)))]);
    }
    if (random() < 0.25) add('additionalProperties', random() < 0.5 ? false : ofEach(depth + 1));
    if (random() < 0.1) add('propertyNames', { maxLength: 1 + int(3) });
    if (random() < 0.1) add(pick(['minProperties', 'maxProperties']), int(3));
    if (random() < 0.3) add('items', ofEach(depth + 1));
    if (random() < 0.1) add('prefixItems', [schema(depth + 1), schema(depth + 1)]);
    if (random() < 0.15) add(pick(['minItems', 'maxItems']), int(4));
    if (random() < 0.2) add(pick(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']), pick([0, 1, -1, 0.5, 1e3]));
    if (random() < 0.1) add('multipleOf', pick([0.5, 2, 3, 0.1, 0.01]));
    if (random() < 0.15) add(pick(['minLength', 'maxLength']), int(4));
    if (random() < 0.1) add('enum', [JSON.parse(pick(NUMBERS.slice(0, 7))), pick(STRINGS), null, [1]]);
    if (random() < 0.05) add('const', pick([1, 'x', null, { a: 1 }]));
    if (random() < 0.1) add(pick(['anyOf', 'oneOf', 'allOf']), [schema(depth + 1), schema(depth + 1)]);
    if (random() < 0.05) add('not', schema(depth + 1));
    if (random() < 0.05) Object.assign(s, { if: schema(depth + 1), then: schema(depth + 1), else: schema(depth + 1) });
    if (random() < 0.12) add('pattern', pick(PATTERNS));
    if (random() < 0.12) add('format', pick(Object.keys(FORMATS).concat('int32', 'int64', 'double')));
    if (random() < 0.12) add('uniqueItems', random() < 0.9);
    if (random() < 0.12) {
        add('contains', ofEach(depth + 1));
        if (random() < 0.4) add('minContains', int(3));
        if (random() < 0.4) add('maxContains', (s.minContains || 1) + int(3));
    }
    if (random() < 0.1) add('patternProperties', Object.fromEntries(Array.from({ length: 1 + int(2) }, () => [pick(PATTERNS), ofEach(depth + 1)])));
    if (random() < 0.05) add('propertyNames', schema(depth + 1));
    if (random() < 0.06) add('dependentRequired', Object.fromEntries(Array.from({ length: 1 + int(2) }, () => [pick(KEYS), [...new Set([pick(KEYS), pick(KEYS)])].slice(int(2))])));
    if (random() < 0.06) add('dependentSchemas', Object.fromEntries(Array.from({ length: 1 + int(2) }, () => [pick(KEYS), schema(depth + 1)])));
    if (s.type && random() < 0.1) add('nullable', random() < 0.9 || [s.type].flat().includes('null'));
    /* the order of the keywords does not count */
    return besideContains(random() < 0.5 ? s : Object.fromEntries(Object.entries(s).reverse()));
}
/* The schema of any number of items or members. Ajv 8.20 keeps from one to the next what an anyOf, oneOf or if evaluated */
let each = 0;
function ofEach(depth) {
    each++;
    const s = schema(depth);
    each--;
    return s;
}
/* Ajv 8.20 passes over a contains where prefixItems has had nothing to check in the array */
const besideContains = (s) => (s.contains !== undefined && s.prefixItems ? { ...s, prefixItems: [{ type: pick(['string', 'number']) }, ...s.prefixItems.slice(1)] } : s);
/* With unevaluatedProperties or unevaluatedItems, in the shapes that Ajv 8.20 gets right: beside dependentSchemas, or a
 * then or else, it forgets what allOf has evaluated where they do not apply, it counts what a schema that does not apply
 * holds in an anyOf of its own, and it takes any array where no schema of an anyOf applies and there is no prefixItems */
function unevaluated(depth) {
    const ofObject = random() < 0.6, name = ofObject ? 'unevaluatedProperties' : 'unevaluatedItems', some = (f) => Array.from({ length: 1 + int(2) }, f);
    const part = () => (ofObject ? { properties: Object.fromEntries(some(() => [pick(KEYS), schema(depth + 1)])), ...(random() < 0.4 ? { required: [pick(KEYS)] } : {}) } : { prefixItems: some(() => schema(depth + 1)) });
    const s = part();
    if (!each && random() < 0.5) s[pick(['anyOf', 'oneOf'])] = some(part);
    if (random() < 0.3) s.allOf = some(part);
    else if (!each && random() < 0.5) Object.assign(s, { if: ofObject ? { required: [pick(KEYS)] } : { minItems: int(3) }, then: part(), else: part() });
    if (random() < 0.1) s.contains = ofEach(depth + 1);
    if (ofObject && random() < 0.2) s.patternProperties = { [pick(PATTERNS)]: ofEach(depth + 1) };
    if (random() < 0.05) s[ofObject ? 'additionalProperties' : 'items'] = ofEach(depth + 1);
    return { ...besideContains(s), [name]: random() < 0.6 ? false : pick([{ type: 'number' }, { type: ['string', 'null'] }, { minimum: 1, maxLength: 1 }, {}]) };
}
/* A schema of records, as those of bodies are: the same keys come again and again */
function records() {
    const fields = ['a', 'b', 'id', 'é', 'm~n', 'kind'], some = () => fields.filter(() => random() < 0.4), name = () => pick(fields);
    each++;
    const s = random() < 0.2 ? unevaluated(2) : { type: 'object', properties: Object.fromEntries(some().map((field) => [field, schema(2)])), required: some() };
    if (random() < 0.4) s.additionalProperties = random() < 0.5 ? false : schema(2);
    if (random() < 0.2) s[pick(['minProperties', 'maxProperties'])] = 1 + int(4);
    if (random() < 0.1) s.propertyNames = { maxLength: 2 };
    if (random() < 0.1) s.patternProperties = { [pick(PATTERNS)]: schema(2) };
    if (random() < 0.1) s.dependentRequired = { [name()]: [name()] };
    /* not beside unevaluatedProperties: see unevaluated() */
    if (random() < 0.1 && s.type) s.dependentSchemas = { [name()]: { properties: { [name()]: schema(2) }, required: some() } };
    each--;
    return random() < 0.6 ? { type: 'array', items: s } : s;
}
/* with a $defs at the root, whose schemas may refer to one another */
function rootSchema() {
    names = random() < 0.4 ? ['a', 'b', 'a~1b%20%C3%A9'].slice(int(3)) : [];
    const $defs = Object.fromEntries(names.map((name) => [decodeURIComponent(name).replace('~1', '/'), ofEach(1)])), s = random() < 0.4 ? records() : schema();
    return names.length && typeof s === 'object' ? { ...s, $defs } : s;
}

const CASES = Number(process.env.CASES || 3000);
const { collect, walk, load } = require('./json-schemas.js');
const Ajv2020 = load('ajv/dist/2020'), addFormats = load('ajv-formats');
/* its defaults, strictNumbers among them: Infinity is no number. Only its warnings about types are off */
const makeAjv = (options) => addFormats(new Ajv2020({ ownProperties: true, strictTypes: false, strictTuples: false, ...options }));
const ajv = Ajv2020 && addFormats ? makeAjv() : null;

/* ---------- formats and patterns ---------- */

const NEAR = {
    'date-time': '0123456789-:.TtZz+ \t  ', date: '0123456789-', time: '0123456789:.Zz+-', duration: 'PTYMDWHS0123', uri: "ab09:/?#[]@!$&'()*+,;=%._~-\"<é{", 'uri-reference': "ab09:/?#[]@!$&'()*+,;=%._~-\"<é{",
    'uri-template': 'ab0%{}+#./;?&=,!@|:*<"é1', email: "abA0@.-_+'\"é ", hostname: 'abZ09-._é', ipv4: '0123456789.', ipv6: '0123456789abcfF:.g%', uuid: '0123456789abcdefABCDEFg-urn:', 'json-pointer': 'ab/~01é',
    byte: 'abAZ09+/=\n\r  ', regex: 'ab()[]{}?*+\\Zz|^$1,<>=!-', password: 'ab', binary: 'ab',
};
const ODD = ['\n', '\r', ' ', ' ', ' ', '﻿', 'é', '😀', '\ud800', '\udc00', '\u0000', '　', '\u0085', '᠎', '￿', '\u{10ffff}', 'ſ', 'K'];
/* one of the strings with some characters taken out, put in or replaced, or the end of another */
function edit(strings, characters) {
    let s = [...pick(strings)];
    for (let n = random() < 0.15 ? 0 : 1 + int(random() < 0.7 ? 2 : 8); n > 0; n--) {
        const at = int(s.length + 1), c = random() < 0.95 ? pick(characters) : pick(ODD), r = random();
        if (r < 0.9) s.splice(at, r < 0.6 ? 1 : 0, ...(r < 0.3 ? [] : [c]));
        else s = s.slice(0, at).concat([...pick(strings)].slice(int(8)));
    }
    return s.join('');
}
let formatStrings = 0;
for (const [format, [valid, invalid]] of Object.entries(FORMATS)) {
    const validators = implementations.map(({ compile }) => compile({ format })), reference = ajv && ajv.compile({ format });
    const verdicts = (string) => validators.map((validate) => validate(JSON.stringify(string)));
    for (const string of valid) check(`format ${format}: ${show(string)}`, verdicts(string), validators.map(() => true));
    for (const string of invalid) check(`format ${format}: ${show(string)}`, verdicts(string), validators.map(() => false));
    for (let n = 0; n < CASES / 3; n++) {
        const string = edit([...valid, ...invalid], NEAR[format]), all = verdicts(string), expected = reference ? reference(string) : all[0];
        check(() => `format ${format}: ${show(string)}`, all, all.map(() => expected));
        formatStrings++;
    }
}
/* the formats of numbers: [a JSON text, its verdict]. A string passes them, and what is no number to Ajv */
const NUMBER_FORMATS = {
    int32: [['2147483647', true], ['2147483648', false], ['-2147483648', true], ['-2147483649', false], ['1.0', true], ['0.5', false], ['-0', true], ['1e400', true], ['"x"', true]],
    int64: [['9007199254740993', true], ['1e30', true], ['0.5', false], ['-1e300', true], ['"x"', true]],
    float: [['1e300', true], ['0.1', true]], double: [['5e-324', true], ['"x"', true]],
};
for (const [format, cases] of Object.entries(NUMBER_FORMATS)) {
    for (const [t, verdict] of cases) {
        for (const { compile } of implementations) check(`format ${format} of ${t}`, compile({ format })(t), verdict);
        if (ajv) check(`format ${format} of ${t}, Ajv`, ajv.compile({ format })(JSON.parse(t)), verdict);
    }
}

/* A string that a regular expression may match, made from its source: lookarounds and anchors are passed over */
function like(source) {
    const CLASSES = { d: '0359', w: 'aZ9_', s: ' \t', D: 'a-é', W: '-é ', S: 'a1é-' }, ESCAPES = { n: '\n', r: '\r', t: '\t', v: '\v', f: '\f', 0: '\0', b: '', B: '' };
    let at = 0;
    /* the next of the source, where the expression, a sticky one, matches it */
    const take = (expression) => {
        expression.lastIndex = at;
        const found = expression.exec(source);
        if (found) at = expression.lastIndex;
        return found;
    };
    const character = () => {
        const code = take(/\\x(..)|\\u(?:\{(\w+)\}|(\w{4}))/y);
        if (code) return String.fromCodePoint(parseInt(code[1] || code[2] || code[3], 16));
        if (take(/\\[pP]\{[^}]*\}|\\k<\w+>/y)) return pick(['a', 'É', '1', '😀', '-']);
        const [one, escaped] = take(/\\([^])|[^]/uy);
        return !escaped ? one : CLASSES[escaped] ? pick(CLASSES[escaped]) : ESCAPES[escaped] ?? escaped;
    };
    const set = () => {
        const not = take(/\^/y), choices = [];
        while (!take(/\]/y)) {
            choices.push(character());
            if (take(/-(?=[^\]])/y)) choices.push(character());
        }
        return not || !choices.length ? pick(['a', '0', ' ', 'é', '_']) : pick(choices);
    };
    const atom = () => {
        if (take(/\[/y)) return set();
        if (take(/\./y)) return pick(['a', '0', ' ', 'é', '😀']);
        if (take(/[\^$]/y)) return '';
        const group = take(/\((\?<?[=!])?(?:\?:|\?<\w+>)?/y);
        if (!group) return character();
        const inside = alternatives();
        take(/\)/y);
        return group[1] ? '' : inside;
    };
    const alternatives = () => {
        const options = [''];
        while (at < source.length && source[at] !== ')') {
            if (take(/\|/y)) {
                options.push('');
                continue;
            }
            const start = at, once = atom(), times = take(/(?:([*+?])|\{(\d+)(,?)(\d*)\})\??/y), end = at;
            let count = 1;
            if (times && times[1]) count = times[1] === '+' ? 1 + int(3) : int(times[1] === '?' ? 2 : 4);
            else if (times) count = +times[2] + (times[3] ? int(Math.min(times[4] === '' ? 3 : times[4] - times[2], 3) + 1) : 0);
            let all = count ? once : '';
            for (; count > 1; count--) {
                at = start;
                all += atom();
            }
            at = end;
            options.push(options.pop() + all);
        }
        return pick(options);
    };
    return alternatives();
}
/* a pattern made of what JSON Schemas and their edges have. A quantifier is in one other at most, and the strings are
 * short: the engine, which backtracks, takes a time that is exponential in both */
function pattern(depth = 0, repeats = 0) {
    const CHARACTERS = ['a', 'b', 'c', '1', '2', '-', 'é', '😀', '\\n', '\\x41', '\\u00e9', '\\u{1F600}', '\\ud83d\\ude00', '\\ud800', '\\cJ', '\\0', '\\/', '\\.', '\\*', '_', ' ', ',', ':', '"', '/'];
    const SETS = ['.', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '[^]', '[]', '[a-c]', '[^a-c]', '[abc1-3_-]', '[^\\s@]', '[\\d\\s-]', '[^\\W1]', '[\\u00e0-\\u00ff]', '[\\u{1F600}-\\u{1F64F}a]', '[\\ud800-\\udfff]', '[^\\ud800]', '[\\b\\]\\^a-]', '[^é😀]', '[^\\n\\r]'];
    const QUANTIFIERS = ['*', '+', '?', '{2}', '{0}', '{1,3}', '{2,}', '{0,2}', '{0,4}'];
    const atom = (repeats) => {
        const r = random();
        if (depth > 3 || r < 0.5) return pick(CHARACTERS);
        return r < 0.75 ? pick(SETS) : pick(['(', '(?:', '(?:', `(?<n${int(1e9)}>`]) + pattern(depth + 1, repeats) + ')';
    };
    const term = () => {
        if (random() < 0.08) return pick(['^', '$']);
        const quantifier = repeats > 1 || random() < 0.6 ? '' : pick(QUANTIFIERS) + (random() < 0.15 ? '?' : '');
        return atom(repeats + (quantifier ? 1 : 0)) + quantifier;
    };
    const all = Array.from({ length: random() < 0.75 ? 1 : 1 + int(3) }, () => Array.from({ length: int(5) }, term).join('')).join('|');
    if (depth) return all;
    const looks = random() < 0.15 ? Array.from({ length: 1 + int(2) }, () => pick(['(?=', '(?!']) + pattern(1) + ')').join('') : '';
    return (looks || random() < 0.5 ? '^' : '') + looks + all + (random() < 0.5 ? '$' : '');
}
/* What the engine says. Where a pattern ends in $ and may start anywhere V8 tries the last characters only, and takes
 * one of two units for half of it: /[^\/]$/u.test('a😀') is false. With something before in the pattern it does not */
function matcher(source) {
    const expression = new RegExp(source, 'u'), whole = new RegExp(`^[^]*?(?:${source})`, 'u');
    return (string) => expression.test(string) || (!isBun && /[\ud800-\udbff][\udc00-\udfff]/.test(string) && whole.test(string));
}
if (native) check('where V8 is wrong', json.compile({ pattern: '[^/]$' })('"a😀"'), true);
let patternStrings = 0;
for (let n = 0; n < CASES / 2; n++) {
    const source = n < PATTERNS.length ? PATTERNS[n] : pattern(), what = `pattern ${show(source)}`;
    let expected;
    try {
        expected = matcher(source);
    } catch {
        check(`${what} throws`, thrown(() => json.compile({ pattern: source })), 'Error');
        continue;
    }
    const validate = json.compile({ pattern: source }), letters = ['a', 'b', 'c', '1', '2', '-', 'é', 'à', '😀', 'A', '_', ' ', ',', ':', '"', '/', '.', '*', '@', '\b', ']', ...ODD];
    for (let k = 0; k < 25; k++) {
        const string = (random() < 0.5 ? like(source).slice(0, 24) : Array.from({ length: int(8) }, () => pick(random() < 0.7 ? letters.slice(0, 8) : letters)).join('')) + (random() < 0.1 ? pick(letters) : '');
        check(() => `${what} of ${show(string)}`, validate(JSON.stringify(string)), expected(string));
        patternStrings++;
    }
}
console.log(`${formatStrings} strings by format, ${patternStrings} by pattern`);

/* ---------- compile against Ajv: the verdict, the error, all errors ---------- */

/* The keywords of a schema with those of the schemas it applies to the same value, of anyOf, oneOf and if one way */
function flat(s, root, depth = 0) {
    if (typeof s !== 'object' || s === null || depth > 8) return {};
    const out = { ...s }, parts = [...(s.allOf || [])];
    for (const keyword of ['anyOf', 'oneOf']) if (s[keyword]) parts.push(pick(s[keyword]));
    if (s.if !== undefined) parts.push(...(random() < 0.5 ? [s.if, s.then] : [s.else]));
    if (s.$ref) parts.push(s.$ref[0] === '#' ? navigate(root, decodeURIComponent(s.$ref.slice(1))) : Object.values(root.$defs || {}).find((d) => d.$id === s.$ref));
    for (const part of parts.map((x) => flat(x, root, depth + 1))) {
        for (const keyword of Object.keys(part)) {
            if (keyword === 'properties') out.properties = { ...part.properties, ...out.properties };
            else if (keyword === 'required') out.required = [...(out.required || []), ...part.required];
            else if (out[keyword] === undefined) out[keyword] = part[keyword];
        }
    }
    return out;
}
/* the keywords that say which type a schema without one is about */
const ABOUT = {
    object: ['properties', 'required', 'additionalProperties', 'patternProperties', 'propertyNames', 'unevaluatedProperties', 'dependentRequired', 'dependentSchemas', 'minProperties', 'maxProperties'],
    array: ['items', 'prefixItems', 'contains', 'uniqueItems', 'unevaluatedItems', 'minItems', 'maxItems'], string: ['pattern', 'format', 'minLength', 'maxLength'],
    number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
};
/* A value that a schema takes, or nearly; with left at 0 a small one */
let left = 0;
function instance(schema, root) {
    const s = flat(schema, root), any = () => JSON.parse(text(3));
    if (--left < 0) return pick([null, 1, 'x', [], {}]);
    if (random() < 0.04) return any();
    if (s.const !== undefined && random() < 0.95) return s.const;
    if (s.enum && random() < 0.95) return pick(s.enum);
    if (s.nullable && random() < 0.1) return null;
    const types = s.type ? [s.type].flat() : Object.keys(ABOUT).filter((type) => ABOUT[type].some((keyword) => s[keyword] !== undefined));
    switch (types.length ? pick(types) : undefined) {
        case 'null': return null;
        case 'boolean': return random() < 0.5;
        case 'integer': case 'number': {
            const near = s.minimum ?? s.exclusiveMinimum ?? s.maximum ?? s.exclusiveMaximum ?? pick([0, 1, 100]), n = near + pick([0, 0, 1, -1, 2, 50, 0.5, 1e-9]) * (s.multipleOf || 1);
            return types.includes('integer') && random() < 0.9 ? Math.round(n) : n;
        }
        case 'string': {
            let string = s.pattern !== undefined ? like(s.pattern) : pick(FORMATS[s.format]?.[random() < 0.8 || !FORMATS[s.format][1].length ? 0 : 1] ?? STRINGS);
            if (string.length < s.minLength) string = string.padEnd(s.minLength, pick(['x', '0', 'é']));
            return string.length > s.maxLength && random() < 0.95 ? string.slice(0, s.maxLength) : string;
        }
        case 'array': {
            const length = (s.minItems || 0) + int(4);
            const items = Array.from({ length: random() < 0.9 ? Math.min(length, s.maxItems ?? 9) : length }, (_, k) => instance(s.prefixItems?.[k] ?? s.items ?? true, root));
            if (s.contains !== undefined) for (let n = int(3 + (s.minContains || 0)); n > 0; n--) items.splice(int(items.length + 1), 0, instance(s.contains, root));
            if (items.length && random() < (s.uniqueItems ? 0.4 : 0.05)) {
                /* one of them twice, if it is small: in a schema that refers to itself each level would double the value */
                const copy = JSON.stringify(pick(items));
                if (copy.length < 100) items.splice(int(items.length + 1), 0, JSON.parse(copy));
            }
            return items;
        }
        case 'object': {
            const members = [], required = new Set(s.required), properties = s.properties || {};
            for (const name of new Set([...Object.keys(properties), ...required])) {
                if (random() < (required.has(name) ? 0.97 : 0.5)) members.push([name, instance(properties[name] ?? true, root)]);
            }
            for (const [source, inner] of Object.entries(s.patternProperties || {})) if (random() < 0.7) members.push([like(source), instance(inner, root)]);
            for (const [name, names] of Object.entries(s.dependentRequired || {})) if (random() < 0.5) members.push(...[name, ...names].filter(() => random() < 0.9).map((n) => [n, any()]));
            for (const [name, inner] of Object.entries(s.dependentSchemas || {})) {
                if (random() < 0.5) continue;
                const value = instance(inner, root);
                members.push([name, any()], ...(typeof value === 'object' && !Array.isArray(value) ? Object.entries(value ?? {}) : []));
            }
            const more = [s.additionalProperties, s.unevaluatedProperties].find((x) => typeof x === 'object');
            for (let n = more ? int(4) : random() < 0.15 ? 1 : 0; n > 0; n--) {
                const name = s.propertyNames === undefined ? undefined : instance(s.propertyNames, root);
                members.push([typeof name === 'string' ? name : pick(KEYS), instance(more ?? true, root)]);
            }
            /* some in any order */
            return Object.fromEntries(random() < 0.7 ? members : members.map((member) => [random(), member]).sort((a, b) => a[0] - b[0]).map(([, member]) => member));
        }
        default: return any();
    }
}

if (ajv) {
    /* Ajv gives the errors of what anyOf, oneOf and propertyNames hold before their own: the last is where it stopped */
    const last = (validate) => (validate.errors ? [validate.errors.at(-1)] : null);
    let pairs = 0, valid = 0, errors = 0, threw = 0;
    const compile = (ajv, schema) => {
        /* what Ajv keeps for unevaluatedProperties and unevaluatedItems makes the code for patternProperties go on after
         * an error, and throw beside an anyOf: without them it is turned off */
        ajv.opts.unevaluated = /"unevaluated(?:Items|Properties)"/.test(JSON.stringify(schema));
        try {
            return ajv.compile(schema);
        } finally {
            ajv.removeSchema(schema);
        }
    };
    const compare = (schema, { one, all }, options, count) => {
        const [[validate, others], [validateAll, othersAll]] = [options, { ...options, allErrors: true }].map((o) => [json.compile(schema, o), internal.validatorOf(schema, o)]);
        /* where Ajv is wrong: its deep equality calls the valueOf and toString of a value, unevaluatedProperties looks names
         * up in an object that has those of any object, and a contains may pass an empty array after one that it passed */
        const keywords = JSON.stringify(schema), named = /"(?:const|enum|uniqueItems|unevaluatedProperties)"/.test(keywords), contains = keywords.includes('"contains"');
        /* With unevaluatedProperties or unevaluatedItems patternProperties goes on after an error: the first may be any in
         * its list, or where a later one has taken the place of the list, in that of all errors. And where something else
         * fails they may not see what was evaluated */
        const ofUnevaluated = ({ schemaPath }) => schemaPath.includes('/unevaluated'), goesOn = /"unevaluated/.test(keywords) && keywords.includes('"patternProperties"');
        const first = (errors) => (goesOn && errors && one.errors && [...one.errors, ...(all.errors || [])].some((e) => same(e, errors[0])) ? errors : last(one));
        const seen = (errors) => (all.errors && all.errors.some((e) => ['anyOf', 'oneOf', 'if'].includes(e.keyword)) ? errors && errors.filter((e) => !ofUnevaluated(e)) : errors);
        for (let n = 0; n < count; n++) {
            left = 300;
            /* with some characters escaped that need not be */
            const t = JSON.stringify(instance(schema, schema)).replace(/[é/]/g, (c) => (random() < 0.9 ? c : c === '/' ? '\\/' : '\\u00e9'));
            if ((named && /"(?:toString|__proto__)"/.test(t)) || (contains && t.includes('[]'))) continue;
            const value = JSON.parse(t), what = () => `${show(schema)} ${show(t)}`;
            let verdict;
            try {
                verdict = one(value);
                all(value);
            } catch {
                threw++;
                continue;
            }
            /* a schema that tries many ways at each level has it list each error as often: more than a text may have here */
            if (all.errors && all.errors.length > 2000) continue;
            check(() => `Ajv's error: ${what()}`, [validate(n % 2 ? t : Buffer.from(t)), validate.errors], [verdict, first(validate.errors)]);
            check(() => `all of Ajv's errors: ${what()}`, [validateAll(t), seen(validateAll.errors)], [verdict, seen(all.errors)]);
            checkParseOf(validate, others, t, what, 3);
            checkParseOf(validateAll, othersAll, t, what, 3);
            pairs++;
            if (verdict) valid++;
            else errors += all.errors?.length ?? 0;
        }
    };
    /* $ref to a schema that is only another, which is followed, unless a $comment makes it a function of Ajv's; into the
     * middle of other schemas; and by $id. [the schema, a value] */
    const $defs = { a0: { type: 'number' }, a1: { $comment: 'x', $ref: '#/$defs/a0' }, a2: { $comment: 'x', $ref: '#/$defs/a1' }, f: { $ref: '#/$defs/a0' }, n: { type: 'string', maxLength: 1 }, p: { $comment: 'x', $ref: '#/$defs/n' }, o: { properties: { y: { $ref: '#/$defs/a2' }, z: { type: 'string' } }, required: ['z'] } };
    for (const [schema, value] of [
        [{ $defs, if: {}, then: { properties: { x: { $ref: '#/$defs/a2' } } } }, { x: 'q' }],
        [{ $defs, if: {}, then: { properties: { x: { $ref: '#/$defs/a1' } } } }, { x: 'q' }],
        [{ $defs, if: {}, then: { properties: { x: { $ref: '#/$defs/f' } } } }, { x: 'q' }],
        [{ $defs, if: {}, then: { properties: { x: { $comment: 'x', $ref: '#/$defs/f' } } } }, { x: 'q' }],
        [{ $defs, if: {}, then: { $ref: '#/$defs/a2' } }, 'q'],
        [{ $defs, if: {}, then: { $ref: '#/$defs/f' } }, 'q'],
        [{ $defs, if: {}, then: { items: { $ref: '#/$defs/a2' } } }, ['q']],
        [{ $defs, if: {}, then: { additionalProperties: { $ref: '#/$defs/a2' } } }, { x: 'q' }],
        [{ $defs, if: {}, then: { prefixItems: [{ $ref: '#/$defs/a2' }], contains: { $ref: '#/$defs/a2' } } }, ['q']],
        [{ $defs, if: {}, then: { contains: { $ref: '#/$defs/a2' } } }, ['q']],
        [{ $defs, if: {}, then: { patternProperties: { '': { $ref: '#/$defs/a2' } } } }, { x: 'q' }],
        [{ $defs, if: {}, then: { allOf: [{ $ref: '#/$defs/a2' }] } }, 'q'],
        [{ $defs, if: {}, then: { dependentSchemas: { x: { $ref: '#/$defs/a2' } } } }, { x: 1 }],
        [{ $defs, if: {}, then: { properties: { x: { $ref: '#/$defs/o' } } } }, { x: { y: 'q', z: 'a' } }],
        [{ $defs, if: {}, then: { properties: { x: { $ref: '#/$defs/o' } } } }, { x: { y: 1 } }],
        [{ $defs, if: {}, then: { properties: { x: { properties: { y: { $ref: '#/$defs/a2' } } } } } }, { x: { y: 'q' } }],
        [{ $defs, propertyNames: { $ref: '#/$defs/p' } }, { xy: 1 }],
        [{ $defs, propertyNames: { $ref: '#/$defs/n' } }, { xy: 1 }],
        [{ $defs, propertyNames: { allOf: [{ $ref: '#/$defs/p' }] } }, { xy: 1 }],
        [{ $defs, propertyNames: { $comment: 'x', $ref: '#/$defs/n' } }, { xy: 1 }],
        [{ properties: { a: { type: 'object', properties: { b: { type: 'number' } } }, c: { $ref: '#/properties/a' }, d: { $ref: '#/properties/a/properties/b' } } }, { c: { b: 'x' }, d: 'y', a: { b: 'z' } }],
        [{ properties: { a: { type: 'object', properties: { b: { $ref: '#/properties/d' } } }, c: { $ref: '#/properties/a' }, d: { type: 'number' }, e: { $ref: '#/properties/a/properties/b' } } }, { c: { b: 'x' }, d: 'y', a: { b: 'z' }, e: 'w' }],
        [{ $defs: { t: { items: { $ref: '#/$defs/t' }, maxItems: 1 }, u: { $ref: '#/$defs/t/items' } }, allOf: [{ $ref: '#/$defs/u' }, { $ref: '#/$defs/t' }, { $ref: '#/$defs/t/items' }] }, [[1, 2]]],
        [{ properties: { a: { $ref: '#/$defs/x%20y' } }, $defs: { 'x y': { minimum: 3 } } }, { a: 1 }],
        [{ allOf: [{ minimum: 3 }, { $ref: '#/allOf/0' }, { $ref: '#/allOf/1' }] }, 1],
        [{ $id: 'http://x.y/r', $defs: { a: { $id: 'http://x.y/a', $defs: { b: { type: 'string' } }, properties: { p: { $ref: '#/$defs/b' } } }, b: { type: 'number' } }, properties: { q: { $ref: 'http://x.y/a' }, r: { $ref: '#/$defs/b' }, s: { $ref: 'http://x.y/a#/$defs/b' } } }, { q: { p: 1 }, r: 'x', s: 2 }],
        [{ $defs: { t: true, f: false }, properties: { a: { $ref: '#/$defs/f' }, b: { $ref: '#/$defs/t' } } }, { a: 1, b: 1 }],
        [{ $defs: { f: false, g: { $ref: '#/$defs/f' }, h: { $comment: 'x', $ref: '#/$defs/g' } }, properties: { a: { $ref: '#/$defs/h' } } }, { a: 1 }],
        /* those of the tables above; Ajv does not find an $id in dependentSchemas */
        ...[...SCHEMAS, ...ERRORS].filter(([schema]) => /"\$ref"|"(?:min|max)Items"/.test(JSON.stringify(schema)) && !schema.dependentSchemas).flatMap(([schema, ...cases]) => (Array.isArray(cases[0]) ? cases.map(([text]) => text) : [cases[0]]).map((text) => [schema, JSON.parse(text)])),
    ]) {
        for (const allErrors of [false, true]) {
            const reference = makeAjv({ allErrors }).compile(schema), validate = json.compile(schema, { allErrors }), t = JSON.stringify(value);
            const expected = [reference(value), allErrors ? reference.errors : last(reference)];
            check(`$ref: ${show(schema)} ${t}`, [validate(t), validate.errors], expected);
            check(`$ref, of the value: ${show(schema)} ${t}`, [expected[0], internal.validatorOf(schema, { allErrors }).inValue(value, t.length)], expected);
        }
    }
    /* a $ref by a JSON Pointer or a URI, among names that are keywords elsewhere and an $id here and there. Not
     * the names enum and properties, at which Ajv takes no $id when a JSON Pointer goes through them */
    const NAMES = ['a', 'b', 'a/b', 'a%b', '%41', 'm~n', 'é x', '', 'default', 'const', 'examples', '$id', 'items'];
    const IDS = ['http://x/a', 'http://x/b', 'http://y/d/e', 'http://x/a#', 'a', 'b', '../b', 'd/c', './a', '/a', '?q', '//y/b', 'a#', 'd/'];
    const escaped = (name) => encodeURIComponent(name.replace(/~/g, '~0').replace(/\//g, '~1'));
    /* places gets each schema, the schema with an $id that it is in, and the way to it from there */
    const linked = (depth, places, place, id = random() < 0.35 && pick(IDS), resource) => {
        const s = { ...(id && { $id: id }) }, kind = random();
        if (id) [resource, place] = [s, ''];
        places.push({ s, resource, place });
        const under = (keyword) => (s[keyword] = Object.fromEntries([...new Set([pick(NAMES), pick(NAMES)])].map((name) => [name, linked(depth + 1, places, `${place}/${keyword}/${escaped(name)}`, undefined, resource)])));
        if (!depth || (depth < 3 && kind < 0.4)) under('properties');
        else if (depth < 3 && kind < 0.5) s.items = linked(depth + 1, places, place + '/items', undefined, resource);
        else if (kind < 0.7) s.$ref = '';
        else s.type = pick(['string', 'number', 'boolean']);
        if (depth < 2 && random() < 0.3) under(pick(['$defs', 'definitions']));
        if (random() < 0.1) Object.assign(s, pick([{ default: { $id: pick(IDS) } }, { examples: [{ $id: pick(IDS), $ref: 'x' }] }, { $comment: 'x' }]));
        return s;
    };
    const ofLinks = (depth) => (depth > 3 || random() < 0.4 ? pick([1, 'x', true, []]) : random() < 0.1 ? [ofLinks(depth + 1)] : Object.fromEntries(Array.from({ length: 4 }, () => [pick(NAMES), ofLinks(depth + 1)])));
    /* one for each schema: it keeps the URIs of what it was given */
    const ajvOf = (schema, options) => makeAjv({ ...options, meta: false, validateSchema: false }).compile(schema);
    const LINKS = Number(process.env.LINKS || 1000), counted = { compared: 0, 'refused by both': 0, 'refused by Ajv': 0, cycles: 0 };
    for (let n = 0; n < LINKS; n++) {
        const places = [], schema = linked(0, places, '', pick(['http://x/a', 'http://r/d/e?q']));
        for (const { s, resource } of places) {
            if (s.$ref === undefined) continue;
            const { resource: { $id }, place } = pick(places), near = pick(places.filter((other) => other.resource === resource));
            s.$ref = pick([() => '#' + near.place, () => '#' + near.place, () => `${$id.replace('#', '')}#${place}`, () => $id, () => pick(['#', '#/', '', pick(IDS)])])();
        }
        const both = (make) => [false, true].map((allErrors) => make({ allErrors }));
        let reference, wrong, validators, error;
        try {
            validators = both((options) => [json.compile(schema, options), internal.validatorOf(schema, options)]);
        } catch (e) {
            error = e.message;
            /* which Ajv finds when the function it made is called */
            if (/ refers to itself /.test(error)) {
                counted.cycles++;
                continue;
            }
        }
        try {
            reference = both((options) => ajvOf(schema, options));
        } catch (e) {
            wrong = e.message;
        }
        if (reference && validators) {
            counted.compared++;
            for (let k = 0; k < 6; k++) {
                const value = ofLinks(0), t = JSON.stringify(value);
                for (const [all, [validate, { inValue }]] of validators.entries()) {
                    const expected = [reference[all](value), all ? reference[all].errors : last(reference[all])];
                    check(() => `a $ref: ${show(schema)} ${t}`, [validate(t), validate.errors], expected);
                    check(() => `a $ref, of the value: ${show(schema)} ${t}`, [expected[0], inValue(value, t.length)], expected);
                }
            }
        } else if (validators) {
            /* it takes no URI twice, and does not find each $id that it was given */
            counted['refused by Ajv']++;
        } else {
            /* it does not look at a definition that nothing refers to */
            counted['refused by both']++;
            const place = /^schema at #(.*)\/\$ref must be a JSON Pointer/.exec(error)?.[1];
            check(() => `Ajv takes ${show(schema)}: ${error}`, place !== undefined && (wrong !== undefined || thrown(() => ajvOf({ ...schema, allOf: [{ $ref: '#' + place }] })) !== 'nothing'), true);
        }
    }
    console.log('Ajv: random schemas with references', counted);
    const PAIRS = Number(process.env.PAIRS || 20000);
    let schemas = 0, refused = 0, one, all;
    for (let n = 0; pairs < PAIRS; n++) {
        /* they keep something of each schema */
        if (n % 500 === 0) [one, all] = [false, true].map((allErrors) => makeAjv({ allowMatchingProperties: true, allErrors }));
        /* as JSON has it, without a -0 */
        const s = JSON.parse(JSON.stringify(rootSchema()));
        /* Ajv 8.20 does not enforce a required "", as its code assigns the missing name in the condition */
        if (typeof s === 'boolean' || /"required":\[[^\]]*""|"dependentRequired":\{[^}]*""/.test(JSON.stringify(s))) continue;
        let compiled, error;
        try {
            compiled = { one: compile(one, s), all: compile(all, s) };
        } catch {
            /* what it finds no sense in, as a minContains of more than maxContains */
            refused++;
            continue;
        }
        try {
            json.compile(s);
        } catch (e) {
            error = e.message;
        }
        if (error) {
            check(`Ajv takes ${show(s)}`, /refers to itself without going into the value$|names the property "__proto__"/.test(error) || error, true);
            continue;
        }
        schemas++;
        compare(s, compiled, undefined, 25);
    }
    console.log(`Ajv: ${pairs} pairs of ${schemas} random schemas and a value compared, ${valid} of them valid, ${errors} errors; ${threw} more where Ajv's validator throws, ${refused} schemas that Ajv refuses`);

    /* the schemas that applications have */
    const REAL = Number(process.env.REAL || 3), real = REAL ? collect() : [], formats = {}, vocabulary = new Set(['discriminator']);
    for (const { schema } of real) {
        walk(schema, (s) => {
            /* a format that a document gives a meaning of its own is named, for both */
            if (typeof s.format === 'string' && !FORMATS[s.format] && !NUMBER_FORMATS[s.format]) formats[s.format] = true;
            for (const keyword of Object.keys(s)) if (/^(?:x-.*|example|xml|externalDocs)$/.test(keyword)) vocabulary.add(keyword);
        });
    }
    const makeReal = (options) => Object.keys(formats).reduce((a, name) => a.addFormat(name, true), makeAjv(options).addVocabulary([...vocabulary]));
    const realOne = makeReal(), realAll = makeReal({ allErrors: true }), counts = {}, refusals = [];
    pairs = valid = errors = 0;
    for (const { source, name, schema } of real) {
        let compiled, error;
        try {
            compiled = { one: compile(realOne, schema), all: compile(realAll, schema) };
        } catch {}
        try {
            json.compile(schema, { formats });
        } catch (e) {
            error = e.message;
            refusals.push(`${source}, ${name}: ${error}`);
        }
        const count = (counts[source] ??= { schemas: 0, compiled: 0, 'by Ajv': 0 });
        count.schemas++;
        if (!error) count.compiled++;
        if (compiled) count['by Ajv']++;
        /* dependencies, a keyword of older drafts, and $dynamicAnchor are Ajv's alone */
        check(`Ajv takes ${source}, ${name}: ${error}`, compiled !== undefined, !error || /has the keyword "(?:dependencies|\$dynamicAnchor)"/.test(error));
        if (compiled && !error) compare(schema, compiled, { formats }, REAL);
    }
    console.log(`Ajv: ${pairs} pairs of a schema of real use and a value compared, ${valid} of them valid, ${errors} errors`, counts);
    if (process.env.REAL) console.log(refusals.join('\n'));
}

/* ---------- random texts for parse, and all of it on random texts ---------- */

/* texts for parse: objects of few shapes, whose values change, among ones never seen; numbers at the limits of a double;
 * strings of bytes, of Latin-1 and of more, with every escape */
const digits = (n) => Array.from({ length: n }, () => int(10)).join('').replace(/^0+(?=.)/, '');
const MORE_KEYS = [...KEYS, 'name', 'value', 'type', 'items', 'ключ', '日', '01', '1', '2', '4294967294', '4294967295', 'constructor', 'length', '\ud800', 'x'.repeat(70), 'long key with spaces'];
const SHAPES = Array.from({ length: 60 }, (_, k) => Array.from({ length: k % 20 === 19 ? 120 + int(16) : int(9) }, (_, i) => (k % 20 === 19 ? 'member' + i : random() < 0.7 ? pick(['name', 'value', 'type', 'items', 'a', 'b', 'c', 'id', 'd', 'e', 'f', 'g']) : pick(MORE_KEYS))));
const WORDS = ['active', 'EUR', 'admin', 'x', 'abcdefgh', 'abcdefghi', 'true', '0', 'new', 'no'];
const ESCAPES = ['\\n', '\\t', '\\"', '\\\\', '\\/', '\\b', '\\f', '\\r', '\\u0000', '\\u0041', '\\u00e9', '\\u0416', '\\ud83d', '\\ude00', '\\ud83d\\ude00', '\\uDBFF\\uDFFF', 'é', 'ÿ', 'Ж', '日', '😀', 'a', 'b', 'cd', ' '];
const CHARACTERS = 'abcdefghijklmnopqrstuvwxyz ABCDEF0123456789-_.,:{}[]';
function number() {
    const sign = random() < 0.3 ? '-' : '', r = random();
    if (r < 0.25) return pick(NUMBERS);
    if (r < 0.5) return sign + int(pick([10, 1000, 1e6, 2 ** 31, 2 ** 32]));
    if (r < 0.6) return sign + digits(1 + int(25));
    if (r < 0.85) return sign + digits(1 + int(pick([3, 18]))) + '.' + digits(1 + int(pick([3, 22]))).padStart(1 + int(4), '0');
    return sign + digits(1 + int(18)) + (random() < 0.5 ? '.' + digits(1 + int(20)) : '') + pick(['e', 'E', 'e+', 'e-', 'E-']) + pick([int(10), int(40), 290 + int(60), 5000]);
}
function string() {
    const r = random();
    if (r < 0.3) return `"${pick(WORDS)}"`;
    if (r < 0.75) return `"${Array.from({ length: int(pick([10, 10, 40])) }, () => CHARACTERS[int(CHARACTERS.length)]).join('')}"`;
    if (r < 0.9) return `"${Array.from({ length: int(8) }, () => pick(ESCAPES)).join('')}"`;
    return `"${Array.from({ length: int(5) }, () => CHARACTERS.slice(int(30), 30 + int(24)) + pick(ESCAPES)).join('')}"`;
}
function valueText(depth) {
    const r = random();
    if (depth > 5 || r < 0.5) return random() < 0.4 ? number() : random() < 0.75 ? string() : pick(['true', 'false', 'null']);
    const s = random() < 0.8 ? '' : pick(SPACE);
    if (r < 0.54) {
        const width = int(5);
        return '[' + Array.from({ length: int(6) }, () => (random() < 0.95 ? '[' + Array.from({ length: random() < 0.9 ? width : int(20) }, number).join(s + ',') + s + ']' : valueText(depth + 2))).join(',' + s) + ']';
    }
    if (r < 0.55) return '{' + Array.from({ length: 1 + int(5) }, () => `"${int(5000)}":${random() < 0.9 ? number() : valueText(depth + 2)}`).join(s + ',' + s) + '}';
    if (r < 0.6) return '[' + Array.from({ length: int(pick([4, 20, 40])) }, number).join(s + ',') + (random() < 0.1 ? ',null' : '') + s + ']';
    if (r < 0.72) return '[' + s + Array.from({ length: int(5) }, () => valueText(depth + 1)).join(',' + s) + ']';
    if (r < 0.76) {
        /* records */
        const shape = pick(SHAPES).slice(0, 8);
        return '[' + Array.from({ length: int(6) }, () => '{' + shape.map((key) => `${JSON.stringify(key)}:${valueText(depth + 3)}`).join() + '}').join() + ']';
    }
    const keys = random() < 0.75 ? pick(SHAPES) : Array.from({ length: int(5) }, () => (random() < 0.5 ? pick(MORE_KEYS) : 'key' + int(1e6)));
    return '{' + s + keys.map((key) => (random() < 0.98 ? JSON.stringify(key) : quote(key).replace(/a/g, '\\u0061')) + s + ':' + (keys.length > 100 ? int(100) : valueText(depth + 1))).join(',' + s) + s + '}';
}
const PARSES = Number(process.env.PARSES || 20000);
let broken = 0;
for (let n = 0; n < PARSES; n++) {
    let t = valueText(0);
    if (random() < 0.25) t = mutate(random() < 0.2 ? mutate(t) : t);
    /* as bytes a lone surrogate is U+FFFD */
    const wellFormed = t.toWellFormed(), bytes = Buffer.byteLength(wellFormed);
    /* memory of its own, so that ASan sees a read past it */
    const input = n % 2 ? Buffer.from(wellFormed) : Buffer.allocUnsafeSlow(bytes);
    if (n % 2 === 0) input.write(wellFormed);
    if (n % 5 === 4) checkParse(json.parse, 'random parse (string)', t, t);
    else checkParse(json.parse, 'random parse', input, wellFormed);
    if (script && n % 10 === 0) checkParse(script.parse, 'random parse, script', input, wellFormed);
    if (n % 10 === 1 && outcome(() => JSON.parse(wellFormed)).error) broken++;
}

const VALUE = /([:[,]\s*)(?:-?[0-9][0-9.eE+-]*|true|false|null|"[^"\\]*"(?!\s*:))/g;
const otherValues = (t) => t.replace(VALUE, (value, before) => (random() < 0.5 ? value : before + pick([pick(NUMBERS), quote(pick(STRINGS)), 'true', 'null', '{}', '[]', '1', '"x"'])));
let agreedWithAjv = 0;
for (let n = 0; n < CASES; n++) {
    let t = text();
    if (random() < 0.4) t = mutate(t);
    const r = reference(t);
    const ok = json.validate(t), okBytes = json.validate(Buffer.from(t.toWellFormed()));
    check(`random validate ${show(t)}`, [ok, okBytes], [r.valid, r.valid]);
    if (script) check(`random validate, script ${show(t)}`, script.validate(t), ok);
    if (r.valid) {
        const pointers = pointersOf(r.value).concat(['/zz', '/0/zz', '/a/b/c']).filter(() => random() < 0.6);
        check(`random get ${show(t)} ${show(pointers)}`, json.get(t, pointers), pointers.map((p) => navigate(r.value, p)));
        if (script) check(`random get, script ${show(t)}`, script.get(t, pointers), json.get(t, pointers));
        if (addonGet) check(`random get, the addon's ${show(t)}`, addonGet(t, pointers), pointers.map((p) => navigate(r.value, p)));
    }
    if (n % 3 === 0) {
        const s = rootSchema();
        let validate, error;
        try {
            validate = json.compile(s);
        } catch (e) {
            error = e.message;
        }
        if (script) check(`random compile, script ${show(s)}`, (() => { try { script.compile(s); } catch (e) { return e.message; } })(), error);
        if (validate) {
            for (const options of [undefined, { allErrors: true }]) {
                const all = json.compile(s, options), others = internal.validatorOf(s, options);
                /* the same objects again, with the same values and with others: their keys are known by then */
                for (let k = 0; k < (r.valid ? 7 : 1); k++) {
                    const again = k < 3 ? t : otherValues(t);
                    checkParseOf(all, others, again, () => `${show(s)} ${show(again)}`);
                }
            }
            const verdict = validate(t);
            if (script) {
                const other = script.compile(s);
                check(`random schema, script ${show(s)} ${show(t)}`, [other(t), other.errors], [verdict, validate.errors]);
            }
            /* Ajv's deep equality calls a toString of the value, which a member named so replaces; and Ajv 8.20 does not
             * enforce required: [""], as its code assigns the missing name, "", in the condition, and may take an empty
             * array by a contains */
            let expected;
            const known = r.valid && (/"required":\[[^\]]*""|"dependentRequired":\{[^}]*""/.test(JSON.stringify(s)) || (JSON.stringify(s).includes('"contains"') && JSON.stringify(r.value).includes('[]')));
            try {
                expected = ajv && r.valid && !known ? ajv.compile(s)(r.value) : undefined;
            } catch {}
            if (expected !== undefined) {
                check(`random schema, Ajv ${show(s)} ${show(t)}`, verdict, expected);
                agreedWithAjv++;
            }
        }
    }
}

/* ---------- the texts kept for express.validate() ---------- */

if (!isBun) {
    const keep = (text) => (internal.parseBody(Buffer.from(text)) === undefined ? undefined : internal.number);
    const small = internal.validatorOf({ items: { properties: { a: { maximum: 900 } } } }), found = (number) => {
        const errors = small.inKept(number);
        return errors && errors[0].instancePath;
    };
    internal.spare.length = 0;
    /* the last 1024 are there */
    const numbers = Array.from({ length: 3000 }, (_, k) => keep(`[{"a":${k % 1000}}]`));
    check('each has a number of its own', new Set(numbers).size, 3000);
    check('the texts that are there', numbers.map(found), numbers.map((_, k) => (k < 3000 - 1024 ? undefined : k % 1000 > 900 ? '/0/a' : null)));
    /* one that was given back makes room for the next, and the others stay */
    internal.spare.push(numbers[2500]);
    const next = keep('[{"a":901}]');
    check('in the place of one given back', [found(next), found(numbers[2500]), found(numbers[2499]), found(numbers[1976]), internal.spare.length], ['/0/a', undefined, null, '/0/a', 0]);
    for (const none of [0, 1, 1024, 1.5]) check(`no text has the number ${none}`, found(none), undefined);
    /* numbers given back twice, or of a text that is gone */
    internal.spare.push(next, next, numbers[0]);
    check('a number that is not there any more', [keep('[]'), keep('[]'), keep('[]')].map(found), [null, null, null]);
    /* a large text is not kept, and many that are take no more than their share */
    const items = (count) => '[' + '{"a":1},'.repeat(count) + '{"a":901}]';
    check('too large', [keep(items(200000)), internal.number], [0, 0]);
    const large = Array.from({ length: 200 }, () => keep(items(20000)));
    const there = large.filter((number) => found(number) === '/20000/a').length;
    check(`${there} of 200 texts that take 1 MB each`, there >= 8 && there <= 16 && found(large[199]) === '/20000/a', true);
    check('what is left to JSON.parse has none', [keep('{"1":1}'), keep('{"a":'), keep('')], [undefined, undefined, undefined]);
}

/* ---------- the workloads of the benchmark, against Ajv ---------- */

if (ajv) {
    const record = { type: 'object', additionalProperties: false, required: ['id', 'name'], properties: { id: { type: 'integer', minimum: 0 }, name: { type: 'string', maxLength: 20 }, tags: { type: 'array', items: { type: 'string' }, maxItems: 3 } } };
    for (const [value, verdict] of [[{ id: 1, name: 'x' }, true], [{ id: -1, name: 'x' }, false], [{ id: 1, name: 'x', tags: ['a', 'b', 'c', 'd'] }, false], [{ id: 1.5, name: 'x' }, false], [{ id: 1, name: 'x', more: 1 }, false]]) {
        check(`record ${show(value)}`, [json.compile(record)(JSON.stringify(value)), ajv.compile(record)(value)], [verdict, verdict]);
    }
    console.log(`Ajv: ${agreedWithAjv} random verdicts compared`);
} else {
    console.log('Ajv: skipped, ajv is not installed (JSON_TEST_MODULES=<a node_modules> to point at one)');
}

console.log(`${isBun ? 'bun ' + Bun.version : 'node ' + process.version}: ${passes} passed, ${failures} failed (${PARSES} random texts parsed, about ${broken * 10} of them broken, ${CASES} random cases, seed ${process.env.SEED || 1})`);
process.exit(failures ? 1 : 0);
