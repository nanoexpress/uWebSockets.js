'use strict';

/* The router of Express 5 (the npm module router 2): middleware and routes in the order they were
 * added, mounted paths cut off req.url while their handlers run, router.param callbacks, OPTIONS
 * answered from the routes that match.
 *
 * A request going through a router is a Walk: its state, and the one function made for it, next(),
 * which its handlers are given. It visits the layers that can match its path, in order; an Index of
 * the stack tells them apart, and is made again when the stack has changed */

const finalhandler = require('./finalhandler');
const Layer = require('./router-layer');
const Route = require('./router-route');
const { STATIC, PATTERN } = require('./router-path');
const tracing = require('./router-tracing');
const { methods } = require('./utils');
const parseUrl = require('./lib/parseurl');
const { lastPlain, NOT_PLAIN } = parseUrl;

/* router.stack: once others were given it, they may change it unnoticed */
const STACK = {
    configurable: true,
    enumerable: true,
    get() {
        this._known.isShared = true;
        return this._stack;
    },
    set(stack) {
        this._stack = stack;
        this._known = { index: null, isShared: true };
    },
};

function Router(options) {
    if (!(this instanceof Router)) return new Router(options);
    const opts = options || {};
    function router(req, res, next) {
        router.handle(req, res, next);
    }
    Object.setPrototypeOf(router, this);
    router.caseSensitive = opts.caseSensitive;
    router.mergeParams = opts.mergeParams;
    router.params = {};
    router.strict = opts.strict;
    Object.defineProperty(router, 'stack', STACK);
    router._stack = [];
    /* the Index of the stack, null when layers were added since, and whether others were given the stack. In an object, as
     * the router may be frozen, or its properties copied to another, which then has the same stack */
    router._known = { index: null, isShared: false };
    return router;
}

/* routers are functions: they inherit call, apply and bind */
Router.prototype = function () {};

Router.prototype.param = function param(name, fn) {
    if (!name) throw new TypeError('argument name is required');
    if (typeof name !== 'string') throw new TypeError('argument name must be a string');
    if (!fn) throw new TypeError('argument fn is required');
    if (typeof fn !== 'function') throw new TypeError('argument fn must be a function');
    (this.params[name] ??= []).push(fn);
    return this;
};

/* ---- which layers can match a path ---- */

/* A path is looked at one character at a time, without the bits that tell upper from lower case.
 * Some others are then the same as well, which makes a layer be tried in vain. The "?" of a url ends
 * its path */
const bits = (code) => code & 0x5f;
const END = 0;
const ENDINGS = [END, bits(0x2f), bits(0x3f)];

/* What a layer wants at a position of the path: a character, an ending (the end or "/"), anything */
const ANYTHING = -1;
const ENDING = -2;
function wantedAt({ head, open }, at) {
    if (at < head.length) return bits(head.charCodeAt(at));
    return at === head.length && !open ? ENDING : ANYTHING;
}

/* The first position from one on where two of the entries want different things, or -1 */
function partingPoint(entries, from) {
    for (let at = from; ; at++) {
        let wanted = ANYTHING;
        for (const entry of entries) {
            const other = wantedAt(entry, at);
            if (other === ANYTHING || other === wanted) continue;
            if (wanted !== ANYTHING) return at;
            wanted = other;
        }
        if (wanted === ANYTHING) return -1;
    }
}

/* The layers that a path can match as far as it was looked at, and where to look next. Its children
 * are made when a path first leads there, and are no more than the layers ask for: the characters
 * that none of them wants share one */
class Node {
    constructor(entries, from) {
        this.at = partingPoint(entries, from);
        this.entries = this.at === -1 ? null : entries;
        this.children = this.at === -1 ? null : new Array(bits(-1) + 1).fill(null);
        this.unwanted = null;
        /* positions in the stack */
        this.positions = this.at === -1 ? [...new Set(entries.map((entry) => entry.position))] : null;
        /* the path of a route among them: a url that equals it has neither a query nor anything to look at */
        this.text = entries.find((entry) => entry.text !== null)?.text ?? null;
        this.beginsWithRoute = this.at === -1 && entries.length !== 0 && entries[0].isRoute;
    }

    grow(c) {
        const { at } = this;
        const left = this.entries.filter((entry) => {
            const wanted = wantedAt(entry, at);
            return wanted === ANYTHING || wanted === c || (wanted === ENDING && ENDINGS.includes(c));
        });
        const isUnwanted = left.every((entry) => wantedAt(entry, at) === ANYTHING);
        this.children[c] = isUnwanted ? (this.unwanted ??= new Node(left, at + 1)) : new Node(left, at + 1);
        return this.children[c];
    }
}

/* NOT_PLAIN, and with it what else a path is looked at for */
const SPECIAL = /[\t\n\f\r #\xa0\ufeff?%]/;

/* Whether a layer is as this package makes them. Any other is always asked, with match() */
const isOwn = (layer) => layer instanceof Layer && layer.match === Layer.prototype.match;

/* What a path that a layer matches starts with. Outside ASCII upper and lower case are more than a bit apart */
function entryOf({ head, open, end, text }, position, isRoute) {
    const ascii = /^[\0-\x7f]*/.exec(head)[0];
    const isPlain = end && text !== undefined && text.startsWith('/') && !SPECIAL.test(text);
    return { head: ascii, open: open || ascii !== head, text: isPlain ? text : null, position, isRoute };
}

/* The entry of a layer that is tried whatever the path */
const ANY = { head: '', open: true, text: null, isRoute: false };

/* The layers of a stack as they were when it was made, and which of them a path can match */
class Index {
    constructor(stack) {
        this.stack = stack;
        this.layers = stack.slice();
        this.allOwn = this.layers.every(isOwn);
        this.root = null;
        this.isUsed = false;
    }

    /* A router may be made for one request: the layers are told apart from the second on */
    start() {
        const { layers } = this;
        if (!this.isUsed) {
            this.isUsed = true;
            return new Node(layers.map((layer, position) => ({ ...ANY, position })), 0);
        }
        const entries = layers.flatMap((layer, position) =>
            isOwn(layer) && !layer.slash ? layer.paths.map((path) => entryOf(path, position, this.allOwn && layer.route !== undefined)) : { ...ANY, position });
        return (this.root = new Node(entries, 0));
    }

    /* The node of a path, or of a url: for the path in it, the same */
    find(path) {
        let node = this.root ?? this.start();
        while (node.at !== -1) {
            const c = node.at < path.length ? bits(path.charCodeAt(node.at)) : END;
            node = node.children[c] ?? node.grow(c);
        }
        return node;
    }

    /* Whether the layers from one position of the stack to another, or its end, are those the index was made of */
    isCurrent(from, to) {
        const { stack, layers } = this;
        if (to === layers.length && stack.length !== to) return false;
        for (let i = from; i <= to && i < layers.length; i++) if (stack[i] !== layers[i]) return false;
        return true;
    }
}

/* ---- a request going through a router ---- */

function getPathname(req) {
    try {
        return parseUrl(req).pathname;
    } catch (err) {
        return undefined;
    }
}

/* "http://host" of an absolute-form url ("http://host/path"), which the path of a mount is cut after */
function getProtohost(url) {
    if (typeof url !== 'string' || url.length === 0 || url.charCodeAt(0) === 0x2f) return '';
    const search = url.indexOf('?');
    const pathLength = search !== -1 ? search : url.length;
    const fqdn = url.substring(0, pathLength).indexOf('://');
    return fqdn !== -1 ? url.substring(0, url.indexOf('/', 3 + fqdn)) : '';
}

/* Not made in the constructor: V8 would read all that is set there out of a context, and the constructor would be too long
 * to be put into dispatch(), which costs 1,000 instructions per request. And through a variable: a function assigned
 * straight to a property is one V8 makes in the old generation, as a method set up once would be. This one is made for
 * each request and points to all of it, so the request and what hangs on it would outlive every collection of the young
 * generation */
function nextOf(walk) {
    const next = (err) => advance(walk, err);
    return next;
}

/* Common fields are set here, in one order */
class Walk {
    constructor(router, req, res, callback, protohost, index, candidates, app) {
        this.router = router;
        this.req = req;
        this.res = res;
        this.callback = callback;
        this.app = app;
        /* what restore() puts back */
        this.parentParams = req.params;
        this.savedBaseUrl = req.baseUrl;
        this.savedNext = req.next;
        if (req.method === 'OPTIONS') this.options = NO_METHODS;
        this.protohost = protohost;
        /* the number of layers passed, and those that can match the path, of which the cursor is the next */
        this.index = index;
        this.idx = 0;
        this.candidates = candidates;
        this.cursor = 0;
        /* req.url as it was last looked at, its path, and whether the url starts with that as it is and it has no "%" */
        this.url = req.url;
        this.path = located.path;
        this.plain = located.plain;
        /* the route whose only handler was called with next, and the handlers of it that are done */
        this.route = null;
        this.handled = 0;
        this.sync = 0;
        this.next = nextOf(this);
    }
}

/* What {} is, without the room V8 keeps in that for four properties: every middleware gets one */
function Params() {}
Params.prototype = Object.prototype;

/* Allocate mount, parameter and OPTIONS state only for walks that use it. */
Walk.prototype.removed = null;
Walk.prototype.slashAdded = false;
Walk.prototype.inner = '';
Walk.prototype.paramCalled = null;
Walk.prototype.options = null;

Router.prototype.handle = function handle(req, res, callback) {
    if (!callback) throw new TypeError('argument callback is required');
    dispatch(this, req, res, callback, undefined, false);
};

const plainHandle = Router.prototype.handle;

/* A wrapped router must receive a real callback. For the built-in router defer
 * creating it until the application actually falls through or reports an error. isNew: nobody has seen the request yet */
function handleApp(router, req, res, callback, app, isNew = false) {
    const handle = router.handle;
    if (!callback && handle === plainHandle) dispatch(router, req, res, null, app, isNew);
    else Reflect.apply(handle, router, [req, res, callback || finalhandler(req, res, app)]);
}

/* Most new requests end in the first route that matches. Where that comes before all middleware and has one handler for the
 * method, the handler is called at once, and the walk made when it calls next(). Returns -1 then, and else how many of the
 * candidates the walk need not try: a route behind a hundred others would have each of them tested twice.
 * Which methods and paths a route takes, and when its only handler may be called without it, are the rules of visit() and
 * call(): a change to one is a change to both. In functions for both, they cost 40 to 200 instructions per request */
function answerFirst(router, req, res, app, index, candidates) {
    const { url, method } = req;
    const { path } = located;
    if (!located.plain || router._known.isShared || tracing.isOn || method === 'OPTIONS') return 0;
    let cursor = 0;
    let route;
    let params;
    for (; ; cursor++) {
        if (cursor === candidates.length) return cursor;
        const { kind, paths, route: own } = index.layers[candidates[cursor]];
        if (own === undefined || (kind !== STATIC && (kind !== PATTERN || hasCallbacks(router)))) return cursor;
        if (!own._handlesMethod(method) && method !== 'HEAD') continue;
        let i = 0;
        while (i < paths.length && !paths[i].test(path)) i++;
        if (i === paths.length) continue;
        route = own;
        params = paths[i].params(path);
        break;
    }
    const only = route.dispatch === Route.prototype.dispatch ? route._onlyHandler(method) : -1;
    if (only === -1) return cursor;
    let walk = null;
    let sync = 1;
    const next = (err) => {
        if (walk === null) {
            /* as it would be behind this route, whatever the handler has done to the request */
            walk = new Walk(router, req, res, null, '', index, candidates, app);
            walk.parentParams = walk.savedBaseUrl = walk.savedNext = undefined;
            walk.options = null;
            walk.traced = false;
            walk.idx = candidates[cursor] + 1;
            walk.cursor = cursor + 1;
            walk.url = url;
            walk.path = path;
            walk.plain = true;
            walk.route = route;
            walk.handled = only + 1;
            walk.sync = sync;
            walk.next = next;
        }
        advance(walk, err);
    };
    req.next = next;
    req.baseUrl = '';
    req.params = params;
    req.route = route;
    route.stack[only].handleRequest(req, res, next);
    sync = 0;
    if (walk !== null) walk.sync = 0;
    return -1;
}

/* Whether a layer matches the path that locate() has found, by the rules of visit(). True also where match() has to tell */
function mayMatch({ route, kind, paths }) {
    const { path, plain } = located;
    if (kind !== STATIC && (kind !== PATTERN || !plain)) return true;
    for (const each of paths) if (route === undefined ? each.prefix(path) !== null : each.test(path)) return true;
    return false;
}

/* Whether dispatch() would come to the callback without a call, as no layer of the router matches the path. The index alone
 * does not tell: it has only what the layers differ in, of a single one nothing */
function isPassedBy(router, req) {
    const known = router._known;
    if (router.handle !== plainHandle || !req.originalUrl || known.isShared || router._stack.length === 0) return false;
    const index = (known.index ??= new Index(router._stack));
    const node = locate(index, req, getProtohost(req.url));
    if (node === null) return true;
    for (const position of node.positions) if (!index.allOwn || mayMatch(index.layers[position])) return false;
    return true;
}

/* Sets req.route for the router of a mounted application to the first route that matches. Returns whether nothing is called
 * before it, or before the router is through where none does */
function foresee(router, req) {
    const known = router._known;
    if (router.handle !== plainHandle || known.isShared || !req.next || hasCallbacks(router)) return false;
    const index = (known.index ??= new Index(router._stack));
    const node = locate(index, req, getProtohost(req.url));
    if (node === null || !index.allOwn) return false;
    for (const position of node.positions) {
        const layer = index.layers[position];
        const { route, kind } = layer;
        if (!mayMatch(layer)) continue;
        if (route === undefined || (kind !== STATIC && (kind !== PATTERN || !located.plain))) return false;
        if (route._handlesMethod(req.method) || req.method === 'HEAD') {
            req.route = route;
            return true;
        }
    }
    return true;
}

/* The constructor of Walk and getProtohost() are inlined here, for which V8 allows 920 bytes of bytecode:
 * node --print-bytecode shows how many */
function dispatch(router, req, res, callback, app, isNew) {
    req.originalUrl = req.originalUrl || req.url;
    const protohost = getProtohost(req.url);
    const known = router._known;
    const index = (known.index ??= new Index(router._stack));
    const node = locate(index, req, protohost);
    if (router._stack.length !== 0 && (node === null || (node.positions.length === 0 && !known.isShared))) {
        /* no layer can match: what a walk sets on the request would be put back at once */
        if (callback) callback(undefined);
        else finalhandler.handle(req, res, app, undefined);
        return;
    }
    const passed = isNew && node !== null && node.beginsWithRoute ? answerFirst(router, req, res, app, index, node.positions) : 0;
    if (passed === -1) return;
    const walk = new Walk(router, req, res, callback, protohost, index, node === null ? [] : node.positions, app);
    walk.cursor = passed;
    /* whether tools trace the routers, and the pattern restore() puts back then */
    walk.traced = res._uws === undefined ? tracing.look() : tracing.isOn;
    if (walk.traced) walk.parentPattern = req[tracing.PATTERN];
    req.next = walk.next;
    req.baseUrl = req.baseUrl || '';
    advance(walk, undefined);
}

function restore(walk, err) {
    const { req, callback } = walk;
    req.baseUrl = walk.savedBaseUrl;
    req.next = walk.savedNext;
    req.params = walk.parentParams;
    if (walk.traced) req[tracing.PATTERN] = walk.parentPattern;
    if (callback) callback(err);
    else finalhandler.handle(req, walk.res, walk.app, err);
}

function finish(walk, err) {
    const { options } = walk;
    if (options === null || err || options === NO_METHODS) return restore(walk, err);
    try {
        sendOptions(walk.res, options);
    } catch (e) {
        restore(walk, e);
    }
}

/* What locate() finds beside the node */
const located = { path: undefined, plain: false };

/* Finds the path of req.url and the node of the layers that can match it, null when there is no path */
function locate(index, req, protohost) {
    const { url } = req;
    located.plain = true;
    if (protohost === '' && typeof url === 'string' && url.length !== 0) {
        const node = index.find(url);
        if (url === node.text) {
            located.path = node.text;
            return node;
        }
        if (url === lastPlain.url) {
            located.path = lastPlain.queryLength === 0 ? url : url.slice(0, url.length - lastPlain.queryLength);
            return node;
        }
        if (url.charCodeAt(0) === 0x2f) {
            if (!SPECIAL.test(url)) {
                located.path = lastPlain.url = url;
                lastPlain.queryLength = 0;
                return node;
            }
            if (!NOT_PLAIN.test(url)) {
                const query = url.indexOf('?');
                located.path = query === -1 ? url : url.slice(0, query);
                if (located.path.indexOf('%') === -1) {
                    lastPlain.url = url;
                    lastPlain.queryLength = url.length - located.path.length;
                } else {
                    located.plain = false;
                }
                return node;
            }
        }
    }
    located.plain = false;
    located.path = getPathname(req);
    return located.path == null ? null : index.find(located.path);
}

/* Looks at req.url again, which a handler has changed. False when there is no path */
function relocate(walk) {
    const { req } = walk;
    const node = locate(walk.index, req, walk.protohost);
    if (node === null) return false;
    walk.url = req.url;
    walk.path = located.path;
    walk.plain = located.plain;
    take(walk, node);
    return true;
}

/* Goes on with the candidates of a node that are still to come */
function take(walk, { positions }) {
    let cursor = 0;
    while (cursor < positions.length && positions[cursor] < walk.idx) cursor++;
    walk.candidates = positions;
    walk.cursor = cursor;
}

const DONE = Symbol('done');

/* What next(err) does: back out of the route or the mounted layer that called it, then on to the next layer that
 * matches. All in one function on purpose: V8 does not inline it, so the middlewares that call next() share its code
 * instead of each being compiled with a copy, which crowds the instruction cache */
function advance(walk, err) {
    let error = err;
    if (err !== undefined || walk.route !== null || walk.removed !== null) {
        const { route } = walk;
        error = err === 'route' ? null : err;
        if (walk.traced) tracing.noteError(walk.req, err);
        if (route !== null) {
            walk.route = null;
            if (walk.handled < route.stack.length) {
                route._runFrom(walk.handled, walk.req, walk.res, walk.next, err);
                return;
            }
            if (err === 'route') error = undefined;
        }
        if (walk.removed !== null) leaveMount(walk);
        if (error === 'router') {
            setImmediate(finish, walk, null);
            return;
        }
    }
    if (walk.idx >= walk.index.stack.length) {
        setImmediate(finish, walk, error);
        return;
    }
    if (++walk.sync > 100) {
        setImmediate(advance, walk, error);
        return;
    }
    const { req } = walk;
    if (req.url !== walk.url && !relocate(walk)) return finish(walk, error);
    for (;;) {
        const { router, index, candidates, cursor } = walk;
        const { layers } = index;
        const known = router._known;
        const position = cursor === candidates.length ? layers.length : candidates[cursor];
        if ((known.index !== index || known.isShared) && !index.isCurrent(walk.idx, position)) {
            /* the stack has changed: on with an index of it as it is now */
            walk.index = new Index(index.stack);
            if (router._stack === index.stack) known.index = walk.index;
            take(walk, walk.index.find(walk.path));
            continue;
        }
        if (position === layers.length) {
            walk.idx = position;
            return finish(walk, error);
        }
        walk.idx = position + 1;
        walk.cursor = cursor + 1;
        const layer = layers[position];
        if (layer.slash && walk.index.allOwn) {
            if (walk.traced) req[tracing.PATTERN] = layer.rawPath;
            req.params = withParent(walk, new Params());
            if (error) layer.handleError(error, req, walk.res, walk.next);
            else layer.handleRequest(req, walk.res, walk.next);
            break;
        }
        error = visit(walk, layer, error);
        if (error === DONE) break;
    }
    walk.sync = 0;
}

/* Calls a layer if it matches. If not, returns the error to go on with: matching can fail. answerFirst() has the same rules
 * for the methods and paths of a route */
function visit(walk, layer, error) {
    const { req, path } = walk;
    const { route, kind, paths } = layer;
    const isRoute = route !== undefined;
    /* routes do not match with a pending error, and HEAD goes to every one of them */
    const isPassed = isRoute && (error || !(route._handlesMethod(req.method) || req.method === 'HEAD'));
    let prefix = '';
    let params;
    let pattern;
    /* the names of the parameters, when there are router.param callbacks: mergeParams() renumbers them */
    let keys;
    if (walk.index.allOwn && (kind === STATIC || (kind === PATTERN && walk.plain))) {
        if (isPassed && (error || walk.options === null)) return error;
        let i = 0;
        if (isRoute) while (i < paths.length && !paths[i].test(path)) i++;
        else while (i < paths.length && (prefix = paths[i].prefix(path)) === null) i++;
        if (i === paths.length) return error;
        params = paths[i].params(path);
        if (walk.traced) pattern = Array.isArray(layer.rawPath) ? layer.rawPath[i] : layer.rawPath;
        if (kind === PATTERN && hasCallbacks(walk.router)) keys = Object.keys(params);
    } else {
        let match;
        try {
            match = layer.match(path);
        } catch (err) {
            if (walk.traced) tracing.noteError(req, err);
            return error || err;
        }
        if (!match) return error;
        prefix = match.path;
        params = match.params;
        pattern = match.pattern;
        if (hasCallbacks(walk.router)) keys = match.keys;
    }
    if (isPassed) {
        if (!error && req.method === 'OPTIONS' && walk.options !== null) walk.options = withMethodsOf(route, walk.options);
        return error;
    }
    if (walk.traced) req[tracing.PATTERN] = pattern;
    req.params = withParent(walk, params);
    /* behind the others: in a mounted application on Node 22 V8 knows nothing of the request from here on */
    if (isRoute) req.route = route;
    if (keys === undefined) {
        call(walk, layer, error, path, prefix);
        return DONE;
    }
    processParams(walk, layer, keys, (paramError) => {
        if (paramError) advance(walk, error || paramError);
        else call(walk, layer, error, path, prefix);
        walk.sync = 0;
    });
    return DONE;
}

/* Calls a layer whose path matched, of a mounted one the prefix */
function call(walk, layer, error, path, prefix) {
    const { req, res, next } = walk;
    const { route } = layer;
    if (route !== undefined) {
        /* the only handler for the method is given next itself, as in answerFirst() */
        const only = layer.handle !== layer._handle || route.dispatch !== Route.prototype.dispatch ? -1 : route._onlyHandler(req.method);
        if (only === -1) {
            layer.handleRequest(req, res, next);
        } else {
            walk.route = route;
            walk.handled = only + 1;
            req.route = route;
            route.stack[only].handleRequest(req, res, next);
        }
        return;
    }
    if (prefix !== '') {
        /* what a RegExp matches need not be where the path starts, or end at a "/" */
        if (layer.kind !== STATIC && (!path.startsWith(prefix) || (path.length !== prefix.length && path[prefix.length] !== '/'))) return next(error);
        enterMount(walk, path, prefix);
    }
    if (error) layer.handleError(error, req, res, next);
    else layer.handleRequest(req, res, next);
}

/* Cuts the path of a mounted layer off req.url while its handlers run */
function enterMount(walk, path, prefix) {
    const { req, protohost } = walk;
    const { url } = req;
    let inner = protohost + url.slice(protohost.length + prefix.length);
    walk.slashAdded = protohost === '' && inner.charCodeAt(0) !== 0x2f;
    if (walk.slashAdded) inner = '/' + inner;
    walk.removed = prefix;
    walk.inner = '';
    /* unless a param callback has set another url, or took so long that the walk went on */
    if (walk.plain && url === walk.url && path === walk.path) {
        walk.inner = lastPlain.url = inner;
        lastPlain.queryLength = url.length - path.length;
    }
    req.url = inner;
    req.baseUrl = (walk.savedBaseUrl || '') + (prefix.charCodeAt(prefix.length - 1) === 0x2f ? prefix.slice(0, -1) : prefix);
}

function leaveMount(walk) {
    const { req, protohost, removed, inner } = walk;
    let { url } = req;
    walk.removed = null;
    req.baseUrl = walk.savedBaseUrl || '';
    if (url === inner && inner !== '') {
        req.url = walk.url;
        return;
    }
    if (walk.slashAdded && (url === '/' || url.startsWith('/?') || (removed.endsWith('/') && url[0] === '/'))) url = url.slice(1);
    req.url = protohost + removed + url.slice(protohost.length);
}

/* The router.param callbacks of the parameters of a layer, in order. One called before with the
 * same value in this request is not called again */
function processParams(walk, layer, keys, finish) {
    const { req, res } = walk;
    const paramCallbacks = walk.router.params;
    const paramCalled = (walk.paramCalled ??= Object.create(null));
    let i = 0;
    let key;
    let callbacks;
    let called;
    let callbackIndex = 0;

    const param = (err) => {
        if (err) return finish(err);
        if (i >= keys.length) return finish();
        callbackIndex = 0;
        key = keys[i++];
        const value = req.params[key];
        callbacks = paramCallbacks[key];
        called = paramCalled[key];
        if (value === undefined || !callbacks) return param();
        if (called && (called.match === value || (called.error && called.error !== 'route'))) {
            req.params[key] = called.value;
            return param(called.error);
        }
        paramCalled[key] = called = { error: null, match: value, value };
        paramCallback();
    };

    const paramCallback = (err) => {
        const fn = callbacks[callbackIndex++];
        called.value = req.params[key];
        if (err) {
            called.error = err;
            param(err);
            return;
        }
        if (!fn) return param();
        if (walk.traced) return tracing.traceParam(layer, fn, req, res, paramCallback, called.match, key);
        try {
            const ret = fn(req, res, paramCallback, called.match, key);
            if (Layer.isPromise(ret)) {
                ret.then(() => {}, (error) => paramCallback(error || new Error('Rejected promise')));
            }
        } catch (e) {
            paramCallback(e);
        }
    };

    param();
}

function hasCallbacks(router) {
    for (const name in router.params) return true;
    return false;
}

const withParent = (walk, params) => (walk.router.mergeParams ? mergeParams(params, walk.parentParams, walk.index.allOwn) : params);

/* Object.assign(target, source). That takes three times as long for an object that is a hash table in V8, which one
 * without a prototype is, as parameters are. What a layer of this package found in a path has no symbols */
function assign(target, source, hasNoSymbols) {
    if (!hasNoSymbols && Object.getOwnPropertySymbols(source).length !== 0) return Object.assign(target, source);
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) target[keys[i]] = source[keys[i]];
    return target;
}

function mergeParams(params, parent, isOwn) {
    if (typeof parent !== 'object' || !parent) return params;
    const merged = assign({}, parent);
    if (!(0 in params) || !(0 in parent)) return assign(merged, params, isOwn);
    let i = 0;
    let o = 0;
    while (i in params) i++;
    while (o in parent) o++;
    /* numbered parameters of the child follow those of the parent */
    for (i--; i >= 0; i--) {
        params[i + o] = params[i];
        if (i < o) delete params[i];
    }
    return assign(merged, params, isOwn);
}

/* The methods of the routes that match an OPTIONS request, one after the other, and the value of Allow they make. Each
 * keeps the ones that came behind it: a path has the same ones each time. Bounded, as a path may be matched by many
 * combinations of routes */
const ALLOWED_MAX = 256;
let allowedKept = 0;

class Allowed {
    constructor(methods) {
        this.methods = methods;
        this.allow = [...methods].sort().join(', ');
        this.length = Buffer.byteLength(this.allow);
        this.following = new Map();
    }

    /* name in lowercase, as a route has it */
    with(name) {
        let next = this.following.get(name);
        if (next === undefined) {
            next = new Allowed(new Set(this.methods).add(name.toUpperCase()));
            if (allowedKept < ALLOWED_MAX) {
                allowedKept++;
                this.following.set(name, next);
            }
        }
        return next;
    }
}

const NO_METHODS = new Allowed(new Set());

function withMethodsOf({ methods }, before) {
    let allowed = before;
    for (const name in methods) if (name !== '_all') allowed = allowed.with(name);
    return methods.get && !methods.head ? allowed.with('head') : allowed;
}

function sendOptions(res, { allow, length }) {
    res.setHeader('Allow', allow);
    res.setHeader('Content-Length', length);
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(allow);
}

function useArguments(args) {
    let offset = 0;
    let path = '/';
    if (typeof args[0] !== 'function') {
        let arg = args[0];
        while (Array.isArray(arg) && arg.length !== 0) arg = arg[0];
        if (typeof arg !== 'function') {
            offset = 1;
            path = args[0];
        }
    }
    return { path, callbacks: args.slice(offset).flat(Infinity) };
}

Router.prototype.use = function use(...args) {
    const { path, callbacks } = useArguments(args);
    if (callbacks.length === 0) throw new TypeError('argument handler is required');
    for (const fn of callbacks) {
        if (typeof fn !== 'function') throw new TypeError('argument handler must be a function');
        this._stack.push(new Layer(path, { sensitive: this.caseSensitive, strict: false, end: false }, fn));
        this._known.index = null;
    }
    return this;
};

Router.prototype.route = function route(path) {
    const newRoute = new Route(path);
    const layer = new Layer(path, { sensitive: this.caseSensitive, strict: this.strict, end: true }, function handle(req, res, next) {
        newRoute.dispatch(req, res, next);
    });
    layer.route = newRoute;
    this._stack.push(layer);
    this._known.index = null;
    return newRoute;
};

/* For tools that list the routes of an application: an entry for each path of a route or a mounted router */
Router.prototype.listRoutes = function listRoutes() {
    const list = [];
    for (const { route, handle, rawPath } of this._stack) {
        const router = !route && Array.isArray(handle._stack ?? handle.stack) ? handle : undefined;
        if (!route && !router) continue;
        for (const path of Array.isArray(rawPath) ? rawPath : [rawPath]) {
            list.push({ path, methods: route ? route._methods(true) : undefined, router });
        }
    }
    return list;
};

for (const method of methods.concat('all')) {
    Router.prototype[method] = function (path, ...handlers) {
        const route = this.route(path);
        route[method](...handlers);
        return this;
    };
}

module.exports = Router;
module.exports.Route = Route;
module.exports.useArguments = useArguments;
/* for application.js: express.Router, which is this function, does not show it */
Object.defineProperties(Router, { handleApp: { value: handleApp }, isPassedBy: { value: isPassedBy }, foresee: { value: foresee } });
