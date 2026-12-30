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
const { followPromise } = Layer;
const { STATIC, PATTERN, REGEXP } = require('./router-path');
const tracing = require('./router-tracing');
const { waiting, settle, isMount } = require('./prototypes');
const { methods } = require('./utils');
const parseUrl = require('./lib/parseurl');
const { lastPlain, lastPath, NOT_PLAIN } = parseUrl;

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
function wantedAt({ head, open, end }, at) {
    if (at < head.length) return bits(head.charCodeAt(at));
    return !open && (at === head.length || (end && at === head.length + 1)) ? ENDING : ANYTHING;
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

/* Where the last "/" before the first parameter is, Infinity when nothing is known behind that */
const placeOf = ({ head, rest }) => (rest === null ? Infinity : head.lastIndexOf('/'));

/* What is left of an entry at the first "/" behind that at `skip`, or at the end */
function behindOf(entry, skip) {
    const slash = entry.head.indexOf('/', skip + 1);
    if (slash !== -1) return { ...entry, head: entry.head.slice(slash) };
    const { position, isRoute } = entry;
    return entry.rest ?? (entry.open ? { ...ANY, position, isRoute } : { ...entry, head: '' });
}

/* How many entries the children of a node have together at most: one that takes anything is in each */
function placesOf(entries, at) {
    const wants = entries.map((entry) => wantedAt(entry, at));
    const children = new Set(wants).size + ENDINGS.length;
    return wants.reduce((sum, wanted) => sum + (wanted === ANYTHING ? children : wanted === ENDING ? ENDINGS.length : 1), 0);
}

/* The two characters of a path that end at a position */
const twoBits = (path, at) => (bits(path.charCodeAt(at - 1)) << 7) | bits(path.charCodeAt(at));

/* What a node takes beside the entries of its children, and what there is for each layer, in places of an array */
const NODE_SIZE = 128;
const ROOM_PER_ENTRY = 4096;

/* A layer to try for a path, and the step behind it. Before the first is one without a layer, and behind the last another,
 * which leads to itself */
class Step {
    constructor(layer, passed, isOpen, next) {
        this.layer = layer;
        /* the number of layers of the stack that are done with, this one included */
        this.passed = passed;
        /* whether every path matches it and leaves no parameters */
        this.isOpen = isOpen;
        this.next = next ?? this;
    }
}

/* The layers that a path can match as far as it was looked at, and where to look next. Its children
 * are made when a path first leads there, and are no more than the layers ask for: the characters
 * that none of them wants share one.
 * Behind the first parameter of any of them they are told apart by the rest of their paths, in a tree of its own, `behind`,
 * which counts from the first "/" behind that at `skip`. As parameters here in one path and there in another can ask for the
 * product of the paths, a node has a `room`, in places of an array, that its children share as they share its entries: without
 * enough its layers are not told apart any further. That depends on the paths alone, not on the urls asked for */
class Node {
    constructor(index, entries, from, room, isBehind) {
        this.at = partingPoint(entries, from);
        this.places = this.at === -1 ? 0 : placesOf(entries, this.at);
        this.room = room - this.places - NODE_SIZE;
        const isFull = isBehind && this.room < 0;
        if (isFull) this.at = -1;
        this.isBehind = isBehind;
        this.entries = this.at === -1 ? null : entries;
        this.children = this.at === -1 ? null : new Array(bits(-1) + 1).fill(null);
        this.unwanted = null;
        /* what comes before the first step */
        this.start = this.at === -1 ? index.stepsTo(new Set(entries.map((entry) => entry.position))) : null;
        /* the path of a route among them: a url that equals it has neither a query nor anything to look at */
        this.text = entries.find((entry) => entry.text !== null)?.text ?? null;
        this.beginsWithRoute = this.at === -1 && entries.length !== 0 && entries[0].isRoute;
        /* the mounted application that is the first to call something, undefined where none is to be guessed, see prototypes.js */
        this.first = null;
        this.guesses = 0;
        this.wrongGuesses = 0;
        /* A position where the layers want the same was not looked at. They all want the shortest of their heads, but for those
         * without one, and its last two characters tell nearly every path of another router: where they end, the characters,
         * and the node for a path with others */
        this.end = 0;
        this.ending = 0;
        this.others = null;
        this.skip = Infinity;
        this.behind = null;
        if (this.at !== -1 || isFull) return;
        if (!isBehind) {
            const heads = entries.map(({ head }) => head).filter(Boolean);
            const head = heads.reduce((shortest, other) => (other.length < shortest.length ? other : shortest), heads[0] ?? '');
            this.end = head.search(/[^/]\/*$/);
            if (this.end > 0) {
                this.ending = twoBits(head, this.end);
                /* Entries that take any path are in every node, so where those without a head are such, or none is there, one
                 * node does for the index */
                const headless = entries.filter((entry) => entry.head === '');
                const make = () => new Node(index, headless, from, room, false);
                this.others = headless.every(({ open, rest }) => open && rest === null) ? (index.others ??= make()) : make();
            }
        }
        this.skip = entries.reduce((least, entry) => Math.min(least, placeOf(entry)), Infinity);
        if (this.skip === Infinity || this.start.next.next.layer === null) return;
        const behind = new Node(index, entries.map((entry) => behindOf(entry, this.skip)), 0, this.room, true);
        if (behind.at !== -1 || behind.behind !== null) this.behind = behind;
    }

    grow(index, c) {
        const { at } = this;
        const left = this.entries.filter((entry) => {
            const wanted = wantedAt(entry, at);
            return wanted === ANYTHING || wanted === c || (wanted === ENDING && ENDINGS.includes(c));
        });
        const isUnwanted = left.every((entry) => wantedAt(entry, at) === ANYTHING);
        const make = () => new Node(index, left, at + 1, this.room * left.length / this.places, this.isBehind);
        this.children[c] = isUnwanted ? (this.unwanted ??= make()) : make();
        return this.children[c];
    }
}

/* NOT_PLAIN, and with it what else a path is looked at for. Global, as lookThrough() goes on in a url with NOT_PLAIN's from
 * where SPECIAL stopped: each sets lastIndex before its test */
const SPECIAL = /[\t\n\f\r #\xa0\ufeff?%]/g;
const NOT_PLAIN_AFTER = new RegExp(NOT_PLAIN.source, 'g');

/* Whether a layer is as this package makes them. Any other is always asked, with match() */
const isOwn = (layer) => layer instanceof Layer && layer.match === Layer.prototype.match;

/* What a path that a layer matches starts with. Outside ASCII upper and lower case are more than a bit apart, and what looks
 * like a "?" would be taken for the end */
function entryOf({ head, open, end, text, rest }, position, isRoute) {
    const known = /^[\0-\x1e -\x3e@-\x7f]*/.exec(head)[0];
    const isKnown = known === head;
    const isPlain = end && text !== undefined && text.startsWith('/') && text.search(SPECIAL) === -1;
    return {
        head: known, open: open || !isKnown, end, text: isPlain ? text : null,
        rest: isKnown && rest ? entryOf(rest, position, isRoute) : null, position, isRoute,
    };
}

/* The entry of a layer that is tried whatever the path, or of a path of which no more is known */
const ANY = { head: '', open: true, end: false, text: null, rest: null, isRoute: false };

/* The number of layers that are all tried for the first request */
const SMALL = 32;

/* The layers of a stack as they were when it was made, and which of them a path can match */
class Index {
    constructor(stack) {
        this.stack = stack;
        this.layers = stack.slice();
        this.allOwn = this.layers.every(isOwn);
        this.root = null;
        /* the node of the paths that lead to none of the layers with a head */
        this.others = null;
        this.isUsed = false;
    }

    /* A small router may be made for one request: its layers are told apart from the second on. Many would take longer to try,
     * as a RegExp is compiled when it is first used */
    start() {
        const { layers } = this;
        if (!this.isUsed && layers.length <= SMALL) {
            this.isUsed = true;
            return new Node(this, layers.map((layer, position) => ({ ...ANY, position })), 0, 0, false);
        }
        const entries = layers.flatMap((layer, position) =>
            isOwn(layer) && !layer.slash ? layer.paths.map((path) => entryOf(path, position, this.allOwn && layer.route !== undefined)) : { ...ANY, position });
        return (this.root = new Node(this, entries, 0, ROOM_PER_ENTRY * entries.length, false));
    }

    /* The steps through the layers at some positions, in the order of the stack */
    stepsTo(positions) {
        const { layers, allOwn } = this;
        let step = new Step(null, layers.length, false, null);
        for (const position of [...positions].reverse()) {
            const layer = layers[position];
            step = new Step(layer, position + 1, allOwn && layer.slash, step);
        }
        return new Step(null, 0, false, step);
    }

    /* The node of a path, or of a url: for the path in it, the same */
    find(path) {
        let node = this.root ?? this.start();
        for (let start = 0; ; node = node.behind) {
            while (node.at !== -1) {
                const at = start + node.at;
                const c = at < path.length ? bits(path.charCodeAt(at)) : END;
                node = node.children[c] ?? node.grow(this, c);
            }
            if (node.behind === null) return node;
            start += node.skip + 1;
            /* to the next "/" or "?" */
            while (start < path.length && (path.charCodeAt(start) & ~0x10) !== 0x2f) start++;
        }
    }

    /* Whether the layers between two steps, and that of the second, or the end, are those the index was made of */
    isCurrent(from, to) {
        const { stack, layers } = this;
        if (to.layer === null && stack.length !== layers.length) return false;
        for (let i = from.passed; i < to.passed; i++) if (stack[i] !== layers[i]) return false;
        return true;
    }
}

/* A program may change a RegExp it has given: then the layers are told apart anew */
class RegExpIndex extends Index {
    constructor(stack) {
        super(stack);
        this.regexps = this.layers.flatMap((layer) => (isOwn(layer) ? layer.paths : [])).filter(({ kind }) => kind === REGEXP);
    }

    find(path) {
        const { regexps } = this;
        for (let i = 0; i < regexps.length; i++) {
            if (!regexps[i].isChanged()) continue;
            this.root = this.others = null;
            break;
        }
        return super.find(path);
    }
}

const hasRegExp = (layer) => isOwn(layer) && layer.kind >= REGEXP;
const indexOf = (stack) => (stack.some(hasRegExp) ? new RegExpIndex(stack) : new Index(stack));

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
    constructor(router, known, req, res, callback, protohost, index, step, app) {
        this.router = router;
        /* router._known: each router is a kind of object by itself to V8, which is slow to read of many */
        this.known = known;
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
        this.index = index;
        /* the last one taken */
        this.step = step;
        /* req.url as it was last looked at, its path, and whether the url starts with that as it is and it has no "%" */
        this.url = req.url;
        this.path = located.path;
        this.plain = located.plain;
        /* the route whose only handler was called with next, for which method, and the handlers of it that are done */
        this.route = null;
        this.method = '';
        this.handled = 0;
        this.sync = 0;
        this.next = nextOf(this);
    }
}

const EMPTY_PARAMS = Symbol('empty params');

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
    if (handle === plainHandle && (!callback || waiting.req === req)) {
        dispatch(router, req, res, callback, app, isNew);
    } else {
        if (waiting.req === req) settle();
        Reflect.apply(handle, router, [req, res, callback || finalhandler(req, res, app)]);
    }
}

/* Most new requests end in the first route that matches. Where that comes before all middleware and has one handler for the
 * method, the handler is called at once, and the walk made when it calls next(). Returns null then, and else the last of
 * the steps that the walk need not try: a route behind a hundred others would have each of them tested twice.
 * Which methods and paths a route takes, and when its only handler may be called without it, are the rules of visit() and
 * call(): a change to one is a change to both. In functions for both, they cost 40 to 200 instructions per request */
function answerFirst(router, req, res, app, index, start) {
    const { url, method } = req;
    const { path } = located;
    if (!located.plain || router._known.isShared || tracing.isOn || method === 'OPTIONS') return start;
    let before = start;
    let step = start.next;
    let route;
    let params;
    for (; ; before = step, step = step.next) {
        if (step.layer === null) return before;
        const { kind, paths, route: own } = step.layer;
        if (own === undefined || (kind !== STATIC && kind !== PATTERN)) return before;
        if (!own._handlesMethod(method) && method !== 'HEAD') continue;
        let i = 0;
        while (i < paths.length && !paths[i].test(path)) i++;
        if (i === paths.length) continue;
        route = own;
        params = paths[i].params(path);
        if (kind === PATTERN && hasCallbacks(router, params)) return before;
        break;
    }
    const only = route.dispatch === Route.prototype.dispatch ? route._onlyHandler(method) : -1;
    if (only === -1) return before;
    let walk = null;
    let sync = 1;
    const next = (err) => {
        if (walk === null) {
            /* as it would be behind this route, whatever the handler has done to the request */
            walk = new Walk(router, router._known, req, res, null, '', index, step, app);
            walk.parentParams = walk.savedBaseUrl = walk.savedNext = undefined;
            walk.options = null;
            walk.traced = false;
            walk.url = url;
            walk.path = path;
            walk.plain = true;
            walk.route = route;
            walk.method = method;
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
    return null;
}

/* The constructor of Walk and getProtohost() are inlined here, for which V8 allows 920 bytes of bytecode:
 * node --print-bytecode shows how many */
function dispatch(router, req, res, callback, app, isNew) {
    req.originalUrl = req.originalUrl || req.url;
    const protohost = getProtohost(req.url);
    const known = router._known;
    const index = (known.index ??= indexOf(router._stack));
    const node = locate(index, req, protohost);
    if (index.stack.length !== 0 && (node === null || (node.start.next.layer === null && !known.isShared))) {
        /* no layer can match: what a walk sets on the request would be put back at once */
        if (callback) callback(undefined);
        else finalhandler.handle(req, res, app, undefined);
        return;
    }
    let step = node === null ? index.stepsTo([]) : node.start;
    if (isNew && waiting.req !== req && node !== null && node.beginsWithRoute) step = answerFirst(router, req, res, app, index, step);
    if (step === null) return;
    const walk = new Walk(router, known, req, res, callback, protohost, index, step, app);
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
    if (climbing !== null) climbing = callback;
    if (callback) callback(err);
    else finalhandler.handle(req, walk.res, walk.app, err);
}

function finish(walk, err) {
    const { options } = walk;
    if (options === null || err || options === NO_METHODS) return restore(walk, err);
    if (waiting.req === walk.req) settle();
    try {
        sendOptions(walk.res, options);
    } catch (e) {
        restore(walk, e);
    }
}

/* What locate() finds beside the node */
const located = { path: undefined, plain: false };

/* Finds the path of a url that starts with "/" and was not the last one. False when it has what is not plain in it. By itself, as
 * V8 puts locate() into dispatch() */
function lookThrough(url) {
    SPECIAL.lastIndex = 0;
    if (!SPECIAL.test(url)) {
        located.path = lastPlain.path = lastPlain.url = url;
        lastPlain.queryLength = 0;
        return true;
    }
    const first = SPECIAL.lastIndex - 1;
    NOT_PLAIN_AFTER.lastIndex = first;
    if (NOT_PLAIN_AFTER.test(url)) return false;
    /* the first is the "?" or a "%" of the path */
    const isQuery = url.charCodeAt(first) === 0x3f;
    const query = isQuery ? first : url.indexOf('?', first);
    located.path = query === -1 ? url : url.slice(0, query);
    if (isQuery) {
        lastPlain.url = url;
        lastPlain.queryLength = url.length - query;
        lastPlain.path = located.path;
    } else {
        located.plain = false;
    }
    return true;
}

/* Finds the path of req.url and the node of the layers that can match it, null when there is no path */
function locate(index, req, protohost) {
    const { url } = req;
    located.plain = true;
    if (protohost === '' && typeof url === 'string' && url.length !== 0) {
        let node = index.find(url);
        if (url === node.text) {
            located.path = node.text;
            return node;
        }
        if (node.others !== null && twoBits(url, node.end) !== node.ending) node = node.others;
        if (url === lastPlain.url) {
            located.path = lastPath();
            return node;
        }
        if (url.charCodeAt(0) === 0x2f && lookThrough(url)) return node;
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
    walk.step = stepBefore(node, walk.step.passed);
    return true;
}

/* The step to go on from in a node when some layers are passed */
function stepBefore({ start }, passed) {
    let { next } = start;
    while (next.layer !== null && next.passed <= passed) next = next.next;
    return new Step(null, passed, false, next);
}

/* Whether the stack is unchanged as far as the next step. With === as advance() */
const isCurrent = ({ known, index, step }) => (known.index === index && known.isShared === false) || index.isCurrent(step, step.next);

/* Takes the next step, in a new index where the stack has changed */
function takeStep(walk) {
    if (isCurrent(walk)) return (walk.step = walk.step.next);
    walk.index = walk.known.index = indexOf(walk.index.stack);
    walk.step = stepBefore(walk.index.find(walk.path), walk.step.passed);
    return takeStep(walk);
}

/* In another turn of the event loop, when others have run */
function later(step, walk, error) {
    if (waiting.req === walk.req) settle();
    setImmediate(proceed, step, walk, error);
}

/* While proceed() runs, what the last router that was left goes on with */
let climbing = null;

/* Goes on out of setImmediate(), where nobody catches what is thrown. A router mounted in itself comes back out of as many
 * routers as calls fit into the stack, and that can take more of it than the way in: on from where it was full */
function proceed(step, walk, error) {
    climbing = step;
    try {
        step(walk, error);
    } catch (err) {
        if (!climbing || climbing === step || !(err instanceof RangeError) || !err.message.startsWith('Maximum call stack')) throw err;
        setImmediate(proceed, resume, climbing, err);
    } finally {
        climbing = null;
    }
}

const resume = (callback, err) => callback(err);

const DONE = Symbol('done');

/* Whether nothing of a layer was replaced, and its handler is not one for errors */
const { handleRequest } = Layer.prototype;
const isPlain = (layer) => layer.handleRequest === handleRequest && layer.handle === layer._handle && layer._length < 4;

/* What next(err) does: on to the next layer that matches. Here the usual middleware is called, in search() any other layer.
 * Compared with === as V8 tests a value that need not be a boolean against five others. The handler is called as
 * Layer.handleRequest() calls it, but without the frame of that: on Bun it is two fifths of the stack of a middleware, and
 * all of them below each other have to fit into the first cache */
function advance(walk, err) {
    const { req } = walk;
    const step = walk.step.next;
    if (step.isOpen === true && err === undefined && walk.route === null && walk.removed === null && tracing.isOn === false &&
        req.url === walk.url && walk.sync < 100 && isPlain(step.layer) && isCurrent(walk)) {
        const { res, next } = walk;
        const { layer } = step;
        const { handle } = layer;
        walk.sync++;
        walk.step = step;
        if (waiting.req === req && !isMount(layer)) settle();
        req.params = withParent(walk, EMPTY_PARAMS);
        try {
            const returned = handle(req, res, next);
            if (returned !== undefined) followPromise(layer, returned, next);
        } catch (error) {
            next(error);
        }
        walk.sync = 0;
    } else {
        search(walk, err);
    }
}

/* Backs out of the route or the mounted layer that called next(), then looks for the next layer that matches, and calls it */
function search(walk, err) {
    let error = err;
    if (err !== undefined || walk.route !== null || walk.removed !== null) {
        const { route } = walk;
        error = err === 'route' ? null : err;
        if (walk.traced) tracing.noteError(walk.req, err);
        if (route !== null) {
            walk.route = null;
            if (walk.handled < route.stack.length) {
                route._runFrom(walk.handled, walk.method, walk.req, walk.res, walk.next, err);
                return;
            }
            if (err === 'route') error = undefined;
        }
        if (walk.removed !== null) leaveMount(walk);
        if (error === 'router') {
            later(finish, walk, null);
            return;
        }
    }
    if (walk.step.passed >= walk.index.stack.length) {
        later(finish, walk, error);
        return;
    }
    if (++walk.sync > 100) {
        later(advance, walk, error);
        return;
    }
    const { req } = walk;
    if (req.url !== walk.url && !relocate(walk)) return finish(walk, error);
    for (;;) {
        const { layer, isOpen } = takeStep(walk);
        if (layer === null) return finish(walk, error);
        if (isOpen) {
            if (waiting.req === req && !isMount(layer)) settle();
            if (walk.traced) req[tracing.PATTERN] = layer.rawPath;
            req.params = withParent(walk, EMPTY_PARAMS);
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
    /* the names of the parameters, when one of them has router.param callbacks: mergeParams() renumbers them */
    let keys;
    if (walk.index.allOwn && (kind === STATIC || (kind === PATTERN && walk.plain))) {
        if (isPassed && (error || walk.options === null)) return error;
        let i = 0;
        if (isRoute) while (i < paths.length && !paths[i].test(path)) i++;
        else while (i < paths.length && (prefix = paths[i].prefix(path)) === null) i++;
        if (i === paths.length) return error;
        params = paramsIn(walk, paths[i], path);
        if (walk.traced) pattern = Array.isArray(layer.rawPath) ? layer.rawPath[i] : layer.rawPath;
        if (kind === PATTERN && hasCallbacks(walk.router, params)) {
            /* Reuse the unmerged parameters unless the application could have replaced paths[i].params. */
            keys = Object.keys(walk.parentParams || walk.known.isShared ? paths[i].params(path) : params);
        }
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
        if (hasCallbacks(walk.router, match.params)) keys = match.keys;
        params = withParent(walk, match.params);
        pattern = match.pattern;
    }
    if (isPassed) {
        if (!error && req.method === 'OPTIONS' && walk.options !== null) walk.options = withMethodsOf(route, walk.options);
        return error;
    }
    if (waiting.req === req && (keys !== undefined || !isMount(layer))) settle(route);
    if (walk.traced) req[tracing.PATTERN] = pattern;
    req.params = params;
    /* behind the others: in a mounted application on Node 22 V8 knows nothing of the request from here on */
    if (isRoute) req.route = route;
    if (keys === undefined) call(walk, layer, error, path, prefix);
    else processParams(walk, layer, keys, error, path, prefix);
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
            walk.method = req.method;
            walk.handled = only + 1;
            req.route = route;
            route.stack[only].handleRequest(req, res, next);
        }
        return;
    }
    if (prefix !== '') {
        /* What a RegExp, or layer.match(), takes for the prefix need not be where the path starts, or end at a "/". What
         * visit() took from a string path of this package is and does: not asked then, as that costs much for a parameter's */
        const { kind } = layer;
        const isOwn = walk.index.allOwn && (kind === STATIC || (kind === PATTERN && walk.plain));
        if (!isOwn && (!path.startsWith(prefix) || (path.length !== prefix.length && path[prefix.length] !== '/'))) return next(error);
        enterMount(walk, path, prefix);
    }
    if (error) layer.handleError(error, req, res, next);
    else layer.handleRequest(req, res, next);
}

/* Cuts the path of a mounted layer off req.url while its handlers run */
function enterMount(walk, path, prefix) {
    const { req, protohost } = walk;
    const { url } = req;
    const cut = protohost.length + prefix.length;
    walk.slashAdded = protohost === '' && url.charCodeAt(cut) !== 0x2f;
    let inner = url.slice(cut);
    /* only where there is something to put in front: to add '' is a call in JavaScriptCore */
    if (walk.slashAdded) inner = '/' + inner;
    else if (protohost !== '') inner = protohost + inner;
    walk.removed = prefix;
    walk.inner = '';
    /* unless a param callback has set another url, or took so long that the walk went on */
    if (walk.plain && url === walk.url && path === walk.path) {
        walk.inner = lastPlain.url = inner;
        lastPlain.queryLength = url.length - path.length;
        lastPlain.path = null;
    }
    req.url = inner;
    const base = prefix.charCodeAt(prefix.length - 1) === 0x2f ? prefix.slice(0, -1) : prefix;
    req.baseUrl = walk.savedBaseUrl ? walk.savedBaseUrl + base : base;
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

/* Parameter names come from the route. Keep their records in a plain object without inherited keys. */
function ParamCalls() {}
ParamCalls.prototype = Object.create(null);

/* The router.param callbacks of the parameters of a layer, in order. One called before with the
 * same value in this request is not called again */
function processParams(walk, layer, keys, error, path, prefix) {
    const { req, res } = walk;
    const paramCallbacks = walk.router.params;
    const paramCalled = (walk.paramCalled ??= new ParamCalls());
    let i = 0;
    let key;
    let callbacks;
    let called;
    let callbackIndex = 0;

    const param = (err) => {
        if (err || i >= keys.length) {
            if (err) advance(walk, error || err);
            else call(walk, layer, error, path, prefix);
            walk.sync = 0;
            return;
        }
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

function hasCallbacks(router, params) {
    for (const name in router.params) if (name in params) return true;
    return false;
}

/* mergeParams is usually undefined, compared as in advance() */
function withParent({ router, parentParams, index }, params) {
    if (router.mergeParams !== undefined && router.mergeParams) return mergeParams(params, parentParams, index.allOwn);
    return params === EMPTY_PARAMS ? new Params() : params;
}

/* withParent() of the parameters that a path has in a url. Those of the parent are copied first, and these put with them */
function paramsIn({ router, parentParams }, compiled, path) {
    if (!router.mergeParams || typeof parentParams !== 'object' || !parentParams) return compiled.params(path);
    if (0 in parentParams) return mergeParams(compiled.params(path), parentParams, true);
    return compiled.params(path, assign({}, parentParams));
}

/* Object.assign(target, source). That takes three times as long for an object that is a hash table in V8, which one
 * without a prototype is, as parameters are. What a layer of this package found in a path has no symbols */
function assign(target, source, hasNoSymbols) {
    if (!hasNoSymbols && Object.getOwnPropertySymbols(source).length !== 0) return Object.assign(target, source);
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) target[keys[i]] = source[keys[i]];
    return target;
}

function mergeParams(params, parent, isOwn) {
    if (typeof parent !== 'object' || !parent) return params === EMPTY_PARAMS ? new Params() : params;
    const merged = assign({}, parent);
    /* An open layer has nothing to add unless it inherits numbered parameters. */
    if (params === EMPTY_PARAMS) {
        if (!(0 in Params.prototype)) return merged;
        params = new Params();
    }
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
Object.defineProperty(Router, 'handleApp', { value: handleApp });
