/* src/express/lib/depd.js against depd as Express 5.3.0 resolves it: the documented examples, the
 * cases of its test suite, edge cases and a seeded random set. A library like the fixtures of that
 * suite and the code that calls it are compiled from the sources below under fixed file names (that do
 * not exist), the library once per implementation, and both are run from the same lines here: the two
 * see the same stack, so they must write the same lines, emit the same "deprecation" errors and warn
 * once for the same call sites. The flags --no-deprecation and --trace-deprecation are
 * process.noDeprecation and process.traceDeprecation. CHECK_SEED and CHECK_SCALE change the random part. */
const path = require('path');
const vm = require('vm');
const depd = require('../../../src/express/lib/depd.js');
const reference = require(require.resolve('depd', { paths: [require.resolve('express')] }));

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
const fail = (message) => {
    if (++failures <= 10) console.error(message);
};
const compare = (what, [expected, actual]) => {
    cases++;
    if (actual !== expected) fail(`differs: ${what}\n  expected ${expected}\n  actual   ${actual}`);
};
/* the reference, then this implementation, from the same line */
const both = (fn) => [reference, depd].map((impl) => fn(impl));

/* the library, after the fixtures my.js and strict.js, run as is and in strict mode */
const LIB = `
var deprecate = depd(namespace)

exports.deprecate = deprecate
exports.depd = depd

exports.old = function () {
  deprecate('old')
}

exports.old2 = function () {
  deprecate('old2')
}

exports.message = function (message) {
  deprecate(message)
}

exports.weirdfunction = function () {
  if (arguments.length < 2) {
    deprecate('weirdfunction args < 2')
  } else if (typeof arguments[0] !== 'string') {
    deprecate('weirdfunction non-string first arg')
  }
}

exports.oldfn = deprecate.function(fn, 'oldfn')
exports.oldfnauto = deprecate.function(fn)
exports.oldfnautoanon = deprecate.function(function () {})
exports.oldfunction = deprecate.function(function oldfunction () {})
exports.oldthis = deprecate.function(function () { return this }, 'oldthis')
exports.oldarrow = deprecate.function(() => 'arrow')
exports.oldbound = deprecate.function(fn.bind(null, 1))
exports.oldclass = deprecate.function(class Old {})
exports.oldthrows = deprecate.function(function thrower () { throw new RangeError('inner') })

exports.propa = 'thingie'
exports.propauto = 'thingie'
exports.oldprop = 'something'

Object.defineProperty(exports, 'propget', { configurable: true, enumerable: true, value: 'thingie', writable: false })
Object.defineProperty(exports, 'propdyn', { configurable: true, get: function () { return 'thingie' }, set: function () {} })
Object.defineProperty(exports, 'propgetter', { configurable: true, get: function () { return 'thingie' } })
Object.defineProperty(exports, 'propsetter', { configurable: true, set: function () {} })

deprecate.property(exports, 'propa', 'propa gone')
deprecate.property(exports, 'propauto')
deprecate.property(exports, 'propdyn')
deprecate.property(exports, 'propget')
deprecate.property(exports, 'propgetter')
deprecate.property(exports, 'propsetter')
deprecate.property(exports, 'oldprop', 'oldprop >= 0.10')

exports.automsg = function () {
  deprecate()
}

exports.automsgnamed = function automsgnamed () {
  deprecate()
}

exports.automsganon = function () {
  (function () { deprecate() }())
}

exports.fnprop = function thefn () {}
exports.fnprop.propa = 'thingie'
exports.fnprop.propautomsg = 'thingie'

deprecate.property(exports.fnprop, 'propa', 'fn propa gone')
deprecate.property(exports.fnprop, 'propautomsg')

exports.layerfn = function () {
  exports.oldfn()
}

exports.layerprop = function () {
  return exports.propa
}

function Thing () {}
Thing.prototype.old = function () {
  deprecate()
}
Thing.prototype.named = function named () {
  deprecate()
}
Thing.stat = function () {
  deprecate()
}
Thing.prototype.thingprop = 'thingie'
deprecate.property(Thing.prototype, 'thingprop')
exports.Thing = Thing

exports.Klass = class Klass {
  method () { deprecate() }
  static stat () { deprecate() }
  get prop () { deprecate(); return 'getter' }
}

exports.symbol = Symbol('symprop')
exports.symauto = Symbol('symauto')
exports[exports.symbol] = 'thingie'
exports[exports.symauto] = 'thingie'
deprecate.property(exports, exports.symbol, 'symbol prop')
deprecate.property(exports, exports.symauto)

function fn (a1, a2) {
  return a2
}
`;

/* the code that calls it: one scenario per function */
const APP = `
exports.old = function callold (lib) { lib.old() }
exports.oldEval = function callold (lib) { eval('lib.old()') }
exports.oldFunction = function callold (lib) { new Function('lib', 'lib.old()')(lib) }
exports.oldStrict = function callold (lib) { 'use strict'; lib.old() }
exports.oldLoop = function callold (lib) {
  for (var i = 0; i < 5; i++) {
    lib.old()
    process.stderr.write('invoke ' + i + '\\n')
  }
}
exports.oldSameSite = function callold (lib) { for (var name of ['old', 'old2', 'old']) lib[name]() }
exports.oldSameLine = function callold (lib) { lib.old(); lib.old() }
exports.messages = function callmessage (lib) {
  lib.message('text'); lib.message(''); lib.message(0); lib.message(42); lib.message(null); lib.message({}); lib.message([1, 2])
  lib.message('a\\nb'); lib.message('\\u00e9 \\u2713 \\u{1F600}'); lib.message(Symbol('s'))
}
exports.weird = function callweird (lib) {
  lib.weirdfunction()
  lib.weirdfunction(1)
  lib.weirdfunction(1, 2)
  lib.weirdfunction('a', 2)
}
exports.automsg = function callold (lib) { lib.automsg() }
exports.automsgCall = function callold (lib) { var fn = lib.automsg; fn() }
exports.automsgnamed = function callold (lib) { lib.automsgnamed() }
exports.automsgnamedCall = function callold (lib) { var fn = lib.automsgnamed; fn() }
exports.automsganon = function callold (lib) { lib.automsganon() }
exports.thing = function callold (lib) { var thing = new lib.Thing(); thing.old(); thing.named(); lib.Thing.stat(); return thing.thingprop }
exports.klass = function callold (lib) { var klass = new lib.Klass(); klass.method(); lib.Klass.stat(); return klass.prop }
exports.oldfn = function callold (lib) { return lib.oldfn(1, 2) }
exports.oldfnShape = function callold (lib) {
  return [lib.oldfn.length, lib.oldfn.name, typeof lib.oldfn.prototype, lib.oldbound.length, lib.oldarrow.length, lib.oldclass.length]
}
exports.oldfnLoop = function callold (lib) { for (var i = 0; i < 5; i++) lib.oldfn() }
exports.oldfnRapid = function callold (lib) { for (var i = 0; i < 1000; i++) lib.oldfn() }
exports.oldfnSameLine = function callold (lib) { lib.oldfn(); lib.oldfn() }
exports.oldfnMap = function callold (lib) { return [1, 2].map(lib.oldfn) }
exports.oldfnauto = function callold (lib) { lib.oldfnauto() }
exports.oldfnautoanon = function callold (lib) { lib.oldfnautoanon() }
exports.readme = function run (lib) {
  lib.oldfunction()
}
exports.oldthis = function callold (lib) { return [lib.oldthis(), lib.oldthis.call(5), typeof lib.oldthis.call({}), lib.oldthis.call('s')] }
exports.oldkinds = function callold (lib) { return [lib.oldarrow(), lib.oldbound(2), typeof new lib.oldfn(), typeof new lib.oldarrow()] }
exports.oldclass = function callold (lib) { lib.oldclass() }
exports.oldthrows = function callold (lib) { lib.oldthrows() }
exports.layerfn = function callold (lib) { lib.layerfn() }
exports.layerprop = function callold (lib) { return lib.layerprop() }
exports.propa = function callprop (lib) { return lib.propa }
exports.propaSet = function setprop (lib) { lib.propa = 'newval'; return lib.propa }
exports.propaLoop = function callprop (lib) {
  for (var i = 0; i < 5; i++) {
    var v = lib.propa || v
    process.stderr.write('access ' + i + '\\n')
  }
}
exports.propauto = function callprop (lib) { return lib.propauto }
exports.propget = function callprop (lib) { return lib.propget }
exports.propgetSet = function setprop (lib) { lib.propget = 'val'; return lib.propget }
exports.propgetSetStrict = function setprop (lib) { 'use strict'; lib.propget = 'val' }
exports.propdyn = function callprop (lib) { lib.propdyn = 'val'; return lib.propdyn }
exports.propgetter = function callprop (lib) { lib.propgetter = 'val'; return lib.propgetter }
exports.propsetter = function callprop (lib) { lib.propsetter = 'val'; return lib.propsetter }
exports.oldprop = function callprop (lib) { return lib.oldprop }
exports.fnprop = function callprop (lib) { return [lib.fnprop.propa, lib.fnprop.propautomsg] }
exports.symprop = function callprop (lib) { return [lib[lib.symbol], lib[lib.symauto]] }
exports.descriptors = function (lib) {
  return ['propa', 'propauto', 'propget', 'propdyn', 'propgetter', 'propsetter'].map(function (prop) {
    var d = Object.getOwnPropertyDescriptor(lib, prop)
    return [prop, d.get && d.get.name, d.set && d.set.name, d.get && d.get.length, d.set && d.set.length, d.enumerable, d.configurable, 'value' in d]
  })
}
exports.self = function callself (lib) { var deprecate = lib.depd('app'); deprecate('from app'); deprecate() }
exports.warned = function callold (lib) { lib.old(); lib.oldfn(); return [lib.propa, Object.keys(lib.deprecate._warned)] }
`;

const LIB_FILE = path.join(__dirname, 'fixtures', 'my-lib.js');
const STRICT_FILE = path.join(__dirname, 'fixtures', 'strict-lib.js');
const APP_FILE = path.join(__dirname, 'fixtures', 'app.js');
const compile = (source, file, parameters) => vm.runInThisContext(`(function (${parameters}) {${source}\nreturn exports\n})`, { filename: file });
const app = compile(APP, APP_FILE, 'exports')({});
const library = compile(LIB, LIB_FILE, 'depd, namespace, exports');
const strictLibrary = compile(`'use strict';${LIB}`, STRICT_FILE, 'depd, namespace, exports');
const makeLib = (impl, mode) => (mode.strict ? strictLibrary : library)(impl, mode.namespace || 'my-lib', {});

/* the shape of a "deprecation" error; with rename, its name and message change before the stack is read */
const describeDescriptor = (d) => d === undefined ? 'none' : [Object.keys(d).join(), d.enumerable, d.configurable, d.writable,
    typeof d.value === 'function' ? d.value.name : typeof d.value, d.get && d.get.name, d.get && d.get.length, d.set && d.set.name, d.set && d.set.length].join('|');
const describeError = (error, rename) => {
    if (rename) {
        error.name = 'Renamed';
        error.message = '';
    }
    const descriptors = Object.getOwnPropertyDescriptors(error);
    return {
        class: Object.prototype.toString.call(error),
        isError: error instanceof Error,
        keys: Reflect.ownKeys(error).map(String),
        descriptors: ['constructor', 'message', 'name', 'namespace', 'stack'].map((key) => describeDescriptor(descriptors[key])),
        constructor: error.constructor.name,
        name: error.name,
        message: outcome(() => error.message),
        namespace: outcome(() => error.namespace),
        stack: outcome(() => error.stack),
        written: outcome(() => {
            error.stack = 'bstack';
            error.message = 'bmessage';
            return [error.stack, error.message];
        })
    };
};

/* runs fn with what a mode sets (all else unset) and returns what it wrote to stderr, the errors it
 * emitted and its result, the timestamps replaced */
const TIMESTAMP = /\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT/g;
const ENV = ['NO_DEPRECATION', 'TRACE_DEPRECATION'];
const observe = (mode, fn) => {
    const stderr = process.stderr;
    const saved = { isTTY: stderr.isTTY, write: stderr.write, limit: Error.stackTraceLimit, noDeprecation: process.noDeprecation,
        traceDeprecation: process.traceDeprecation, env: ENV.map((name) => process.env[name]) };
    const writes = [];
    const events = [];
    const listener = (error) => events.push(describeError(error, mode.listener === 'rename'));
    stderr.isTTY = Boolean(mode.color);
    stderr.write = (chunk, encoding) => writes.push([String(chunk).replace(TIMESTAMP, '<timestamp>'), encoding]);
    process.noDeprecation = Boolean(mode.noDeprecation);
    process.traceDeprecation = Boolean(mode.traceDeprecation);
    for (const name of ENV) {
        if (mode.env && name in mode.env) process.env[name] = mode.env[name];
        else delete process.env[name];
    }
    if (mode.stackTraceLimit !== undefined) Error.stackTraceLimit = mode.stackTraceLimit;
    if (mode.listener) process.on('deprecation', listener);
    try {
        const result = outcome(fn);
        return JSON.stringify({ writes, events, result });
    } finally {
        process.removeListener('deprecation', listener);
        stderr.isTTY = saved.isTTY;
        stderr.write = saved.write;
        Error.stackTraceLimit = saved.limit;
        process.noDeprecation = saved.noDeprecation;
        process.traceDeprecation = saved.traceDeprecation;
        ENV.forEach((name, i) => {
            if (saved.env[i] === undefined) delete process.env[name];
            else process.env[name] = saved.env[i];
        });
    }
};

/* the documented examples of depd 2.0.0: the formats of its Display section and the examples of its readme */
const relativeApp = path.relative(process.cwd(), APP_FILE);
const lineOf = (text) => APP.split('\n').findIndex((line) => line.includes(text)) + 1;
const escape = (str) => str.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const cool = { namespace: 'my-cool-module' };
const ESC = '\\x1b\\[';
const DOCUMENTED = [
    [cool, 'readme', `^<timestamp> my-cool-module deprecated oldfunction at ${escape(relativeApp)}:${lineOf('lib.oldfunction()')}:\\d+\\n$`],
    [{ ...cool, color: true }, 'readme', `^${ESC}36;1mmy-cool-module${ESC}22;39m ${ESC}33;1mdeprecated${ESC}22;39m ${ESC}0moldfunction${ESC}39m ` +
        `${ESC}36m${escape(relativeApp)}:${lineOf('lib.oldfunction()')}:\\d+${ESC}39m\\n$`],
    [{ ...cool, env: { TRACE_DEPRECATION: 'my-cool-module,othermod' } }, 'readme',
        `^<timestamp> my-cool-module deprecated oldfunction\\n {4}at [^\\n]*\\brun\\b[^\\n]* \\(${escape(APP_FILE)}:${lineOf('lib.oldfunction()')}:\\d+\\)\\n {4}at `],
    [{ ...cool, env: { NO_DEPRECATION: 'my-cool-module,othermod' } }, 'readme', '^$'],
    [{ ...cool, env: { NO_DEPRECATION: '*' } }, 'readme', '^$'],
    [cool, 'weird', '^<timestamp> my-cool-module deprecated weirdfunction args < 2 at .*\\n<timestamp> my-cool-module deprecated weirdfunction ' +
        'args < 2 at .*\\n<timestamp> my-cool-module deprecated weirdfunction non-string first arg at .*\\n$'],
    [cool, 'oldprop', '^<timestamp> my-cool-module deprecated oldprop >= 0\\.10 at '],
    [{ ...cool, listener: true }, 'readme', '^$']
];
for (const [mode, scenario, pattern] of DOCUMENTED) {
    cases++;
    const { writes, events } = JSON.parse(observe(mode, () => app[scenario](makeLib(depd, mode))));
    const written = writes.map(([chunk]) => chunk).join('');
    if (!new RegExp(pattern).test(written)) fail(`documented ${scenario} ${JSON.stringify(mode)}: wrote ${JSON.stringify(written)}`);
    if (mode.listener && !/^"DeprecationError: my-cool-module deprecated oldfunction\\n {4}at [^\\]*\brun\b[^\\]* \(/.test(events[0].stack)) {
        fail(`documented ${scenario}: emitted ${JSON.stringify(events)}`);
    }
}

/* the test suite of depd 2.0.0, as scenarios run in each mode; the libraries old, cool, new, thing,
 * multi and trace of its fixtures are the namespaces and environments of the modes */
const MODES = [
    {},
    { color: true },
    { listener: true },
    { listener: 'rename' },
    { strict: true },
    { strict: true, color: true },
    { strict: true, listener: true },
    { env: { TRACE_DEPRECATION: 'my-lib' } },
    { env: { TRACE_DEPRECATION: 'my-lib' }, color: true },
    { env: { TRACE_DEPRECATION: '*' }, listener: true, strict: true },
    { namespace: 'trace-lib-other', env: { TRACE_DEPRECATION: 'trace-lib' } },
    { namespace: 'old-lib', env: { NO_DEPRECATION: 'old-lib' } },
    { namespace: 'old-lib-other', env: { NO_DEPRECATION: 'old-lib' } },
    { namespace: 'neat-lib', env: { NO_DEPRECATION: 'cool-lib,neat-lib' } },
    { namespace: 'New-Lib', env: { NO_DEPRECATION: 'NEW-LIB' } },
    { namespace: 'thing-lib', env: { NO_DEPRECATION: 'thing-lib' }, listener: true },
    { namespace: 'multi-lib-other', env: { NO_DEPRECATION: '*', TRACE_DEPRECATION: '*' } },
    { noDeprecation: true },
    { noDeprecation: true, listener: true },
    { traceDeprecation: true },
    { traceDeprecation: true, color: true, strict: true },
    { stackTraceLimit: 1 },
    { stackTraceLimit: 0, env: { TRACE_DEPRECATION: 'my-lib' } },
    { stackTraceLimit: 25, env: { TRACE_DEPRECATION: 'my-lib' } }
];
for (const mode of MODES) {
    for (const scenario of Object.keys(app)) {
        compare(`${scenario} ${JSON.stringify(mode)}`, both((impl) => observe(mode, () => app[scenario](makeLib(impl, mode)))));
    }
}

/* the API itself */
const nonConfigurable = () => Object.defineProperty({}, 'thing', { value: 'thingie' });
const API = {
    'depd()': (impl) => impl(),
    "depd('')": (impl) => impl(''),
    'depd(0)': (impl) => impl(0),
    'depd(null)': (impl) => impl(null),
    'depd(false)': (impl) => impl(false),
    'depd(NaN)': (impl) => impl(NaN),
    shape: (impl) => {
        const deprecate = impl('shape');
        return [typeof deprecate, deprecate.name, deprecate.length, Object.keys(deprecate), deprecate._namespace, deprecate._ignored, deprecate._traced,
            Object.getPrototypeOf(deprecate._warned), deprecate.function.name, deprecate.function.length, deprecate.property.name,
            deprecate.property.length, impl.name, impl.length];
    },
    'depd(42)': (impl) => impl(42)('number namespace'),
    "depd(['my-lib'])": (impl) => impl(['my-lib'])('array namespace'),
    "depd(Symbol('x'))": (impl) => impl(Symbol('x'))('symbol namespace'),
    'function(2)': (impl) => impl('test').function(2),
    'function()': (impl) => impl('test').function(),
    'function(null)': (impl) => impl('test').function(null),
    "function('fn')": (impl) => impl('test').function('fn'),
    'function({})': (impl) => impl('test').function({}),
    'function(fn)': (impl) => {
        const wrapper = impl('test').function(function named(a, b, c) {});
        return [wrapper.name, wrapper.length, typeof wrapper.prototype, Object.keys(wrapper), describeDescriptor(Object.getOwnPropertyDescriptor(wrapper, 'length'))];
    },
    'property(2)': (impl) => impl('test').property(2),
    'property(null, x)': (impl) => impl('test').property(null, 'x'),
    "property('str', 'length')": (impl) => impl('test').property('str', 'length'),
    'property({}, blargh)': (impl) => impl('test').property({}, 'blargh'),
    'property(inherited)': (impl) => impl('test').property(Object.create({ x: 1 }), 'x'),
    'property(non-configurable)': (impl) => impl('test').property(nonConfigurable(), 'thing'),
    'property(frozen)': (impl) => impl('test').property(Object.freeze({ x: 1 }), 'x'),
    'property([], length)': (impl) => impl('test').property([], 'length'),
    'property(fn, name)': (impl) => {
        const fn = function fn() {};
        const result = impl('test').property(fn, 'name');
        return [result, describeDescriptor(Object.getOwnPropertyDescriptor(fn, 'name'))];
    },
    'property(obj, 0)': (impl) => {
        const obj = ['zero'];
        impl('test').property(obj, 0, 'index');
        return [obj[0], describeDescriptor(Object.getOwnPropertyDescriptor(obj, '0'))];
    }
};
for (const [what, fn] of Object.entries(API)) compare(what, both((impl) => observe({}, () => fn(impl))));

/* random: the namespace lists of NO_DEPRECATION and TRACE_DEPRECATION, and sequences of calls in random modes */
const NAMES = ['my-lib', 'MY-LIB', 'My-Lib', 'my', 'lib', 'my-lib-other', 'other', '*', '**', 'K', 'k', '\u212a', '\u0130', 'i\u0307', '\u00df', 'SS', ''];
const SEPARATORS = [',', ' ', ', ', ' ,', ',,', '  ', ', ,', ';', '\t', '\n', '+', ''];
const NAMESPACES = [...NAMES.filter(Boolean), 'my lib', 'a,b', 42, true, ['my-lib'], { toString: () => 'my-lib' }];
const list = () => {
    let str = '';
    for (let n = Math.floor(random() * 4); n > 0; n--) str += pick(SEPARATORS) + pick(NAMES);
    return str;
};
const NAMESPACE_ROUNDS = 20000 * SCALE;
for (let round = 0; round < NAMESPACE_ROUNDS; round++) {
    const roll = random();
    const mode = { env: { NO_DEPRECATION: list(), TRACE_DEPRECATION: list() }, noDeprecation: roll < 0.05, traceDeprecation: roll > 0.95 };
    const namespace = pick(NAMESPACES);
    const call = round % 8 === 0;
    compare(`namespace ${String(namespace)} ${JSON.stringify(mode)}`, both((impl) => observe(mode, () => {
        const deprecate = impl(namespace);
        if (call) deprecate('message');
        return [deprecate._ignored, deprecate._traced];
    })));
}
const STEPS = Object.keys(app).filter((name) => name !== 'oldfnRapid');
const SEQUENCE_ROUNDS = 2000 * SCALE;
for (let round = 0; round < SEQUENCE_ROUNDS; round++) {
    const mode = pick(MODES);
    const steps = [];
    for (let n = 1 + Math.floor(random() * 8); n > 0; n--) steps.push(pick(STEPS));
    compare(`sequence ${steps.join(' ')} ${JSON.stringify(mode)}`, both((impl) => observe(mode, () => {
        const lib = makeLib(impl, mode);
        return steps.map((step) => outcome(() => app[step](lib)));
    })));
}

console.log(`depd: ${cases} cases, ${failures ? `${failures} differ` : 'all equal'}`);
process.exitCode = failures ? 1 : 0;
