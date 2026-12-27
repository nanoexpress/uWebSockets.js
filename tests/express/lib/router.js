/* Differential check of the routing of src/express (router.js, router-route.js, router-layer.js, router-path.js)
 * against Express 5.3.0 and the router module that it resolves (npm install in tests/express first).
 *
 * Seeded random routers are built twice, from one description, and sent the same requests: nested routers with the
 * three options, mount paths, middleware and routes with every form of path, param callbacks, and handlers that
 * call next() in all its forms, early, late, twice or never, fail, answer, rewrite req.url, req.method or
 * req.params, and change the stacks while a request is served; some have their layers wrapped, as tracing tools do.
 * Compared per request: which handlers ran, in which order and whether before or after handle() returned, what each
 * of them saw (params, url, baseUrl, originalUrl, path, route, the error), and how it ended.
 *   1. routers called directly, on objects and on the requests of this package, with urls no client would send
 *   2. applications served over HTTP, where status, body and Allow are compared as well
 *   3. the errors for bad arguments, and what routers, routes and layers look like from outside
 *
 * CHECK_SEED picks another sequence, CHECK_VOLUME=<n> multiplies the random volume */

const path = require('path');
const http = require('http');
const Module = require('module');
const { inspect, isDeepStrictEqual } = require('util');
const { random, VOLUME } = require('./differential');

const ROOT = path.join(__dirname, '../../..');
/* the layer in src runs on the uWS built in dist */
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (...args) {
    const file = resolveFilename.apply(this, args);
    return file === path.join(ROOT, 'src/index.js') ? path.join(ROOT, 'dist/index.js') : file;
};
process.env.NODE_ENV = 'production';
/* what the final handlers log */
console.error = () => {};

const npmExpress = require.resolve('express', { paths: [path.join(__dirname, '..')] });
const reference = { Router: require(require.resolve('router', { paths: [npmExpress] })) };
const inHouse = { Router: require('../../../src/express/router') };
const { IncomingMessage } = require('../../../src/express/http');

const SEED = Number(process.env.CHECK_SEED) || 1;
const rnd = random(SEED);
const { int, pick, chance } = rnd;

/* ---- random descriptions ---- */

const PATHS = ['/', '/', '/a', '/a/b', '/a/c', '/ab', '/abc', '/A', '/a/', '/a/b/', '/users', '/users/me', '/item1', '/item2', '/item10',
    '/:id', '/users/:id', '/users/:id', '/users/:id/posts', '/users/:id/posts/:post', '/:a/:b', '/:id/:id', '/a/:id', '/x:id', '/x:id/y', '/:a-:b', '/:a.:b/c',
    '/*all', '/a/*rest', '/a/*rest/b', '/:id/*rest', '/a{/:id}', '/users{/:id}/edit', '{/:a}/b', '/a{b}c', '{*any}', '/:"two words"/x', '/a\\:b', '/é', '/É/:id',
    '', 'a', '//', '/a//b', '/%61',
    /^\/a/, /^\/a(\d+)?/i, /\/b$/, /^\/users\/(?<id>[^/]+)(?:\/(\w+))?/, /^\/(a|b)\/(.*)$/, /b/, /(?:)/, /^\/a\//, /^\/(\w+)/g, /\/(\d+)/y];
const MOUNTS = ['/', '/', '/', '/a', '/a', '/a/b', '/users', '/users/:id', '/:id', '/:a/:b', '/x:id', '/a{/:id}', '/*all', '/a/', '/A', '', ['/a', '/users/:id'], /^\/a/, /^\/users\/(\d+)/, /\/b/];
const METHODS = ['get', 'get', 'get', 'get', 'post', 'put', 'head', 'options', 'all', 'm-search'];
const NAMES = ['id', 'id', 'a', 'b', 'post', 'all', 'rest', '0', 'two words'];

/* with few paths, a request passes several layers that find the same parameters */
const FEW_PATHS = ['/users/:id', '/users/:id', '/:a/:id', '/:id/*rest'];
const randomPath = (paths) => (chance(0.06) ? [pick(paths), [pick(paths), pick(paths)]] : pick(paths));
let ids = 0;

/* What a handler does: `act` once called, `read` whether it looks at req.params, `late` whether it looks at the
 * request again after it acted. `arity` is the number of its parameters: four make an error handler */
function randomHandler(role) {
    const act = pick({
        middleware: ['next', 'next', 'next', 'next', 'next', 'next', 'next', 'next', 'next later', 'next after a promise', 'twice', 'twice later', 'error', 'route', 'router', 'throw', 'reject',
            'reject nothing', 'resolve', 'end', 'url', 'url', 'method', 'params', 'define params', 'push', 'remove', 'replace', 'other stack', 'nothing'],
        route: ['next', 'next', 'next', 'end', 'end', 'end', 'end', 'end', 'route', 'router', 'error', 'throw', 'reject', 'next later', 'twice', 'twice later', 'next after a promise', 'url', 'define params', 'push handler', 'push'],
        error: ['next', 'next', 'error', 'error', 'error', 'end', 'throw', 'reject', 'route', 'router', 'twice'],
        param: ['next', 'next', 'next', 'next', 'next later', 'error', 'throw', 'reject', 'route', 'router', 'set', 'set', 'url'],
    }[role]);
    /* one with two parameters calls req.next, the next() of the router. A route of this package hands the same
     * function to its only handler: with req.next too a handler added after it runs, and "route" ends with undefined
     * where the original passes null */
    const own = role === 'route' && (act === 'push handler' || act === 'route');
    const arity = role === 'error' ? 4 : role === 'param' ? 5 : own ? 3 : pick([3, 3, 3, 3, 3, 0, 2, 4]);
    return { id: ids++, act, arity, read: chance(0.6), late: chance(0.2), url: randomUrl() };
}

const some = (min, max, make) => Array.from({ length: min + int(max - min + 1) }, make);

function randomRouter(depth, paths = chance(0.1) ? FEW_PATHS : PATHS) {
    const layers = some(0, depth === 0 ? 9 : 5, () => {
        const kind = rnd();
        if (kind < 0.3) return { kind: 'use', path: chance(0.6) ? undefined : pick(MOUNTS), handlers: some(1, 2, () => randomHandler('middleware')) };
        if (kind < 0.38) return { kind: 'use', path: chance(0.8) ? undefined : pick(MOUNTS), handlers: [randomHandler('error')] };
        if (kind < 0.55 && depth < 3) return { kind: 'mount', path: chance(0.2) ? undefined : pick(MOUNTS), router: randomRouter(depth + 1, paths) };
        return { kind: 'route', path: randomPath(paths), verbs: some(chance(0.04) ? 0 : 1, 2, () => ({ method: pick(METHODS), handlers: some(1, 2, () => randomHandler(chance(0.1) ? 'error' : 'route')) })) };
    });
    /* many routes next to each other, as applications have them */
    if (chance(0.1)) for (let i = 0; i < 30; i++) layers.splice(int(layers.length + 1), 0, { kind: 'route', path: pick(['/item', '/a/', '/users/', '/']) + i, verbs: [{ method: 'get', handlers: [randomHandler('route')] }] });
    /* more layers than next() passes without a break */
    if (chance(0.02)) for (let i = 0; i < 130; i++) layers.unshift({ kind: 'use', path: undefined, handlers: [{ id: ids++, act: 'next', arity: chance(0.95) ? 3 : 4, read: false, late: false }] });
    return {
        options: { caseSensitive: chance(0.3), strict: chance(0.3), mergeParams: chance(0.4) },
        params: some(0, chance(0.4) ? 2 : 0, () => ({ name: paths === FEW_PATHS ? 'id' : pick(NAMES), handler: randomHandler('param') })),
        layers,
        wrapped: chance(0.1) ? pick(['handle', 'match', 'layer']) : undefined,
    };
}

const VALUES = ['1', '17', 'me', 'b', 'x', 'a.b', 'a-b', '%20', 'a%2Fb', '%zz', '%', 'ä', '%C3%A9', 'é', ':', '42abc', ''];
const ODD_URLS = ['', '?', '?a', '*', 'a', '//', '//a', '/a b', '/a#b', '/a/b c?d', '/a\\b', '/a\tb', ' /a', '/a?b c', '/{a}?x y', '/"a"', 'http://host/a/b?c', 'http://host', 'http://host?/a', 'http://h/', 'ws://h/a/', '/Ł', '/a/ '];

/* A path that a description may match, with everything around it that should not matter or should */
function randomUrl() {
    if (chance(0.05)) return pick(ODD_URLS);
    let url = '';
    for (const p of some(1, 3, () => pick(chance(0.5) ? MOUNTS : PATHS))) {
        const text = typeof p === 'string' ? p : pick(['/a', '/a1', '/users/5', '/b', '/a/b', '/users/5/x']);
        url += text.replace(/\\/g, '').replace(/[{}]/g, () => '').replace(/[:*]("[^"]*"|\w+)/g, () => pick(VALUES)).replace(/\/$/, '');
    }
    if (chance(0.1)) url = url.toUpperCase();
    if (chance(0.15)) url += '/';
    if (chance(0.05)) url += pick(['/x', '//', '/./a']);
    if (chance(0.2)) url += pick(['?', '?a=1', '?a=/b', '?x?y', '?%zz']);
    return url === '' || url[0] === '?' ? `/${url}` : url;
}

const randomRequest = () => ({ url: randomUrl(), method: pick(['GET', 'GET', 'GET', 'GET', 'GET', 'HEAD', 'POST', 'OPTIONS', 'PUT', 'M-SEARCH']), own: chance(0.7), pause: chance(0.3), before: pick([undefined, undefined, undefined, { parent: 'p', 0: 'zero' }]) });

/* ---- what a handler sees and does ---- */

const copy = (value) => {
    if (value === undefined || value === null || typeof value !== 'object') return value;
    return { prototype: Object.getPrototypeOf(value) === null ? 'null' : 'object', entries: Object.entries(value) };
};
const describe = (err) => (err instanceof Error ? `${err.name}: ${err.message} ${err.status}` : String(err));
/* RegExps with the flags "g" and "y" change with each match, also after a log was taken: it keeps their text */
const pathOf = (p) => (p instanceof RegExp ? `RegExp ${p}` : Array.isArray(p) ? p.map(pathOf) : p);

function look(req, read) {
    return [req.url, req.baseUrl, req.originalUrl, req.path, req.method, req.route && pathOf(req.route.path), req.route && Object.keys(req.route.methods), read ? copy(req.params) : 'unread'];
}

const answered = (req, res, text) => {
    req.log.push(['end', text]);
    if (res.writableEnded) return;
    if (!res.headersSent) res.statusCode = 200 + (text.length % 5);
    res.end(text);
};

function perform({ id, act, read, late, url }, context, req, res, next, value) {
    const failure = () => Object.assign(new Error(`error of ${id}`), id % 3 === 0 ? { status: 418 } : undefined);
    const again = () => {
        if (late) req.log.push([id, 'late', ...look(req, true)]);
    };
    const { router, Router } = context;
    const extra = (name) => function added(request, response, proceed) {
        request.log.push([id, name, ...look(request, true)]);
        proceed();
    };
    switch (act) {
        case 'next': next(); break;
        case 'next later': setImmediate(next); break;
        case 'next after a promise': return Promise.resolve().then(() => { next(); again(); });
        case 'twice': next(); next(); break;
        case 'twice later': next(); setImmediate(next); break;
        case 'error': next(failure()); break;
        case 'route': next('route'); break;
        case 'router': next('router'); break;
        case 'throw': throw failure();
        case 'reject': return Promise.reject(failure());
        case 'reject nothing': return Promise.reject();
        case 'resolve': return Promise.resolve('value');
        case 'end': answered(req, res, `answer of ${id}`); break;
        case 'url': req.url = url; next(); break;
        /* over HTTP not for HEAD: whether the answer has a body is up to the server */
        case 'method': if (req.method !== 'HEAD' || !req.isServed) req.method = 'POST'; next(); break;
        case 'params': req.params = { set: id }; next(); break;
        /* as the validator celebrate does it: the attributes of the property stay as they are */
        case 'define params': Object.defineProperty(req, 'params', { value: { defined: id } }); again(); next(); break;
        case 'set': req.params[value[1]] = `${value[0]}!`; next(); break;
        /* a request changes the stack at most once: every request of a router finds it as the reference has it */
        case 'push':
            if (!req.changed) { req.changed = true; router.use(extra('pushed')); router.get('/:id', extra('pushed route')); }
            next();
            break;
        case 'remove':
            if (!req.changed) { req.changed = true; router.stack.splice(id % (router.stack.length + 1), 1); }
            next();
            break;
        case 'replace':
            if (!req.changed && router.stack.length !== 0) { req.changed = true; router.stack[id % router.stack.length] = new Router().use(extra('replacement')).stack[0]; }
            next();
            break;
        case 'other stack':
            if (!req.changed) { req.changed = true; router.stack = router.stack.slice(id % 3).reverse(); }
            next();
            break;
        /* not in a router with a handler that calls next() again later. The only handler of a route of this package is
         * given the next() of the router: called again later by that handler, it does not come back to the route to
         * find the handler added meanwhile; called again by another handler while the request is in the route, it does */
        case 'push handler':
            if (!req.changed && req.route && !context.callsAgain) { req.changed = true; req.route.get(extra('added handler')); }
            next();
            break;
        case 'nothing': break;
    }
    again();
    return undefined;
}

/* A function with the number of parameters that the router looks at */
function handlerOf(description, context) {
    const { id, act, read, arity } = description;
    const called = (kind, err, req, res, next, value) => {
        req.log.push([id, kind, err === undefined ? undefined : describe(err), value, ...look(req, read)]);
        return perform(description, context, req, res, next, value);
    };
    const handler = {
        5: (req, res, next, value, name) => called('param', undefined, req, res, next, [value, name]),
        4: (err, req, res, next) => called('error', err, req, res, next),
        3: (req, res, next) => called('handler', undefined, req, res, next),
        2: (req, res) => called('two', undefined, req, res, req.next),
        0: (...args) => called('rest', undefined, ...args),
    }[arity];
    return Object.defineProperty(handler, 'name', { value: arity === 2 ? '' : `handler ${id}` });
}

const handlersOf = ({ handlers = [], verbs = [] }) => handlers.concat(verbs.flatMap((verb) => verb.handlers));

function build(description, Router, router = new Router(description.options)) {
    const callsAgain = description.layers.some((layer) => handlersOf(layer).some(({ act }) => act === 'twice later'));
    const context = { router, Router, callsAgain };
    const handlers = (list) => list.map((each) => handlerOf(each, context));
    const on = (p) => (p === undefined ? [] : [p]);
    for (const { name, handler } of description.params) router.param(name, handlerOf(handler, context));
    for (const layer of description.layers) {
        if (layer.kind === 'use') {
            router.use(...on(layer.path), ...handlers(layer.handlers));
        } else if (layer.kind === 'mount') {
            router.use(...on(layer.path), build(layer.router, Router));
        } else {
            const route = router.route(layer.path);
            for (const { method, handlers: list } of layer.verbs) route[method](...handlers(list));
        }
    }
    if (description.wrapped) router.stack.forEach((layer, i) => { if (i % 2 === 0) wrap[description.wrapped](layer, router.stack, i); });
    return router;
}

/* What tracing tools do to layers */
const wrap = {
    handle(layer) {
        const { handle } = layer;
        layer.handle = handle.length > 3
            ? function traced(err, req, res, next) { req.log.push('traced'); return handle(err, req, res, next); }
            : function traced(req, res, next) { req.log.push('traced'); return handle(req, res, next); };
    },
    match(layer) {
        const { match } = layer;
        layer.match = function traced(p) { return p.length % 3 === 0 ? { params: { id: 'any path' }, path: '', keys: ['id'] } : match.call(this, p); };
    },
    layer(layer, stack, i) {
        const { handle, name, route, rawPath, slash, matchers } = layer;
        const calls = ['match', 'handleRequest', 'handleError'].map((method) => [method, (...args) => layer[method](...args)]);
        stack[i] = { handle, name, route, rawPath, slash, matchers, ...Object.fromEntries(calls) };
    },
};

/* RegExps with the flags "g" and "y" keep state: each side starts anew */
const fresh = (description) => structuredClone(description);

/* ---- comparing ---- */

let cases = 0;
let failures = 0;
function compare(what, expected, found) {
    cases++;
    if (isDeepStrictEqual(expected, found) || ++failures > 10) return;
    console.log(`different: ${what}`);
    const [left, right] = [expected, found].map((value) => (Array.isArray(value) ? value : [value]));
    const at = left.findIndex((entry, i) => !isDeepStrictEqual(entry, right[i]));
    const first = at === -1 ? left.length : at;
    for (const i of first === 0 ? [0] : [first - 1, first]) {
        console.log(`  ${i} router   ${inspect(left[i], { breakLength: Infinity, depth: 6 })}`);
        console.log(`  ${i} in-house ${inspect(right[i], { breakLength: Infinity, depth: 6 })}`);
    }
}

/* A param callback that goes on when its request is over finds no req.params: what nobody catches is compared, too.
 * Bun ends the process on a rejection nobody handles unless it is listened to */
let uncaught = [];
process.on('uncaughtException', (err) => uncaught.push(describe(err)));
process.on('unhandledRejection', (err) => uncaught.push(describe(err)));
const takeUncaught = () => [uncaught, uncaught = []][0];

const turns = (n) => new Promise((done) => {
    const turn = () => (n-- === 0 ? done() : setImmediate(turn));
    turn();
});

/* ---- 1. routers called directly ---- */

async function sendDirectly(description, requests, { Router }, isInHouse) {
    const router = build(fresh(description), Router);
    const logs = [];
    for (const { url, method, own, pause, before } of requests) {
        const req = isInHouse && own ? new IncomingMessage() : {};
        const log = req.log = [];
        logs.push(log);
        Object.assign(req, { url, method, params: before && { ...before } });
        const res = {
            setHeader: (name, value) => log.push(['header', name, value]),
            end: (body) => log.push(['body', body]),
        };
        const done = (err) => log.push(['done', describe(err), req.next, ...look(req, true)]);
        try {
            router.handle(req, res, done);
        } catch (err) {
            log.push(['thrown', describe(err)]);
        }
        log.push('returned');
        /* the next request comes while this one, and those before, are still on their way, or not */
        if (pause) await turns(3);
    }
    await turns(60);
    logs.push(takeUncaught());
    return logs;
}

async function checkRouters(count) {
    let sent = 0;
    for (let i = 0; i < count; i++) {
        const description = randomRouter(0);
        const requests = some(10, 30, randomRequest);
        const expected = await sendDirectly(description, requests, reference, false);
        const found = await sendDirectly(description, requests, inHouse, true);
        for (let r = 0; r < requests.length; r++) {
            compare(`router ${i} of seed ${SEED}, request ${r}: ${requests[r].method} ${JSON.stringify(requests[r].url)}`, expected[r], found[r]);
        }
        compare(`what nobody caught, router ${i} of seed ${SEED}`, expected.at(-1), found.at(-1));
        sent += requests.length;
    }
    return sent;
}

/* ---- 2. applications over HTTP ---- */

function listen(express, description, logs) {
    const app = express();
    app.set('case sensitive routing', description.options.caseSensitive);
    app.set('strict routing', description.options.strict);
    app.use((req, res, next) => {
        req.log = logs[req.headers['x-request']];
        req.isServed = true;
        next();
    });
    build(fresh(description), express.Router, app.router);
    return new Promise((done, failed) => {
        const server = app.listen(0, '127.0.0.1', (err) => (err ? failed(err) : done(server)));
    });
}

function request(port, { url, method }, index) {
    return new Promise((done) => {
        const req = http.request({ port, host: '127.0.0.1', path: url, method, agent: false, headers: { 'x-request': index } }, (res) => {
            let body = '';
            res.setEncoding('latin1').on('data', (chunk) => { body += chunk; }).on('end', () => {
                clearTimeout(timer);
                done([res.statusCode, body, res.headers.allow]);
            });
        });
        /* a handler that does nothing leaves the request open; the first answers of a process on a busy machine
         * take long */
        const timer = setTimeout(() => req.destroy(), 1000);
        req.on('error', () => {
            clearTimeout(timer);
            done(['no answer']);
        });
        req.end();
    });
}

/* Answers of handlers alone: those that leave a request open take the time of the timeout */
function answering(description) {
    const visit = ({ layers, params }) => {
        const all = [...params.map(({ handler }) => handler)];
        for (const layer of layers) {
            if (layer.router) all.push(...visit(layer.router));
            all.push(...handlersOf(layer));
        }
        return all;
    };
    for (const handler of visit(description)) if (['nothing', 'resolve'].includes(handler.act)) handler.act = 'end';
    return description;
}

async function checkApplications(count) {
    const npm = require(npmExpress);
    let own;
    try {
        own = require('../../../src/express');
    } catch (err) {
        console.log(`router: no applications over HTTP, the addon does not load: ${err.message.split('\n')[0]}`);
        return 0;
    }
    let sent = 0;
    for (let i = 0; i < count; i++) {
        const description = answering(randomRouter(0));
        /* urls that a client can send, and that Bun, which answers requests with a URL, leaves as they are */
        const requests = some(20, 60, randomRequest).filter(({ url }) => url[0] === '/' && !url.includes('#') && new URL(`http://h${url}`).href === `http://h${url}`);
        const sides = [];
        for (const express of [npm, own]) {
            const logs = requests.map(() => []);
            const server = await listen(express, description, logs);
            const answers = [];
            for (let r = 0; r < requests.length; r++) answers.push(await request(server.address().port, requests[r], r));
            server.close();
            server.closeAllConnections();
            takeUncaught();
            sides.push(requests.map((_, r) => [...logs[r], answers[r]]));
        }
        for (let r = 0; r < requests.length; r++) {
            compare(`application ${i} of seed ${SEED}, request ${r}: ${requests[r].method} ${requests[r].url}`, sides[0][r], sides[1][r]);
        }
        sent += requests.length;
    }
    return sent;
}

/* ---- 3. arguments, and how it looks from outside ---- */

const outcome = (fn) => {
    try {
        return ['result', fn()];
    } catch (err) {
        return ['error', err.name, err.message.replace(/; visit .*/, '')];
    }
};

const noop = () => {};
const ARGUMENTS = [undefined, null, 0, 1, '', 'text', '/a', '/:', '/*', '/(a)', '/a?', '/{a', '/:a:b', true, {}, [], [[]], [noop], [noop, 'text'], ['/a', noop], [[], noop], noop, /a/, Symbol.iterator && 5n];
const CALLS = [
    ...ARGUMENTS.flatMap((a) => [
        (Router) => new Router().use(a),
        (Router) => new Router().use('/', a),
        (Router) => new Router().use(a, noop),
        (Router) => new Router().get(a),
        (Router) => new Router().get('/', a),
        (Router) => new Router().all('/', noop, a),
        (Router) => new Router().route(a),
        (Router) => new Router().route('/').post(a),
        (Router) => new Router().route('/').all(a),
        (Router) => new Router().param(a),
        (Router) => new Router().param('id', a),
        (Router) => new Router().param(a, noop),
        (Router) => new Router().handle({ url: '/', method: 'GET' }, {}, a),
    ]),
    (Router) => new Router().use(),
    (Router) => new Router().get('/'),
    (Router) => new Router().route('/').get(),
    (Router) => new Router().param(),
];

/* What tools that list routes, and tracing tools, read */
function shape(router) {
    return {
        options: [router.caseSensitive, router.strict, router.mergeParams],
        keys: Object.keys(router).filter((key) => !key.startsWith('_')),
        params: Object.entries(router.params).map(([name, list]) => [name, list.length]),
        type: [typeof router, router.length, router.name],
        stack: router.stack.map((layer) => ({
            name: layer.name, slash: layer.slash, rawPath: String(layer.rawPath), handle: [typeof layer.handle, layer.handle.length], matchers: layer.matchers.length,
            route: layer.route && {
                path: String(layer.route.path), methods: { ...layer.route.methods }, prototype: Object.getPrototypeOf(layer.route.methods),
                stack: layer.route.stack.map((each) => [each.name, each.method, each.slash, each.handle.length]),
            },
            nested: Array.isArray(layer.handle.stack) ? shape(layer.handle) : undefined,
        })),
        list: router.listRoutes().map(({ path: p, methods, router: nested }) => [String(p), methods, nested && nested.stack.length]),
    };
}

function matches(router, paths) {
    return router.stack.flatMap((layer) => paths.map((p) => outcome(() => {
        const found = layer.match(p);
        return found && { params: copy(found.params), path: found.path, keys: found.keys, pattern: String(found.pattern) };
    })));
}

function checkSurface(count) {
    CALLS.forEach((call, i) => {
        compare(`arguments ${i}`, ...[reference, inHouse].map(({ Router }) => outcome(() => {
            const made = call(Router);
            return made && made.stack ? made.stack.length : typeof made;
        })));
    });
    for (let i = 0; i < count; i++) {
        const description = randomRouter(1);
        const paths = some(5, 15, randomUrl);
        const sides = [reference, inHouse].map(({ Router }) => build(fresh(description), Router));
        compare(`shape of router ${i}`, ...sides.map(shape));
        const [expected, found] = sides.map((router) => matches(router, [null, undefined, ...paths]));
        expected.forEach((each, m) => compare(`layer.match() ${m} of router ${i}`, each, found[m]));
    }
}

(async () => {
    const direct = await checkRouters(Math.round(800 * VOLUME));
    const served = await checkApplications(Math.round(40 * VOLUME));
    checkSurface(Math.round(300 * VOLUME));
    console.log(`router: ${direct} requests to routers and ${served} over HTTP, ${cases} comparisons, ${failures === 0 ? 'all equal' : `${failures} different`}`);
    process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
    console.log('router: the check itself failed:', err);
    process.exit(1);
});
