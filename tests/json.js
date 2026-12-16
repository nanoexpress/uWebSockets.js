/* uWS.json: parse, validate, compile and get on tables of edge cases and on a seeded random set, against JSON.parse.
 * Under Node the functions of the addon are also checked against those of src/json.js, which Bun runs, case by case.
 *
 *   node tests/json.js                 SEED=7 CASES=20000 PARSES=1000000 for another and a larger random set
 *   bun tests/json.js
 *
 * A second mode compares compile() with Ajv (draft 2020-12, ownProperties: true). It runs when ajv resolves from
 * here or from JSON_TEST_MODULES=<a node_modules>, and says it skipped when it does not. Nothing has to be installed
 * for the rest. There is no serializer to compare with fast-json-stringify: none ships, as none measured faster than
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
/* what express.json() and express.validate() take of src/json.js: the addon keeps the bodies it parses */
const internal = isBun ? null : jsonOn(process.versions, addon).internal;
if (internal) internal.keep = () => {};
/* json.get takes JSON.parse below 1 kB under Node: the addon's own, to check it on short texts too */
const addonGet = isBun ? null : addon.json.get;

let failures = 0, passes = 0;
function check(what, actual, expected) {
    if (!same(actual, expected)) {
        failures++;
        if (failures <= 40) console.error(`Test failed: ${what}\n  expected ${show(expected)}\n  actual   ${show(actual)}`);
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
    ]) {
        const validator = json.compile(s), expected = texts.map((t) => [validator(t), show(validator.errors)]);
        for (let k = 0; k < 30; k++) {
            const t = texts[(k * 7) % texts.length], made = validator.parse(t);
            check(`the same keys again, ${show(s)} ${t}`, [made !== undefined, show(validator.errors)], expected[(k * 7) % texts.length]);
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
];
const UNSUPPORTED = [{ pattern: 'a' }, { format: 'email' }, { uniqueItems: true }, { contains: {} }, { patternProperties: {} }, { dependentRequired: {} }, { unevaluatedProperties: false },
    { $anchor: 'a' }, { $dynamicRef: '#a' }, { properties: { a: { $id: 'x' } } }, { $ref: 'other.json' }, { $ref: '#/nothing' }, { $ref: '#a' }, { type: 'float' }, { type: [] },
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
    check('the error of an unsupported keyword', (() => { try { json.compile({ properties: { a: { pattern: 'x' } } }); } catch (e) { return e.message; } })(), 'schema at #/properties/a has the keyword "pattern", which is not supported');
    /* hostile: deep values, and a schema as deep */
    const deep = json.compile({ $defs: { a: { items: { $ref: '#/$defs/a' } } }, $ref: '#/$defs/a' });
    check('a deep array by a recursive schema', deep('['.repeat(500) + ']'.repeat(500)), true);
    check('too deep for a recursive schema', deep('['.repeat(20000) + ']'.repeat(20000)) || deep.errors[0].keyword, 'maxDepth');
    check('deep, where the schema does not look', json.compile({ type: 'array' })('['.repeat(20000) + ']'.repeat(20000)), true);
    /* each level validates what is inside it twice: 2^40 steps */
    const exponential = json.compile({ $defs: { a: { anyOf: [{ items: { $ref: '#/$defs/a' }, minItems: 2 }, { items: { $ref: '#/$defs/a' } }] } }, $ref: '#/$defs/a' });
    check('a schema that takes exponential time ends', exponential('['.repeat(40) + '0' + ']'.repeat(40)) || exponential.errors[0].keyword, 'maxSteps');
}

/* ---------- a seeded random set ---------- */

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

/* schemas of the subset, and texts that may or may not fit them */
function schema(depth = 0) {
    if (depth > 3 || random() < 0.15) return random() < 0.8 ? {} : random() < 0.5;
    const s = {};
    const add = (keyword, value) => (s[keyword] = value);
    if (random() < 0.5) add('type', random() < 0.7 ? pick(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']) : ['string', pick(['number', 'null', 'array'])]);
    if (random() < 0.4) {
        add('properties', Object.fromEntries(Array.from({ length: 1 + int(3) }, () => [pick(KEYS), schema(depth + 1)])));
        if (random() < 0.5) add('required', [...new Set(Array.from({ length: 1 + int(2) }, () => pick(KEYS)))]);
    }
    if (random() < 0.25) add('additionalProperties', random() < 0.5 ? false : schema(depth + 1));
    if (random() < 0.1) add('propertyNames', { maxLength: 1 + int(3) });
    if (random() < 0.1) add(pick(['minProperties', 'maxProperties']), int(3));
    if (random() < 0.3) add('items', schema(depth + 1));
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
    return s;
}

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

const CASES = Number(process.env.CASES || 3000);
const ajv = (() => {
    for (const from of [__dirname, process.env.JSON_TEST_MODULES && path.resolve(process.env.JSON_TEST_MODULES, '..')].filter(Boolean)) {
        try {
            const Ajv2020 = require(require.resolve('ajv/dist/2020', { paths: [from] }));
            /* its defaults, strictNumbers among them: Infinity is no number. Only its warnings about types are off */
            return new Ajv2020({ ownProperties: true, strictTypes: false, strictTuples: false });
        } catch {}
    }
    return null;
})();
/* a validator's parse has the verdict and the errors of the validator, and the value of JSON.parse. So has a text that
 * is kept, when another was read since */
function checkParseOf(validate, s, t) {
    const verdict = validate(t), errors = show(validate.errors), made = validate.parse(random() < 0.5 ? t : Buffer.from(t));
    check(`parse of a validator ${show(s)} ${show(t)}`, [verdict ? identical(made, JSON.parse(t)) || identical(made, JSON.parse(t.toWellFormed())) : made === undefined, show(validate.errors)], [true, errors]);
    if (!internal || internal.parseBody(Buffer.from(t)) === undefined) return;
    const { number } = internal;
    if (random() < 0.5) internal.parseBody(Buffer.from('[{"a":1},"another",2.5]'));
    if (random() < 0.5) json.validate('{"b":[]}');
    check(`a kept text, ${show(s)} ${show(t)}`, show(internal.validatorOf(s).inKept(number)), errors);
    if (random() < 0.5) internal.spare.push(number);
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
        const s = schema();
        let validate, error;
        try {
            validate = json.compile(s);
        } catch (e) {
            error = e.message;
        }
        if (script) check(`random compile, script ${show(s)}`, (() => { try { script.compile(s); } catch (e) { return e.message; } })(), error);
        if (validate) {
            const verdict = validate(t), reason = show(validate.errors);
            checkParseOf(validate, s, t);
            /* the same objects again, with the same values and with others: their keys are known by then */
            for (let k = 0; r.valid && k < 6; k++) checkParseOf(validate, s, k < 2 ? t : otherValues(t));
            validate(t);
            if (script) {
                /* where several members fail, the addon names the first in the text, JavaScript the first of its own
                 * order of keys, integer keys first */
                const other = script.compile(s), detail = (errors) => (/"[0-9]+"\s*:/.test(t) ? null : errors);
                check(`random schema, script ${show(s)} ${show(t)}`, [other(t), detail(other.errors)], [verdict, detail(validate.errors)]);
            }
            /* Ajv's deep equality calls a toString of the value, which a member named so replaces; and Ajv 8.20 does not
             * enforce required: [""], as its code assigns the missing name, "", in the condition */
            let expected;
            try {
                expected = ajv && r.valid && !JSON.stringify(s).match(/"required":\[[^\]]*""/) ? ajv.compile(s)(r.value) : undefined;
            } catch {}
            if (expected !== undefined) {
                check(`random schema, Ajv ${show(s)} ${show(t)}`, verdict, expected);
                agreedWithAjv++;
            }
        }
    }
}

/* ---------- the texts kept for express.validate() ---------- */

if (internal) {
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
