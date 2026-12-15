/* uWS.json: validate, compile and get on tables of edge cases and on a seeded random set, against JSON.parse. Under
 * Node the functions of the addon are also checked against those of src/json.js, which Bun runs, case by case.
 *
 *   node tests/json.js                 SEED=7 CASES=20000 for another and a larger random set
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

/* JSON_ADDON=<a .node>: the json of that addon instead, e.g. src/Json.h built with ASan and UBSan, run with CASES=50000 */
const json = process.env.JSON_ADDON ? require(path.resolve(process.env.JSON_ADDON)).json : uWS.json;
const isBun = typeof Bun !== 'undefined';
/* the JavaScript implementation, to check against the addon under Node: dist/json.js as Bun runs it */
const script = isBun ? null : new Function('require', 'module', 'process', require('fs').readFileSync(path.join(__dirname, '../dist/json.js'), 'utf8') + '\nreturn module.exports;')(require, { exports: {} }, { versions: { bun: 'emulated' } });
/* json.get takes JSON.parse below 1 kB under Node: the addon's own, to check it on short texts too */
const addonGet = isBun ? null : process.env.JSON_ADDON ? json.get : native.get;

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
const members = ['validate', 'compile', 'get'];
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
            const verdict = validate(t);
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

console.log(`${isBun ? 'bun ' + Bun.version : 'node ' + process.version}: ${passes} passed, ${failures} failed (${CASES} random cases, seed ${process.env.SEED || 1})`);
process.exit(failures ? 1 : 0);
