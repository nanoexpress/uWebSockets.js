'use strict';

/* src/express/lib/http-errors.js against http-errors@2.0.1: the exported constructors (names, lengths,
 * prototypes and their chains), the cases of its suite, every status, and seeded random argument lists.
 * Errors are compared by structure: own keys in order with their attributes and values (the text of `stack`
 * excepted), the prototype of the reference mapped to the in-house one. */

process.noDeprecation = true;

const { reference, inHouse, random, same, Check, VOLUME } = require('./differential');

const ref = reference('http-errors');
const mine = inHouse('http-errors');
const check = new Check('http-errors');

const prototypes = new Map([[ref.HttpError.prototype, mine.HttpError.prototype]]);
for (const key of Object.keys(ref)) {
    if (typeof ref[key] === 'function' && mine[key] && ref[key].prototype) prototypes.set(ref[key].prototype, mine[key].prototype);
}
const functions = new Map([[ref, mine], [ref.HttpError, mine.HttpError], [ref.isHttpError, mine.isHttpError], [Error, Error]]);
for (const key of Object.keys(ref)) if (typeof ref[key] === 'function') functions.set(ref[key], mine[key]);

/* the exports: same keys in the same order, functions of the same name and length and prototype chain */
check.compare('exported keys', () => Reflect.ownKeys(ref), () => Reflect.ownKeys(mine));
for (const key of Reflect.ownKeys(ref)) {
    const a = ref[key], b = mine[key];
    if (typeof a !== 'function') continue;
    check.ok(String(key) + ': function of the same name and length', typeof b === 'function' && a.name === b.name && a.length === b.length);
    if (!a.prototype || key === 'prototype') continue;
    check.ok(String(key) + ': prototype keys', same(Reflect.ownKeys(a.prototype), Reflect.ownKeys(b.prototype)));
    for (const k of Reflect.ownKeys(a.prototype)) {
        const da = Object.getOwnPropertyDescriptor(a.prototype, k), db = Object.getOwnPropertyDescriptor(b.prototype, k);
        check.ok(String(key) + '.prototype.' + String(k), da.enumerable === db.enumerable && da.writable === db.writable
            && (typeof da.value === 'function' ? functions.get(da.value) === db.value : da.value === db.value));
    }
    const protoA = Object.getPrototypeOf(a.prototype);
    check.ok(String(key) + ': prototype chain', (prototypes.get(protoA) || protoA) === Object.getPrototypeOf(b.prototype));
    check.ok(String(key) + '.super_', a.super_ === undefined ? b.super_ === undefined
        : functions.get(a.super_) === b.super_ && Object.getOwnPropertyDescriptor(b, 'super_').enumerable === false);
}

/* each side gets arguments of its own: createError changes an Error it is given */
const createError = (label, makeArgs) => check.compare(label, () => ref(...makeArgs()), () => mine(...makeArgs()), prototypes);
const construct = (label, name, makeArgs) => check.compare(label, () => new ref[name](...makeArgs()), () => new mine[name](...makeArgs()), prototypes);
const errorWith = (props) => Object.assign(new Error('LOL'), props);

/* the suite */
createError('createError(500)', () => [500]);
createError('createError(404, nativeError, { expose: false })', () => [404, errorWith({}), { expose: false }]);
for (const status of [300, 404, 499, 599]) createError('createError(' + status + ')', () => [status]);
createError('createError(404, "missing")', () => [404, 'missing']);
createError('createError(404, { id: 1 })', () => [404, { id: 1 }]);
createError('createError(404, { id: 1, status: 500 })', () => [404, { id: 1, status: 500 }]);
createError('createError(404, { id: 1, statusCode: 500 })', () => [404, { id: 1, statusCode: 500 }]);
createError('createError({ id: 1 })', () => [{ id: 1 }]);
createError('createError("LOL", 404)', () => ['LOL', 404]);
createError('createError("LOL")', () => ['LOL']);
createError('createError("LOL", { id: 1 })', () => ['LOL', { id: 1 }]);
createError('createError(err with status 404)', () => [errorWith({ status: 404 })]);
createError('createError(err with status 500)', () => [errorWith({ status: 500 })]);
createError('createError(null)', () => [null]);
createError('createError(err with status "ECONNREFUSED")', () => [errorWith({ status: 'ECONNREFUSED' })]);
createError('createError(err, { id: 1 })', () => [errorWith({ status: 404 }), { id: 1 }]);
createError('createError(404, err, { id: 1 })', () => [404, errorWith({}), { id: 1 }]);
createError('createError(404, "LOL", { id: 1 })', () => [404, 'LOL', { id: 1 }]);
createError('createError(404, "LOL", { expose: false })', () => [404, 'LOL', { expose: false }]);
construct('new HttpError()', 'HttpError', () => []);
for (const name of ['NotFound', 'InternalServerError', '404', '500', 'ImATeapot', 'URITooLong', 'BadRequest', 'NetworkAuthenticationRequired']) {
    for (const makeArgs of [() => [], () => ['msg'], () => [0], () => [null], () => [{ a: 1 }], () => [false]]) {
        construct('new createError[' + name + '](' + JSON.stringify(makeArgs()) + ')', name, makeArgs);
    }
    check.compare(name + '() without new', () => ref[name]('x'), () => mine[name]('x'), prototypes);
}
for (const [label, a, b] of [['createError("LOL")', ref('LOL'), mine('LOL')], ['new [404]()', new ref[404](), new mine[404]()]]) {
    check.ok(label + ': [[Class]] Error', Object.prototype.toString.call(a) === Object.prototype.toString.call(b) && Object.prototype.toString.call(b) === '[object Error]');
    if (Error.isError) check.ok(label + ': Error.isError', Error.isError(b));
}
check.ok('instanceof chain', mine(404) instanceof mine.NotFound && mine(404) instanceof mine.HttpError && mine(404) instanceof Error
    && new mine[500]() instanceof mine.InternalServerError && new mine.NotFound() instanceof mine.HttpError);
const isHttpError = (label, makeValue) => check.compare('isHttpError(' + label + ')', () => ref.isHttpError(makeValue(ref)), () => mine.isHttpError(makeValue(mine)));
for (const [label, makeValue] of [['undefined', () => undefined], ['null', () => null], ['42', () => 42], ['"foobar"', () => 'foobar'], ['{}', () => ({})],
    ['new Error()', () => new Error()], ['createError(500)', (m) => m(500)], ['createError(500, new Error())', (m) => m(500, new Error())],
    ['look-alike', () => ({ expose: true, status: 400, statusCode: 400 })], ['Error look-alike', () => errorWith({ expose: false, status: 400, statusCode: 400 })],
    ['status mismatch', () => errorWith({ expose: false, status: 400, statusCode: 401 })], ['function', () => function () {}]]) isHttpError(label, makeValue);

/* the stack starts at the caller: no frame of the module itself */
const ownFrames = (err, file) => err.stack.split('\n').slice(1).some((line) => line.includes(file));
check.ok('createError(404).stack', !ownFrames(mine(404), 'src/express/lib/http-errors') && !ownFrames(ref(404), 'node_modules/http-errors'));
check.ok('new NotFound().stack', !ownFrames(new mine.NotFound(), 'src/express/lib/http-errors') && !ownFrames(new ref.NotFound(), 'node_modules/http-errors'));

/* The stack is that of the reference, frame for frame. The two errors are made on one line, so their stacks may differ
 * in the column of the first frame alone. With every limit of the frames, and as often as it takes the engine to
 * compile the functions together: the in-house module has the frames collected once (see there) */
const frames = (err) => String(err.stack).replace(/:(\d+):\d+(\)?)$/gm, ':$1$2');
const inner = (make) => make();
const outer = (make) => inner(make);
const PAIRS = [
    ['createError(404, "m")', () => [ref(404, 'm'), mine(404, 'm')]],
    ['createError(404, "m", { id: 1 })', () => [ref(404, 'm', { id: 1 }), mine(404, 'm', { id: 1 })]],
    ['createError(500)', () => [ref(500), mine(500)]],
    ['createError(499)', () => [ref(499), mine(499)]],
    ['createError(300)', () => [ref(300), mine(300)]],
    ['new NotFound("m")', () => [new ref.NotFound('m'), new mine.NotFound('m')]],
    ['new NotFound()', () => [new ref.NotFound(), new mine.NotFound()]],
    ['new BadRequest({ a: 1 })', () => [new ref.BadRequest({ a: 1 }), new mine.BadRequest({ a: 1 })]],
    ['NotFound("m") without new', () => [ref.NotFound('m'), mine.NotFound('m')]],
];
const limitOfFrames = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
for (const limit of [limitOfFrames && limitOfFrames.value, 0, 1, 2, 3, 50, Infinity, 'none', '5']) {
    if (limit === 'none') delete Error.stackTraceLimit;
    else Error.stackTraceLimit = limit;
    const made = PAIRS.map(([label, make]) => [label, outer(make)]);
    if (limitOfFrames) Object.defineProperty(Error, 'stackTraceLimit', limitOfFrames);
    else delete Error.stackTraceLimit;
    for (const [label, [a, b]] of made) {
        check.ok(label + ', stackTraceLimit ' + String(limit) + ': the stack of the reference', frames(a) === frames(b));
        check.ok(label + ', stackTraceLimit ' + String(limit) + ': the error of the reference', same(a, b, prototypes));
    }
}
for (const [label, make] of PAIRS) {
    let different = 0;
    for (let i = 0; i < 4000; i++) {
        const [a, b] = outer(make);
        if (frames(a) !== frames(b) || (i % 500 === 0 && !same(a, b, prototypes))) different++;
    }
    check.ok(label + ', 4000 times: the stack of the reference', different === 0);
}
/* V8: what Error.prepareStackTrace is given */
if (!process.versions.bun) {
    const prepare = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
    Error.prepareStackTrace = (err, sites) => sites.map((site) => site.getFunctionName() + ':' + site.getLineNumber()).join(' ');
    const made = PAIRS.map(([label, make]) => [label, outer(make)]).map(([label, [a, b]]) => [label, a.stack, b.stack]);
    if (prepare) Object.defineProperty(Error, 'prepareStackTrace', prepare);
    else delete Error.prepareStackTrace;
    for (const [label, a, b] of made) check.ok(label + ': the call sites of the reference', typeof a === 'string' && a.length > 0 && a === b);
}
/* V8: and when createError() and what it calls are compiled into their caller, which is asked for here, in a process
 * of its own: the frames that are left out are then no frames of the machine */
if (!process.versions.bun) {
    const { spawnSync } = require('child_process');
    const express = require.resolve('express', { paths: [require('path').join(__dirname, '..')] });
    const files = [require.resolve('http-errors', { paths: [express] }), require.resolve('../../../src/express/lib/http-errors')];
    const script = `process.noDeprecation = true;
        const [ref, mine] = ${JSON.stringify(files)}.map(require);
        const frames = (err) => String(err.stack).replace(/:(\\d+):\\d+(\\)?)$/gm, ':$1$2');
        function made(c) { return c(404, 'm', { id: 1 }); }
        function constructed(c) { return new c.NotFound('m'); }
        function both() { return [made(ref), made(mine), constructed(ref), constructed(mine)]; }
        for (const f of [made, constructed, both, mine, mine.NotFound]) %PrepareFunctionForOptimization(f);
        for (let i = 0; i < 2000; i++) both();
        for (const f of [both, made, constructed]) %OptimizeFunctionOnNextCall(f);
        let different = 0;
        for (let i = 0; i < 5000; i++) {
            const [a, b, c, d] = both();
            if (frames(a) !== frames(b) || !/^NotFoundError: m\\n    at made /.test(b.stack)) different++;
            if (frames(c) !== frames(d) || !/^NotFoundError: m\\n    at constructed /.test(d.stack)) different++;
        }
        console.log(different + ' of 10000 differ');`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--allow-natives-syntax', '-e', script], { encoding: 'utf8' });
    check.ok('compiled into the caller: the stacks of the reference (' + (stdout.trim() || stderr.trim().split('\n').pop()) + ')', stdout.trim() === '0 of 10000 differ');
}
/* a constructor that the program put in place of one of the module's */
for (const [label, key] of [['createError[404] replaced', 404], ['createError[500] replaced', 500]]) {
    function Custom(message) {
        const err = new Error(message);
        err.custom = true;
        return err;
    }
    const kept = [ref[key], mine[key]];
    ref[key] = Custom;
    mine[key] = Custom;
    createError(label, () => [key, 'm', { id: 1 }]);
    const [a, b] = outer(() => [ref(key, 'm'), mine(key, 'm')]);
    check.ok(label + ': the stack of the reference', frames(a) === frames(b) && b.custom === true);
    [ref[key], mine[key]] = kept;
}

/* every status, with and without a message and properties */
for (let status = 0; status <= 700; status++) {
    createError('createError(' + status + ')', () => [status]);
    createError('createError(' + status + ', "m", { a: 1 })', () => [status, 'm', { a: 1 }]);
}
for (const status of [NaN, Infinity, -Infinity, 4.5, 400.5, 404.9, 1e21, -404, -0]) {
    createError('createError(' + status + ')', () => [status]);
    createError('createError(err with status ' + status + ')', () => [errorWith({ status })]);
}

/* random argument lists: each side draws the same values from a generator seeded alike */
const next = random(0x4E44);
const ARGS = [
    (g) => g.pick([200, 301, 400, 401, 404, 418, 450, 499, 500, 503, 511, 550, 599, 600, 0, NaN, 1.5]),
    (g) => g.pick(['msg', '', 'Not Found', '0']),
    (g) => g.pick([{}, { id: 1 }, { status: 404, statusCode: 500, expose: true }, { headers: { 'retry-after': '5' } }, null,
        Object.create({ inherited: 1 }), { expose: 'yes' }, { name: 'X', message: 'M' }]),
    (g) => errorWith(g.pick([{}, { status: 404 }, { statusCode: 503 }, { status: 'x' }, { status: 200 }, { status: 0, statusCode: 401 }])),
    (g) => g.pick([undefined, true, () => {}, Symbol('s'), 5n]),
];
const rounds = 20000 * VOLUME;
for (let i = 0; i < rounds; i++) {
    const seed = next.int(2 ** 30);
    const kinds = [];
    for (let n = next.int(4); n > 0; n--) kinds.push(next.chance(0.05) ? 4 : next.int(4));
    createError('random #' + i + ' (kinds ' + kinds.join(',') + ')', () => {
        const g = random(seed);
        return kinds.map((kind) => ARGS[kind](g));
    });
}

check.done();
