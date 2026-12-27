'use strict';

/* src/express/router-path.js against path-to-regexp@8.4.2, and for RegExps, arrays and the options of a router
 * against the layers of router@2.3.0: patterns of every form, valid and not, and paths made from them that match,
 * nearly match or do not. Compared: the errors of compiling, the RegExp and the names of the parameters, and for
 * each path the match, its params (prototype and order too) and the errors of decoding. test(), prefix() and
 * params() of a compiled path, and what the router tells layers apart by, have to agree with that match.
 * CHECK_SEED picks another sequence */

const path = require('path');
const { random, Check, VOLUME } = require('./differential');
const { compile, STATIC, PATTERN } = require('../../../src/express/router-path');
const Layer = require('../../../src/express/router-layer');

const router = require.resolve('router', { paths: [require.resolve('express', { paths: [path.join(__dirname, '..')] })] });
const pathToRegexp = require(require.resolve('path-to-regexp', { paths: [router] }));
const RouterLayer = require(path.join(path.dirname(router), 'lib/layer.js'));

const check = new Check('router-path');
const next = random(Number(process.env.CHECK_SEED) || 0x9A7E);

/* ---- what is compared ---- */

/* The classes of the errors are private to each side */
const outcome = (fn) => {
    try {
        return fn();
    } catch (err) {
        return { thrown: err.name, message: err.message, status: err.status, originalPath: err.originalPath, isTypeError: err instanceof TypeError };
    }
};
const found = (match) => match && { path: match.path, params: match.params };

/* what the Layer of router 2 has path-to-regexp decode with */
const decode = (value) => {
    try {
        return value.indexOf('%') === -1 ? value : decodeURIComponent(value);
    } catch (err) {
        err.message = `Failed to decode param '${value}'`;
        err.status = 400;
        throw err;
    }
};

const isOpenTo = ({ head, open }, p) => {
    const start = p.slice(0, head.length);
    const sameStart = start === head || new RegExp(`^${head.replace(/[^\w]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}$`, 'i').test(start);
    return sameStart && (open || p.length === head.length || p[head.length] === '/');
};

function comparePattern(pattern, options, paths) {
    const label = `${JSON.stringify(pattern)} ${JSON.stringify(options)}`;
    let expected;
    let compiled;
    const isValid = check.compare(`compile ${label}`,
        () => outcome(() => { expected = pathToRegexp.match(pattern, { ...options, decode }); }),
        () => outcome(() => { compiled = compile(pattern, options); }));
    if (!isValid || expected === undefined) return;
    if (compiled.kind === PATTERN) {
        const { regexp, keys } = pathToRegexp.pathToRegexp(pattern, options);
        check.compare(`RegExp of ${label}`, () => [String(regexp), keys.map(({ name }) => name)],
            () => [String(compiled.regexp), compiled.keys.map(({ param, wildcard }) => param ?? wildcard)]);
    } else {
        check.ok(`${label} has no parameters`, compiled.kind === STATIC && !/[:*]/.test(pattern.replace(/\\./g, '')));
    }
    for (const p of paths) {
        const at = `${label} on ${JSON.stringify(p)}`;
        const match = outcome(() => found(expected(p)));
        check.compare(`match ${at}`, () => match, () => outcome(() => found(compiled.match(p))));
        check.compare(`test ${at}`, () => match !== false, () => compiled.test(p));
        if (match === false) {
            check.compare(`prefix ${at}`, () => null, () => compiled.prefix(p));
            continue;
        }
        check.ok(`the head of ${at}`, isOpenTo(compiled, p));
        if (match.thrown !== undefined) continue;
        check.compare(`prefix ${at}`, () => match.path, () => compiled.prefix(p));
        if (!p.includes('%')) check.compare(`params ${at}`, () => match.params, () => compiled.params(p));
    }
}

/* ---- patterns, and paths made from them ---- */

const TEXTS = ['a', 'b', 'users', 'Users', 'me', '.', '-', '--', '.json', '@', '~', ' ', '%20', '\\:', '\\*', '\\{', '\\\\', '\\a', '/', '/', '/', '//', '1', 'é', 'É', 'ß', 'K', '\u212a', 'ſ', 's', 'İ', 'ı', 'Σ', 'ς', '😀', '\n', '|', '^', '$', '#', ',', ';', '=', '&', '<', '>', '_', "'"];
const PARAMS = [':id', ':a', ':b', ':$x', ':_', ':名前', ':"two words"', ':"a\\"b"', ':__proto__', ':constructor', ':id2'];
const WILDCARDS = ['*all', '*rest', '*"all of it"', '*a'];
const VALUES = ['1', 'x', 'me', 'a-b', 'a.b', 'a/b', 'a/b/c', '', '/', '%20', '%2F', 'a%2Fb/%C3%A9', '%', '%zz', '%E0%A4%A', 'é', '😀', '\n', 'x\u2028y', '-', '.', 'users', ':id', 'toString'];

function randomPattern(depth = 0) {
    let pattern = depth === 0 && next.chance(0.9) ? '/' : '';
    for (let n = next.int(depth === 0 ? 7 : 4) + depth; n > 0; n--) {
        const kind = next();
        if (kind < 0.5) pattern += next.pick(TEXTS);
        else if (kind < 0.6) pattern += '/';
        else if (kind < 0.8) pattern += (next.chance(0.8) ? next.pick(['/', '-', '.']) : '') + next.pick(PARAMS);
        else if (kind < 0.9) pattern += (next.chance(0.8) ? next.pick(['/', '-', '.']) : '') + next.pick(WILDCARDS);
        else if (depth < 3) pattern += `{${randomPattern(depth + 1)}}`;
    }
    return pattern;
}

/* With something in it that has a meaning, or had one in path-to-regexp 6 */
function damaged(pattern) {
    const at = next.int(pattern.length + 1);
    const added = next.chance(0.8) ? next.pick([':', '*', '{', '}', '(', ')', '[', ']', '+', '?', '!', '\\', '"', ':"', '*"', '(\\d+)', ':1', ': ']) : '';
    return pattern.slice(0, at) + added + pattern.slice(at + next.int(2));
}

const otherCase = (text) => [...text].map((c) => (next.chance(0.5) ? c.toUpperCase() : c.toLowerCase())).join('');

function randomPath(pattern) {
    let p = pattern.replace(/\\(.)|[:*](?:"(?:\\.|[^"\\])*"|[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*)|\{[^{}]*\}/gsu,
        (token, escaped) => (escaped !== undefined ? escaped : token[0] === '{' ? (next.chance(0.5) ? randomPath(token.slice(1, -1)) : '') : next.pick(VALUES)));
    p = p.replace(/[{}]/g, '');
    const change = next();
    if (change < 0.15) p = otherCase(p);
    else if (change < 0.25) p += '/';
    else if (change < 0.3) p += next.pick(['/x', '//', 'x', '?a', '\n']);
    else if (change < 0.4) p = p.slice(0, next.int(p.length + 1));
    else if (change < 0.45) p = p.replace('/', next.pick(['', '//']));
    else if (change < 0.5) p = p.slice(1);
    /* the bit between upper and lower case, also where it is not that: "@" and "`", "^" and "~" */
    else if (change < 0.6 && p !== '') p = p.replace(next.pick([...p]), (c) => String.fromCharCode(c.charCodeAt(0) ^ 0x20));
    return p;
}

const randomOptions = () => ({ sensitive: next.pick([undefined, false, true]), end: next.chance(0.6), trailing: next.chance(0.7) });

/* what path-to-regexp and Express show in their documentation, and the edges of the syntax */
const DOCUMENTED = ['', '/', '//', '/foo', '/foo/', '/:foo/:bar', '/*splat', '/users{/:id}/delete', '/:"with spaces"', '/caf\u00e9', '/user/:userId(\\d+)', '/:file.:ext', '/:from-:to', '/*path.:ext',
    '/{*splat}', '/a{b}c{d}', '/{:a}{-:b}', '/{a{b{c}}}', '/:a*b', '/:a:b', '/*a*b', '/:a{:b}', '{', '}', '/{a', '/a}', '/:', '/*', '/:"a', '/:""', '/:1', '\\', '/\\', '/a?', '/a+', '/(a)', '/[a]', '/a!', '/:a-:b-:c', '/:a-*b-:c', '/*a-:b',
    '/*a/*b', '/*a/x/*b', `/${'{a}'.repeat(8)}`, `/${'{a}'.repeat(9)}`, `/${'{a}'.repeat(30)}`, `/${'{/:a}'.repeat(9)}`, `/:a:b${'{a}'.repeat(9)}`, `/${'{a}'.repeat(9)}{:a:b}`, `/${'{a{b}}'.repeat(9)}`, 'foo', ':a', '*a', '{:a}', '/:a/', '/:a//:b'];
for (const pattern of DOCUMENTED) {
    const paths = Array.from({ length: 30 }, () => randomPath(pattern)).concat('', '/', '//', '/foo', '/foo/', '/FOO', '/foo/bar', '/foo/bar/', 'foo');
    for (const sensitive of [false, true]) for (const end of [false, true]) for (const trailing of [false, true]) comparePattern(pattern, { sensitive, end, trailing }, paths);
}

for (let i = Math.round(6000 * VOLUME); i > 0; i--) {
    const pattern = next.chance(0.15) ? damaged(randomPattern()) : randomPattern();
    comparePattern(pattern, randomOptions(), Array.from({ length: 12 }, () => randomPath(pattern)));
}

/* ---- layers: RegExps, arrays, strict and not ---- */

const REGEXPS = [/^\/a/, /^\/a(\d+)?/i, /\/b$/, /^\/users\/(?<id>[^/]+)(?:\/(\w+))?/, /^\/(a|b)\/(.*)$/, /b/, /(?:)/, /^\/(?=a)(?!ab)(\w+)/, /(?<a>\d)|(?<b>\w)/, /^\/(\w+)/g, /\/(\d+)/y, /^\/(?<__proto__>\w+)/, /^\/\((\w)\)/, /^(?:\/(\w+)){2}/];
const randomLayerPath = () => {
    const kind = next();
    if (kind < 0.25) return next.pick(REGEXPS);
    if (kind < 0.6) return randomPattern();
    return Array.from({ length: next.int(4) }, () => (next.chance(0.1) ? [randomPattern(), [next.pick(REGEXPS)]] : randomLayerPath()));
};
const handler = () => {};
/* RegExps with the flags "g" and "y" keep state: each side has its own */
const own = (value) => (value instanceof RegExp ? new RegExp(value) : Array.isArray(value) ? value.map(own) : value);

for (let i = Math.round(4000 * VOLUME); i > 0; i--) {
    const given = randomLayerPath();
    const options = { sensitive: next.chance(0.3), strict: next.chance(0.3), end: next.chance(0.6) };
    const label = `layer of ${String(given)} ${JSON.stringify(options)}`;
    let expected;
    let layer;
    const isValid = check.compare(label,
        () => outcome(() => { expected = new RouterLayer(own(given), options, handler); }),
        () => outcome(() => { layer = new Layer(own(given), options, handler); }));
    if (!isValid || expected === undefined) continue;
    const strings = [given].flat(Infinity).filter((each) => typeof each === 'string');
    const paths = Array.from({ length: 8 }, () => (strings.length !== 0 && next.chance(0.8) ? randomPath(next.pick(strings)) : next.pick(['/a', '/a12', '/ab', '/b', '/a/b', '/B/x', '/users/5/x', '/(a)', '', '/%zz/', '/x/%'])));
    for (const p of [null, undefined, ...paths]) {
        const [theirs, ours] = [expected, layer].map((each) => () => outcome(() => {
            const match = each.match(p);
            return match && { path: match.path, params: match.params, keys: match.keys, pattern: String(match.pattern) };
        }));
        check.compare(`${label} on ${JSON.stringify(p)}`, theirs, ours);
    }
}

check.done();
