/* express.validate({ body: schema }), which Express does not have: where express.json() or another parser comes before
 * it, what a body that fits, does not fit or is not JSON is answered with, that the verdicts and errors are those of
 * json.compile() on the text of the body, however the value was touched in between, and that an application without it
 * sees nothing of it.
 * Run with each engine, after the build copied src to dist: node validate.js, bun validate.js (BODIES=<how many random
 * bodies>, SEED) */
'use strict';

const assert = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const http = require('http');
const zlib = require('zlib');
const express = require('../../dist/index.js');

const BODIES = Number(process.env.BODIES || 3000);
let seed = Number(process.env.SEED || 1);
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const int = (n) => Math.floor(random() * n);
const pick = (list) => list[int(list.length)];

const tests = [];
const test = (name, run) => tests.push({ name, run });
const agent = new http.Agent({ keepAlive: true });
let servers = [];

/* an application or a function (req, res), served: send(path, body, headers, method) to it gives { status, body } */
async function serve(app, listen = (done) => app.listen(0, '127.0.0.1', done)) {
    const server = await new Promise((resolve) => { const made = listen(() => resolve(made)); });
    servers.push(server);
    const { port } = server.address();
    return (path, body, headers = {}, method = 'POST') => new Promise((resolve, reject) => {
        const parts = Array.isArray(body) ? body : [body];
        const length = Array.isArray(body) || body === undefined ? {} : { 'content-length': Buffer.byteLength(body) };
        const req = http.request({ agent, port, host: '127.0.0.1', path, method, headers: { 'content-type': 'application/json', ...length, ...headers } }, (res) => {
            let text = '';
            res.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) })).on('error', reject);
        }).on('error', reject);
        for (const part of parts) if (part !== undefined) req.write(part);
        req.end();
    });
}

/* an error as the body parsers' go to next(), in JSON */
const onError = (err, req, res, next) => res.status(err.status || 500).json({ status: err.status, statusCode: err.statusCode, expose: err.expose, type: err.type, message: err.message, errors: err.errors, body: err.body });
const answer = (req, res) => res.json({ handled: req.body });
const user = { type: 'object', required: ['name', 'age'], properties: { name: { type: 'string', minLength: 1 }, age: { type: 'integer', minimum: 18 } } };
const good = '{"name":"Anna","age":30}', young = '{"name":"Anna","age":5}';
const tooYoung = { instancePath: '/age', schemaPath: '#/properties/age/minimum', keyword: 'minimum', params: { comparison: '>=', limit: 18 }, message: 'must be >= 18' };
const refused = (message, ...errors) => ({ status: 400, body: { status: 400, statusCode: 400, expose: true, type: 'entity.validate.failed', message, errors } });
const notJson = { instancePath: '', schemaPath: '', keyword: 'json', params: {}, message: 'must be JSON' };

/* ---- before the first express.validate() of the process ---- */

test('without it, req.body is the property that Express makes, and bodies are not kept', async () => {
    const app = express().use(express.json());
    app.post('/', (req, res) => {
        const { value, ...attributes } = Object.getOwnPropertyDescriptor(req, 'body');
        res.json({ value, attributes, keys: Object.keys(req).includes('body'), inherited: 'body' in express.request, symbols: Object.getOwnPropertySymbols(req).filter((s) => /body/.test(String(s))).length });
    });
    const send = await serve(app);
    assert.deepStrictEqual((await send('/', good)).body, { value: JSON.parse(good), attributes: { writable: true, enumerable: true, configurable: true }, keys: true, inherited: false, symbols: 0 });
});

/* ---- with it ---- */

test('takes an object with the schema of the body, and nothing else', async () => {
    for (const bad of [undefined, null, {}, { query: user }, { body: user, query: user }, user, 'x', []]) assert.throws(() => express.validate(bad), TypeError);
    assert.throws(() => express.validate({ body: { type: 'nope' } }), /schema at #/);
    assert.throws(() => express.validate({ body: 5 }), TypeError);
    assert.strictEqual(typeof express.validate({ body: true }), 'function');
    assert.strictEqual(express.validate({ body: user }).length, 3);
});

test('a body that fits, one that does not, and one that is not JSON', async () => {
    const app = express().use(express.json());
    app.post('/', express.validate({ body: user }), answer).get('/', express.validate({ body: {} }), answer).post('/free', answer).use(onError);
    const plain = express().use(express.json()).use(answer).use(onError);
    const send = await serve(app), sendPlain = await serve(plain);
    assert.deepStrictEqual(await send('/', good), { status: 200, body: { handled: JSON.parse(good) } });
    assert.deepStrictEqual(await send('/', young), refused('body/age must be >= 18', tooYoung));
    assert.deepStrictEqual((await send('/', '{"age":30}')).body.message, "body must have required property 'name'");
    assert.deepStrictEqual(await send('/free', young), { status: 200, body: { handled: JSON.parse(young) } });
    /* refused by express.json(), on either route as where nothing validates */
    for (const text of ['{"name":', '', '5', '"x"', 'null', '﻿' + good.slice(1), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]) {
        const expected = await sendPlain('/', text);
        assert.deepStrictEqual(await send('/free', text), expected);
        if (expected.status !== 200) assert.deepStrictEqual(await send('/', text), expected);
    }
    /* an empty body is {} to express.json() */
    assert.strictEqual((await send('/', undefined)).body.message, "body must have required property 'name'");
    /* no body was parsed: there is none to validate */
    assert.deepStrictEqual(await send('/', undefined, {}, 'GET'), refused('body must be JSON', notJson));
    assert.deepStrictEqual(await send('/', 'hello', { 'content-type': 'text/plain' }), refused('body must be JSON', notJson));
});

test('the value as the handler gets it is what is validated', async () => {
    const app = express().use(express.json());
    const change = {
        read: (req) => req.body.age,
        mutate: (req) => { req.body.age = 3; },
        replace: (req) => { req.body = { name: 'other', age: 3 }; },
        define: (req) => { Object.defineProperty(req, 'body', { value: { name: 'other', age: 3 }, configurable: true, writable: true }); },
        remove: (req) => { req.body = undefined; },
        unlike: (req) => { req.body.age = () => 30; },
    };
    for (const [name, f] of Object.entries(change)) {
        app.post(`/${name}`, (req, res, next) => { f(req); next(); }, express.validate({ body: user }), answer);
        app.post(`/${name}/later`, (req, res, next) => setTimeout(() => { f(req); next(); }, 5), express.validate({ body: user }), answer);
    }
    app.use(onError);
    const send = await serve(app);
    for (const suffix of ['', '/later']) {
        assert.deepStrictEqual(await send('/read' + suffix, good), { status: 200, body: { handled: JSON.parse(good) } });
        assert.deepStrictEqual(await send('/read' + suffix, young), refused('body/age must be >= 18', tooYoung));
        for (const name of ['mutate', 'replace', 'define']) assert.deepStrictEqual(await send(`/${name}${suffix}`, good), refused('body/age must be >= 18', tooYoung), name);
        assert.deepStrictEqual(await send('/remove' + suffix, good), refused('body must be JSON', notJson));
        assert.strictEqual((await send('/unlike' + suffix, good)).body.message, 'body/age must be integer');
    }
});

test('several on one route, on a path and on a router, with a parser of its own', async () => {
    const app = express(), router = express.Router(), id = { body: { required: ['id'] } };
    app.use('/a', express.json(), express.validate({ body: { type: 'object' } }));
    app.post('/a/b', express.validate({ body: user }), express.validate(id), answer);
    router.post('/', express.json({ limit: 100 }), express.validate({ body: user }), answer);
    app.use('/router', router).use(onError);
    const send = await serve(app);
    assert.strictEqual((await send('/a/b', '[]')).body.message, 'body must be object');
    assert.strictEqual((await send('/a/b', young)).body.message, 'body/age must be >= 18');
    assert.strictEqual((await send('/a/b', good)).body.message, "body must have required property 'id'");
    assert.deepStrictEqual((await send('/a/b', '{"id":1,"age":30,"name":"x"}')).body, { handled: { id: 1, age: 30, name: 'x' } });
    assert.deepStrictEqual((await send('/router', good)).body, { handled: JSON.parse(good) });
    assert.strictEqual((await send('/router', JSON.stringify({ name: 'x'.repeat(100), age: 30 }))).status, 413);
});

test('a body of another parser, and one that a reviver made', async () => {
    const app = express();
    app.post('/revived', express.json({ reviver: (key, value) => (key === 'age' ? value - 10 : value) }));
    app.post('/text', express.text({ type: '*/*' }));
    app.post('/form', express.urlencoded());
    app.post('/raw', express.raw({ type: '*/*' }));
    app.post('/own', (req, res, next) => { req.body = { name: 'x', age: 20n }; next(); });
    app.post('/text', express.validate({ body: { type: 'string', maxLength: 3 } }), answer);
    app.use(express.validate({ body: user }), answer, onError);
    const send = await serve(app);
    assert.deepStrictEqual((await send('/revived', good)).body, { handled: { name: 'Anna', age: 20 } });
    assert.strictEqual((await send('/revived', '{"name":"Anna","age":20}')).body.message, 'body/age must be >= 18');
    assert.deepStrictEqual((await send('/text', 'abc', { 'content-type': 'text/plain' })).body, { handled: 'abc' });
    assert.strictEqual((await send('/text', 'abcd', { 'content-type': 'text/plain' })).body.message, 'body must NOT have more than 3 characters');
    assert.strictEqual((await send('/form', 'name=Anna&age=30', { 'content-type': 'application/x-www-form-urlencoded' })).body.message, 'body/age must be integer');
    assert.strictEqual((await send('/raw', 'abcd')).body.message, "body must have required property 'name'");
    assert.strictEqual((await send('/own')).body.message, 'body/age must be integer');
});

test('a body that came compressed, in parts, in another charset or larger than what is kept', async () => {
    const app = express().use(express.json({ limit: '3mb' }));
    app.post('/', express.validate({ body: user }), (req, res) => res.json({ name: req.body.name.length, age: req.body.age }));
    app.post('/all', express.validate({ body: { type: 'array', items: { type: 'object', properties: { n: { maximum: 5 } } } } }), (req, res) => res.json(req.body.length)).use(onError);
    const send = await serve(app);
    const gzip = (text) => zlib.gzipSync(text);
    assert.deepStrictEqual((await send('/', gzip(good), { 'content-encoding': 'gzip' })).body, { name: 4, age: 30 });
    assert.deepStrictEqual(await send('/', gzip(young), { 'content-encoding': 'gzip' }), refused('body/age must be >= 18', tooYoung));
    assert.deepStrictEqual((await send('/', ['{"name":"An', 'na","age"', ':30}'])).body, { name: 4, age: 30 });
    assert.deepStrictEqual(await send('/', ['{"name":"An', 'na","age"', ':5}']), refused('body/age must be >= 18', tooYoung));
    for (const [text, name] of [[good, 4], [young, 4]]) {
        const { status } = await send('/', Buffer.from(text, 'utf16le'), { 'content-type': 'application/json; charset=utf-16le' });
        assert.strictEqual(status, text === good ? 200 : 400, name);
    }
    for (const count of [20000, 150000]) {
        const items = Array.from({ length: count }, (_, n) => `{"n":${n % 5}}`);
        assert.deepStrictEqual((await send('/all', `[${items}]`)).body, count);
        items[count - 1] = '{"n":6}';
        assert.strictEqual((await send('/all', `[${items}]`)).body.message, `body/${count - 1}/n must be <= 5`);
    }
});

test('a large body that a handler set again is validated for as long as its value takes, however it came', async () => {
    const app = express().use(express.json({ limit: '50mb' }), (req, res, next) => { req.body = req.body.map((x) => x); next(); });
    app.post('/', express.validate({ body: { items: { type: 'number' } } }), (req, res) => res.json(req.body.length)).use(onError);
    const send = await serve(app), text = JSON.stringify(Array(1500001).fill(1)), wrong = text.slice(0, -2) + '""]';
    for (const [body, status] of [[text, 200], [wrong, 400]]) {
        for (const sent of [await send('/', body), await send('/', [body.slice(0, 9), body.slice(9)]), await send('/', zlib.gzipSync(body), { 'content-encoding': 'gzip' })]) {
            assert.deepStrictEqual([sent.status, sent.body.message ?? sent.body], [status, status === 200 ? 1500001 : 'body/1500000 must be number']);
        }
    }
});

test('a request of node:http that the middleware are called with by themselves', async () => {
    const parse = express.json(), check = express.validate({ body: user });
    const bare = (req, res) => parse(req, res, (error) => {
        const end = (err) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(err ? { status: err.status, type: err.type, message: err.message } : { own: Object.hasOwn(req, 'body'), body: req.body })); };
        if (error) end(error);
        else check(req, res, end);
    });
    const send = await serve(null, (done) => http.createServer(bare).listen(0, '127.0.0.1', done));
    assert.deepStrictEqual((await send('/', good)).body, { own: true, body: JSON.parse(good) });
    assert.deepStrictEqual((await send('/', young)).body, { status: 400, type: 'entity.validate.failed', message: 'body/age must be >= 18' });
    assert.strictEqual((await send('/', '{')).body.type, 'entity.parse.failed');
    const app = express().use(express.json(), express.validate({ body: user }), answer, onError);
    const sendApp = await serve(null, (done) => http.createServer(app).listen(0, '127.0.0.1', done));
    assert.deepStrictEqual((await sendApp('/', good)).body, { handled: JSON.parse(good) });
    assert.deepStrictEqual(await sendApp('/', young), refused('body/age must be >= 18', tooYoung));
});

test('the options of json.compile(): all errors, and formats of its own', async () => {
    const app = express().use(express.json()), order = { ...user, properties: { ...user.properties, phone: { format: 'phone' }, mail: { format: 'email' } } };
    assert.throws(() => express.validate({ body: order }), /"phone"/);
    for (const bad of [5, { formats: { phone: /^\+/ } }]) assert.throws(() => express.validate({ body: user }, bad), TypeError);
    const check = express.validate({ body: order }, { allErrors: true, formats: { phone: true } });
    app.post('/', check, answer).post('/read', (req, res, next) => { req.body; next(); }, check, answer).use(onError);
    const send = await serve(app), fits = '{"name":"Anna","age":30,"phone":"none","mail":"a@b.cc"}';
    const notMail = { instancePath: '/mail', schemaPath: '#/properties/mail/format', keyword: 'format', params: { format: 'email' }, message: 'must match format "email"' };
    for (const path of ['/', '/read']) {
        assert.deepStrictEqual(await send(path, fits), { status: 200, body: { handled: JSON.parse(fits) } });
        assert.deepStrictEqual(await send(path, '{"name":"Anna","mail":"x","age":5}'), refused('body/age must be >= 18', tooYoung, notMail));
    }
});

/* ---- random bodies: the verdict and the errors of json.compile(), the value of JSON.parse ---- */

const SCHEMAS = [
    user,
    { type: 'array', items: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'integer' }, tags: { type: 'array', maxItems: 2, items: { type: 'string' } }, at: { $ref: '#/$defs/at' } } }, $defs: { at: { type: 'object', properties: { x: { type: 'number' }, at: { $ref: '#/$defs/at' } } } } },
    { anyOf: [{ type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, { type: 'object', required: ['id', 'at'], properties: { id: { type: 'number' } } }, { type: 'array' }] },
    { additionalProperties: { type: ['integer', 'null', 'object'] }, maxProperties: 4 },
    { items: { patternProperties: { '^[0-9]': { minimum: 2 }, d$: { type: ['integer', 'string'], pattern: '^[0-9A-Z]' } }, dependentRequired: { tags: ['id'] }, properties: { tags: { uniqueItems: true, contains: { minLength: 3 } } } } },
    { anyOf: [{ properties: { id: true, tags: { items: { format: 'regex' } } } }, { properties: { name: { type: 'string', nullable: true } }, required: ['name'] }], dependentSchemas: { at: { required: ['id'] } }, unevaluatedProperties: { type: 'object' } },
];
const word = () => pick(['"Anna"', '""', '"café"', '"a\\nb"', '"\\ud800"', '"\u{1f600}"', '"EUR"']);
const scalar = () => pick([() => String(int(50)), () => '1.5', () => '-0', () => '1e400', word, word, () => 'null', () => 'true'])();
const at = (depth) => (depth > 3 || random() < 0.4 ? pick([scalar(), '{}']) : `{"x":${random() < 0.8 ? '1.25' : scalar()},"at":${at(depth + 1)}}`);
const item = () => pick([() => `{"id":${int(100)}}`, () => `{"id":${int(100)},"tags":[${Array.from({ length: int(4) }, word)}]}`, () => `{"id":${random() < 0.9 ? int(9) : scalar()},"at":${at(0)}}`, () => `{"tags":[],"id":${word()}}`, scalar, () => `{"id":1,"id":${scalar()}}`, () => `{"${int(9)}":${int(9)},"id":3}`])();
const randomBody = () => pick([() => `{"name":${random() < 0.8 ? word() : scalar()},"age":${random() < 0.8 ? 18 + int(50) : scalar()}}`, () => `[${Array.from({ length: int(6) }, item)}]`, item, () => `{"id":${scalar()},"at":${scalar()}}`, () => `[${Array.from({ length: 3 }, () => '[' + [int(9), int(9)] + ']')}]`, () => item().replace(/[{}[\]",:]/, () => pick(['', ',', '"', '}']))])();

test(`${BODIES} random bodies, several requests at a time`, async () => {
    const app = express().use(express.json());
    const storage = new AsyncLocalStorage(), options = [undefined, { allErrors: true }], validators = SCHEMAS.map((schema) => options.map((o) => express.json.compile(schema, o))), counts = { taken: 0, refused: 0, broken: 0 };
    const between = [(req, res, next) => next(), (req, res, next) => setImmediate(next), (req, res, next) => { req.body; next(); }, (req, res, next) => setTimeout(() => { req.body; next(); }, 1)];
    SCHEMAS.forEach((schema, s) => between.forEach((middleware, b) => options.forEach((o, k) => app.post(`/${s}/${b}/${k}`, middleware, (req, res, next) => storage.run(1, next), express.validate({ body: schema }, o), (req, res) => res.json({ value: storage.getStore() && Object.is(req.body, req.body) && require('util').inspect(req.body, { depth: 20 }) })))));
    app.use(onError);
    const send = await serve(app);
    const one = async () => {
        const text = randomBody(), s = int(SCHEMAS.length), k = int(2), valid = validators[s][k](text), errors = structuredClone(validators[s][k].errors);
        const { status, body } = await send(`/${s}/${int(between.length)}/${k}`, text);
        let value, syntax;
        try { value = JSON.parse(text.toWellFormed()); } catch (error) { syntax = error.message; }
        const what = `${text} by ${JSON.stringify(SCHEMAS[s])}`;
        if (syntax === undefined && typeof value === 'object' && value !== null) {
            if (valid) assert.deepStrictEqual({ status, body }, { status: 200, body: { value: require('util').inspect(value, { depth: 20 }) } }, what);
            else assert.deepStrictEqual({ status, type: body.type, errors: body.errors }, { status: 400, type: 'entity.validate.failed', errors: JSON.parse(JSON.stringify(errors)) }, what);
            counts[valid ? 'taken' : 'refused']++;
        } else {
            assert.deepStrictEqual({ status, type: body.type }, { status: 400, type: 'entity.parse.failed' }, what);
            counts.broken++;
        }
    };
    for (let n = 0; n < BODIES; n += 10) await Promise.all(Array.from({ length: 10 }, one));
    assert.ok(counts.taken > BODIES / 10 && counts.refused > BODIES / 10 && counts.broken > BODIES / 100, JSON.stringify(counts));
});

(async () => {
    let failures = 0;
    for (const { name, run } of tests) {
        try {
            await run();
            console.log(`Test passed: ${name}`);
        } catch (error) {
            failures++;
            console.error(`Test failed: ${name}\n  ${error.stack}`);
        }
        for (const server of servers) server.close();
        servers = [];
    }
    console.log(`${process.versions.bun ? 'bun ' + process.versions.bun : 'node ' + process.version}: ${tests.length - failures} passed, ${failures} failed`);
    process.exit(failures ? 1 : 0);
})();
