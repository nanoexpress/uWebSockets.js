/* The time and memory of json.compile(), and of a validation, on the schemas and bodies where they could grow faster than
 * what is given. Each case has a size at which work that grows with it takes well under a second, and work that grows with
 * its square ten and more, and runs in a process of its own: what does not return cannot be stopped from inside. The bound
 * is on processor time, which a loaded machine hardly changes.
 *
 *   node tests/json-growth.js [<part of a name>]     or with bun; tests/json.js runs it as well */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/* CI's Intel Macs take 7 to 8 s for what a Linux runner does in under 1: growth out of bounds takes minutes */
const MOST_MS = process.platform === 'darwin' ? 15000 : 5000, MOST_MB = 500, N = 16000, BYTES = 300000;
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const object = (n, name, value) => Object.fromEntries(range(n, (i) => [name + i, value(i)]));

/* ---------- schemas ---------- */

const TOO_DEEP = /is nested too deep$/, CYCLE = /refers to itself without going into the value$/, TOO_MANY = /is referred to in too many ways$/;
const ref = (i) => ({ $ref: '#/$defs/a' + i });
const chain = (n, link) => ({ $defs: { a0: { type: 'number' }, ...Object.fromEntries(range(n, (i) => ['a' + (i + 1), link(ref(i))])) }, ...ref(n) });
const cycle = (n, link) => ({ $defs: object(n, 'a', (i) => link(ref((i + 1) % n))), ...ref(0) });
const wide = (n) => ({ properties: object(n, 'p', () => ({ type: 'number' })) });
const nest = (n, wrap, end) => (n ? wrap(nest(n - 1, wrap, end)) : end);

/* name: [the schema, what compile() throws] */
const schemas = {
    'a chain of $ref': [() => chain(N, (r) => r), /^schema at #\/\$defs\/a14977 is nested too deep$/],
    'a chain of 2000 $ref': [() => chain(2000, (r) => r), /^schema at #\/\$defs\/a977 is nested too deep$/],
    'a chain of 1000 $ref': [() => chain(1000, (r) => r)],
    'a chain of $ref from its other end': [() => ({ $defs: { ...object(N, 'a', (i) => ref(i + 1)), ['a' + N]: {} }, ...ref(0) }), TOO_DEEP],
    'a chain that nothing refers to': [() => ({ $defs: chain(N, (r) => r).$defs }), TOO_DEEP],
    'a chain through #/properties': [() => ({ properties: { a0: {}, ...Object.fromEntries(range(N, (i) => ['a' + (i + 1), { $ref: '#/properties/a' + i }])) } }), TOO_DEEP],
    'a chain of $ref to an $id': [() => ({ $defs: { a0: { $id: 'a0' }, ...Object.fromEntries(range(N, (i) => ['a' + (i + 1), { $id: 'a' + (i + 1), $ref: 'a' + i }])) }, $ref: 'a' + N }), TOO_DEEP],
    'a cycle of $ref to an $id': [() => ({ $defs: object(N, 'a', (i) => ({ $id: 'a' + i, $ref: 'a' + (i + 1) % N })), $ref: 'a0' }), TOO_DEEP],
    'names for a chain of 1000': [() => ({ $defs: chain(1000, (r) => ({ $comment: 'x', ...r })).$defs, properties: object(N, 'p', () => ref(1000)) })],
    'definitions used once each': [() => ({ $defs: object(N, 'a', () => ({ type: 'number' })), properties: object(N, 'p', ref) })],
    'a wide definition used often': [() => ({ $defs: { a0: wide(N) }, properties: object(N, 'p', () => ref(0)) })],
    'a wide definition of many names': [() => ({ $defs: { big: wide(N), ...object(N, 'a', () => ({ $ref: '#/$defs/big' })) }, properties: object(N, 'p', ref) }), TOO_MANY],
    'a wide enum of many names': [() => ({ $defs: { big: { enum: range(N, (i) => i) }, ...object(N, 'a', () => ({ $ref: '#/$defs/big' })) }, properties: object(N, 'p', ref) }), TOO_MANY],
    'each of 250 levels referred to': [() => ({ allOf: range(250, (i) => ({ $ref: '#/$defs/a' + '/items'.repeat(i) })), $defs: { a: nest(250, (items) => ({ items }), wide(N)) } }), TOO_MANY],
    'many $id': [() => ({ $defs: object(N, 'a', (i) => ({ $id: 'a' + i, $ref: '#/$defs/b', $defs: { b: {} } })), properties: object(N, 'p', (i) => ({ $ref: 'a' + i })) })],
    'a long $id at each of 200 levels': [() => nest(200, (s) => ({ $id: 'x'.repeat(N >> 4) + '/', items: s }), { $ref: '#' }), /\/\$id stands for a URI of more than 4096 bytes$/],
    'many $id on a long one': [() => ({ $id: 'http://x/' + 'y'.repeat(4000) + '/', $defs: object(N, 'a', (i) => ({ $id: 'a' + i })), properties: object(N, 'p', (i) => ({ $ref: 'a' + i })) })],
    'a long path to many schemas': [() => nest(200, (s) => ({ properties: { ['x'.repeat(N >> 4)]: s } }), wide(N))],
    required: [() => ({ ...wide(N), required: range(N, (i) => 'p' + i) })],
    dependentRequired: [() => ({ dependentRequired: { a: range(N, (i) => 'p' + i), ...object(N, 'p', (i) => ['p' + (i + 1) % N]) } })],
    dependentSchemas: [() => ({ dependentSchemas: object(N, 'p', (i) => ({ required: ['p' + (i + 1) % N] })) })],
    'a wide const': [() => ({ const: object(N, 'p', (i) => i) })],
    'a wide enum': [() => ({ enum: range(N, (i) => ({ a: i })) })],
    'a wide allOf': [() => ({ allOf: range(N, (i) => ({ required: ['p' + i] })) })],
    'a deep allOf': [() => nest(1000, (s) => ({ allOf: [s] }), {}), TOO_DEEP],
    'a deep const': [() => ({ const: nest(1100, (s) => [s], 1) }), TOO_DEEP],
    'large limits of contains': [() => ({ contains: { type: 'number' }, minContains: 1e9, maxContains: 1e15 })],
    patternProperties: [() => ({ patternProperties: object(N, '^x', () => true) })],
    'many patterns of 4096 states': [() => ({ allOf: range(N, (i) => ({ pattern: `^${i.toString(36)}(a|b)*a(a|b){11}$` })) })],
    'many names of 4096 states': [() => ({ patternProperties: Object.fromEntries(range(N, (i) => [`^${i.toString(36)}(a|b)*a(a|b){11}$`, true])) })],
};
/* what a definition makes of the $ref to the next: all of it is about one value */
for (const [name, link] of Object.entries({
    title: (r) => ({ title: 'x', ...r }), $comment: (r) => ({ $comment: 'x', ...r }), type: (r) => ({ type: 'number', ...r }), allOf: (r) => ({ allOf: [r] }), anyOf: (r) => ({ anyOf: [r] }), oneOf: (r) => ({ oneOf: [r] }),
    not: (r) => ({ not: r }), if: (r) => ({ if: r, then: {} }), then: (r) => ({ if: {}, then: r }), dependentSchemas: (r) => ({ dependentSchemas: { k: r } }), 'two ways': (r) => ({ allOf: [r, r] }),
    unevaluatedProperties: (r) => ({ ...r, unevaluatedProperties: false }), unevaluatedItems: (r) => ({ ...r, unevaluatedItems: false }),
})) {
    Object.assign(schemas, { [`a chain through ${name}`]: [() => chain(N, link), TOO_DEEP], [`a cycle through ${name}`]: [() => cycle(N, link), TOO_DEEP], [`a cycle of 100 through ${name}`]: [() => cycle(100, link), CYCLE] });
}
for (const [name, link] of Object.entries({ properties: (r) => ({ properties: { x: r } }), items: (r) => ({ items: r }), additionalProperties: (r) => ({ additionalProperties: r }) })) {
    Object.assign(schemas, { [`a chain into ${name}`]: [() => chain(N, link)], [`a cycle into ${name}`]: [() => cycle(N, link)] });
}
for (const pattern of ['^a{1000}$', '^a{16000}$', '^(?:(?:a|b){50}){50}$', '^(?:(?:a{4000}){4000}){4000}$', '^(?:(?:a?){1000}){1000}$', '^(?:(?:(?:(?:){4096}){4096}){4096})$', '(?:(?:(?:$){4096}){4096})', '(?:(?:(?:(?:^)*){4096}){4096})*',
    '^(?:a|b)*a(?:a|b){16}$', '.{0,1000}x.{0,1000}', 'a'.repeat(N), '[a-z]'.repeat(N), '^' + 'a?'.repeat(N) + 'a'.repeat(N) + '$', '.*a'.repeat(N), '(?:'.repeat(N) + 'a' + ')'.repeat(N), '^' + '(?:'.repeat(99) + 'a*' + ')*'.repeat(99) + '$',
    `^(?:${range(N, (i) => 'w' + i.toString(36)).join('|')})$`, `^[${range(N, (i) => String.fromCodePoint(0x100 + 2 * i)).join('')}]$`, `^${range(N, (i) => `(?=.*${i.toString(36)})`).join('')}.*$`]) {
    schemas[`pattern ${pattern.slice(0, 50)}`] = [() => ({ pattern })];
}

/* ---------- bodies ---------- */

const list = (item, bytes = BYTES) => '[' + range(Math.floor(bytes / (item(1000).length + 1)), item).join() + ']';
const members = (member, bytes) => '{' + list(member, bytes).slice(1, -1) + '}';
const nested = (depth, inner, open = '[', close = ']') => open.repeat(depth) + inner + close.repeat(depth);
const again = { $ref: '#/$defs/a' };
/* a value checked in two ways at each level, and a schema that a value meets in 2^40 ways. What ends at maxSteps takes the 64
 * steps of each byte whatever it is, some seconds for BYTES, so these bodies are a third as long */
const twoWays = (a, b) => ({ $defs: { a: { anyOf: [a, b] } }, ...again });
const ways = (end) => ({ ...chain(40, (r) => ({ allOf: [r, r] })), $defs: { ...chain(40, (r) => ({ allOf: [r, r] })).$defs, a0: end } });

/* name: [the schema, the body, the keyword of the error, which is among all errors] */
const bodies = {
    'wrong items': [{ items: { type: 'string' } }, () => list(() => '1'), 'type'],
    'wrong items of a long enum': [{ items: { enum: range(1000, (i) => 'value' + i) } }, () => list(() => '"value1000"'), 'enum'],
    'wrong items of an enum of objects': [{ items: { enum: range(100, (i) => ({ a: 1, b: i })) } }, () => list(() => '{"a":1,"b":-1}'), 'enum'],
    'wrong items, deep': [{ $defs: { a: { anyOf: [{ type: 'string' }, { items: again }] } }, items: again }, () => nested(900, list(() => '1')), 'maxDepth'],
    'unique numbers': [{ uniqueItems: true }, () => list(String)],
    'unique strings': [{ uniqueItems: true }, () => list((i) => `"s${i}"`)],
    'unique arrays': [{ uniqueItems: true }, () => list((i) => `[${i},[${i}]]`)],
    'unique objects': [{ uniqueItems: true }, () => list((i) => `{"a":${i},"b":{"c":1}}`)],
    'contains with a large minContains': [{ contains: { type: 'string' }, minContains: 1e9 }, () => list(() => '"y"'), 'contains'],
    'contains with a large maxContains': [{ contains: { type: 'string' }, maxContains: 1e9 }, () => list(() => '"y"')],
    'contains of nothing': [{ contains: { const: 'x' }, minContains: 5 }, () => list(() => '"y"'), 'contains'],
    'a schema for all members': [{ additionalProperties: { type: 'string' } }, () => members((i) => `"k${i}":1`), 'type'],
    'a key again': [{ properties: { a: { type: 'number' } }, additionalProperties: false }, () => members(() => '"a":1')],
    patternProperties: [{ patternProperties: { '^a': { type: 'string' }, 'b$': { type: 'string' } }, additionalProperties: false }, () => members((i) => `"a${i}b":1`), 'type'],
    propertyNames: [{ propertyNames: { pattern: '^a[0-9]*$' } }, () => members((i) => `"b${i}":1`), 'propertyNames'],
    dependentRequired: [{ items: { dependentRequired: { a: range(100, (i) => 'p' + i) } } }, () => list(() => '{"a":1}'), 'dependentRequired'],
    dependentSchemas: [{ items: { dependentSchemas: object(20, 'p', () => ({ required: ['x'] })) } }, () => list(() => '{"p1":1,"p2":1}'), 'required'],
    'dependentSchemas and unevaluatedProperties': [{ dependentSchemas: object(1000, 'p', () => true), unevaluatedProperties: { type: 'number' } }, () => members((i) => `"k${i}":1`)],
    'dependentSchemas and unevaluatedProperties, 2^6 ways': [{ ...chain(6, (r) => ({ allOf: [r, r] })), $defs: { ...chain(6, (r) => ({ allOf: [r, r] })).$defs, a0: { dependentSchemas: object(1000, 'p', () => true) } }, unevaluatedProperties: { type: 'number' } }, () => members((i) => `"k${i}":1`)],
    'many names in small objects': [{ items: wide(300) }, () => list(() => '{}')],
    'unevaluatedProperties over anyOf': [{ anyOf: range(10, (i) => ({ properties: { ['p' + i]: true } })), unevaluatedProperties: false }, () => members((i) => `"k${i}":1`), 'unevaluatedProperties'],
    'unevaluatedProperties over patterns': [{ allOf: range(10, (i) => ({ patternProperties: { ['^p' + i]: true } })), unevaluatedProperties: { type: 'string' } }, () => members((i) => `"p${i}":1`)],
    'unevaluatedProperties over references': [{ $defs: { a: { properties: { x: true } }, b: { allOf: [again, again] } }, items: { $ref: '#/$defs/b', unevaluatedProperties: false } }, () => list(() => '{"x":1,"y":2}'), 'unevaluatedProperties'],
    'unevaluatedItems over anyOf': [{ prefixItems: [true], anyOf: [{ prefixItems: [true, true] }], unevaluatedItems: { type: 'string' } }, () => list(() => '1'), 'type'],
    'a union of 100 objects': [{ items: { anyOf: range(100, (i) => ({ type: 'object', properties: { kind: { const: 'k' + i }, v: { type: 'string' } }, required: ['kind', 'v'] })) } }, () => list(() => '{"kind":"k99","v":"x"}')],
    'a tree': [{ $defs: { a: { type: 'object', properties: { v: { type: 'number' }, c: { type: 'array', items: again } }, required: ['v'] } }, ...again }, () => `{"v":1,"c":${list(() => '{"v":1,"c":[{"v":1},{"v":1}]}')}}`],
    'two ways, many items behind': [twoWays({ type: 'array', items: again, maxItems: 1e9 }, { type: 'array', items: again }), () => nested(40, '0' + ',[]'.repeat(BYTES / 9)), 'maxSteps'],
    'two ways, a long string inside': [twoWays({ type: 'array', items: again }, { type: 'string', format: 'date' }), () => nested(40, `"${'x'.repeat(BYTES)}\\n"`), 'anyOf'],
    '2^40 ways, many members': [{ ...ways({ properties: { a: true } }), unevaluatedProperties: false }, () => members((i) => `"k${i}":1`, BYTES / 3), 'maxSteps'],
    '2^40 ways, many names': [ways(wide(1000)), () => '{}', 'maxSteps'],
    '2^40 ways, a long enum': [ways({ enum: range(1000, (i) => i) }), () => '999', 'maxSteps'],
    '2^40 ways, an enum of objects': [ways({ enum: range(1000, (i) => ({ a: [1, 2, 3, 4, i] })) }), () => '{"a":[1,2,3,4,999]}', 'maxSteps'],
    'a long string': [{ pattern: '^(a|x)*$', maxLength: 1e9 }, () => `"${'x'.repeat(BYTES)}"`],
    'a long string of no format': [{ allOf: ['date-time', 'date', 'time', 'duration', 'uri', 'uri-template', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid', 'json-pointer'].map((format) => ({ not: { format } })) }, () => `"${'a%'.repeat(BYTES / 2)}"`],
};

/* ---------- one case, or all of them ---------- */

const name = process.env.JSON_GROWTH;
if (name === undefined) {
    let failures = 0, passes = 0;
    for (const one of [...Object.keys(schemas).map((key) => 'compile: ' + key), ...Object.keys(bodies).map((key) => 'validate: ' + key)].filter((one) => one.includes(process.argv[2] || ''))) {
        const { stdout, stderr, signal } = spawnSync(process.execPath, [__filename], { env: { ...process.env, JSON_GROWTH: one }, encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
        if (stdout.endsWith('passed\n')) passes++;
        else console.error(`Test failed: ${one}: ${signal ? 'did not end; ' : ''}${stdout}${stderr}`, ++failures);
        if (process.argv[2]) console.log(`${one}\n${stdout}`);
    }
    console.log(`growth on ${typeof Bun === 'undefined' ? 'node ' + process.version : 'bun ' + Bun.version}: ${passes} passed, ${failures} failed`);
    process.exit(failures ? 1 : 0);
}

const isBun = typeof Bun !== 'undefined';
/* src/json.js as Bun runs it */
const script = isBun ? require('../dist/json.js') : new Function('require', 'module', 'process', fs.readFileSync(path.join(__dirname, '../dist/json.js'), 'utf8') + '\nreturn module.exports;')(require, { exports: {} }, { ...process, versions: { bun: 'emulated' } });
const implementations = isBun ? [['src/json.js', script]] : [['json', require('../dist/index.js').json], ['src/json.js', script]];
const kind = name.slice(0, name.indexOf(':')), key = name.slice(kind.length + 2);

/* Runs f for the way it is done, and prints what it took */
function measure(way, f, expected) {
    const memory = process.resourceUsage().maxRSS, start = process.cpuUsage(), result = f(), { user, system } = process.cpuUsage(start);
    const ms = Math.round((user + system) / 1000), mb = Math.round((process.resourceUsage().maxRSS - memory) / 1024);
    const ok = (expected ? expected.test(result) : result === undefined) && ms < MOST_MS && mb < MOST_MB;
    console.log(`  ${way}: ${ms} ms, ${mb} MB, ${result?.slice(-100)}${ok ? '' : `, expected ${expected} in ${MOST_MS} ms and ${MOST_MB} MB`}`);
    return ok;
}
let passed = true;
if (kind === 'compile') {
    const [make, expected] = schemas[key], schema = make();
    for (const [way, { compile }] of implementations) {
        passed = measure(way, () => {
            try {
                compile(schema);
            } catch ({ message }) {
                return message;
            }
        }, expected) && passed;
    }
} else {
    const [schema, make, keyword] = bodies[key], text = Buffer.from(make()), value = JSON.parse(text), expected = keyword && new RegExp(`\\b${keyword}\\b`);
    const keywords = (errors) => errors?.map((error) => error.keyword).filter((one, i, all) => i === 0 || one !== all[i - 1]).join();
    for (const allErrors of [false, true]) {
        for (const [way, { compile }] of implementations) {
            const validate = compile(schema, { allErrors });
            passed = measure(way + (allErrors ? ', all errors' : ''), () => (validate(text) ? undefined : keywords(validate.errors)), expected) && passed;
        }
        const { inValue } = script.internal.validatorOf(schema, { allErrors });
        passed = measure(`of the value${allErrors ? ', all errors' : ''}`, () => keywords(inValue(value, text.length) ?? undefined), expected) && passed;
    }
}
console.log(passed ? 'passed' : 'failed');
