'use strict';

/* The router of Express 5 (the npm module router 2): middleware and routes in the order they were
 * added, mounted paths cut off req.url while their handlers run, router.param callbacks, OPTIONS
 * answered from the routes that match.
 *
 * A request going through a router is a Dispatch: its state, and the one function made for it,
 * next(), which its handlers are given. A layer is found by findLayer() alone, which tests the
 * layers in order */

const Layer = require('./router-layer');
const Route = require('./router-route');
const { methods } = require('./utils');
const parseUrl = require('./lib/parseurl');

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
    router.stack = [];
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

function getPathname(req) {
    try {
        return parseUrl(req).pathname;
    } catch (err) {
        return undefined;
    }
}

/* "http://host" of an absolute-form url ("http://host/path"), which the path of a mount is cut after */
function getProtohost(url) {
    if (typeof url !== 'string' || url.length === 0 || url[0] === '/') return '';
    const search = url.indexOf('?');
    const pathLength = search !== -1 ? search : url.length;
    const fqdn = url.substring(0, pathLength).indexOf('://');
    return fqdn !== -1 ? url.substring(0, url.indexOf('/', 3 + fqdn)) : '';
}

/* The next layer from stack[idx] on that matches, its match in state.match. An error that matching
 * throws becomes the error passed on */
function findLayer(state, path) {
    const stack = state.stack;
    const req = state.req;
    while (state.idx < stack.length) {
        const layer = stack[state.idx++];
        let match;
        try {
            match = layer.match(path);
        } catch (err) {
            state.error = state.error || err;
            continue;
        }
        if (match === false) continue;
        const route = layer.route;
        if (route !== undefined) {
            /* routes do not match with a pending error */
            if (state.error) continue;
            const method = req.method;
            const hasMethod = route._handlesMethod(method);
            if (!hasMethod && method === 'OPTIONS' && state.options !== null) state.options.push(...route._methods());
            if (!hasMethod && method !== 'HEAD') continue;
        }
        state.match = match;
        return layer;
    }
    return null;
}

/* One request going through one router. All fields are set here, in one order */
function Dispatch(router, req, res, callback) {
    this.router = router;
    this.req = req;
    this.res = res;
    this.callback = callback;
    /* what findLayer() works on; error is the error being passed on */
    this.stack = router.stack;
    this.idx = 0;
    this.error = null;
    this.match = null;
    this.options = req.method === 'OPTIONS' ? [] : null;
    this.protohost = getProtohost(req.url);
    this.parentParams = req.params;
    this.parentUrl = req.baseUrl || '';
    /* what restore() puts back */
    this.savedBaseUrl = req.baseUrl;
    this.savedNext = req.next;
    /* the mount path cut off req.url, and whether a "/" was put in front of what is left */
    this.removed = '';
    this.slashAdded = false;
    this.sync = 0;
    this.paramCalled = null;
    this.next = (err) => nextLayer(this, err);
}

Router.prototype.handle = function handle(req, res, callback) {
    if (!callback) throw new TypeError('argument callback is required');
    const dispatch = new Dispatch(this, req, res, callback);
    req.next = dispatch.next;
    req.baseUrl = dispatch.parentUrl;
    req.originalUrl = req.originalUrl || req.url;
    nextLayer(dispatch, undefined);
};

function restore(d, err) {
    const req = d.req;
    req.baseUrl = d.savedBaseUrl;
    req.next = d.savedNext;
    req.params = d.parentParams;
    d.callback(err);
}

function done(d, err) {
    const allowed = d.options;
    if (allowed === null || err || allowed.length === 0) return restore(d, err);
    try {
        sendOptions(d.res, allowed);
    } catch (e) {
        restore(d, e);
    }
}

function nextLayer(d, err) {
    const req = d.req;
    d.error = err === 'route' ? null : err;
    if (d.slashAdded) {
        const url = req.url;
        if (url === '/' || url.startsWith('/?') || (d.removed.endsWith('/') && url[0] === '/')) req.url = url.slice(1);
        d.slashAdded = false;
    }
    if (d.removed.length !== 0) {
        req.baseUrl = d.parentUrl;
        req.url = d.protohost + d.removed + req.url.slice(d.protohost.length);
        d.removed = '';
    }
    if (d.error === 'router') {
        setImmediate(done, d, null);
        return;
    }
    if (d.idx >= d.stack.length) {
        setImmediate(done, d, d.error);
        return;
    }
    if (++d.sync > 100) {
        setImmediate(nextLayer, d, err);
        return;
    }
    const path = getPathname(req);
    if (path == null) return done(d, d.error);
    const layer = findLayer(d, path);
    if (layer === null) return done(d, d.error);

    const router = d.router;
    const match = d.match;
    /* the names of the parameters, taken before mergeParams() renumbers them, when a router.param callback wants one */
    const keys = hasParamCallbacks(router.params, match.params) ? Object.keys(match.params) : null;
    if (layer.route !== undefined) req.route = layer.route;
    req.params = router.mergeParams ? mergeParams(match.params, d.parentParams) : match.params;
    const layerError = d.error;
    if (keys === null) {
        run(d, layer, layerError, match.path, path);
        d.sync = 0;
    } else {
        processParams(d, keys, (paramError) => {
            if (paramError) nextLayer(d, layerError || paramError);
            else run(d, layer, layerError, match.path, path);
            d.sync = 0;
        });
    }
}

function run(d, layer, layerError, layerPath, path) {
    const req = d.req;
    const next = d.next;
    if (layer.route !== undefined) {
        layer.handleRequest(req, d.res, next);
        return;
    }
    if (layerPath.length !== 0) {
        /* the mount path is a whole prefix of the path, ending at a "/" */
        if (layerPath !== path.substring(0, layerPath.length)) return next(layerError);
        const c = path[layerPath.length];
        if (c && c !== '/') return next(layerError);
        d.removed = layerPath;
        req.url = d.protohost + req.url.slice(d.protohost.length + layerPath.length);
        if (!d.protohost && req.url[0] !== '/') {
            req.url = '/' + req.url;
            d.slashAdded = true;
        }
        req.baseUrl = d.parentUrl + (layerPath[layerPath.length - 1] === '/' ? layerPath.substring(0, layerPath.length - 1) : layerPath);
    }
    if (layerError) layer.handleError(layerError, req, d.res, next);
    else layer.handleRequest(req, d.res, next);
}

/* The router.param callbacks of the parameters of a layer, in order. One called before with the
 * same value in this request is not called again */
function processParams(d, keys, finish) {
    const req = d.req;
    const res = d.res;
    const paramCallbacks = d.router.params;
    const paramCalled = (d.paramCalled ??= Object.create(null));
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

function hasParamCallbacks(callbacks, params) {
    for (const key in params) if (callbacks[key] !== undefined) return true;
    return false;
}

function mergeParams(params, parent) {
    if (typeof parent !== 'object' || !parent) return params;
    const merged = Object.assign({}, parent);
    if (!(0 in params) || !(0 in parent)) return Object.assign(merged, params);
    let i = 0;
    let o = 0;
    while (i in params) i++;
    while (o in parent) o++;
    /* numbered parameters of the child follow those of the parent */
    for (i--; i >= 0; i--) {
        params[i + o] = params[i];
        if (i < o) delete params[i];
    }
    return Object.assign(merged, params);
}

function sendOptions(res, allowed) {
    const unique = Object.create(null);
    for (const method of allowed) unique[method] = true;
    const allow = Object.keys(unique).sort().join(', ');
    res.setHeader('Allow', allow);
    res.setHeader('Content-Length', Buffer.byteLength(allow));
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
        this.stack.push(new Layer(path, { sensitive: this.caseSensitive, strict: false, end: false }, fn));
    }
    return this;
};

Router.prototype.route = function route(path) {
    const newRoute = new Route(path);
    const layer = new Layer(path, { sensitive: this.caseSensitive, strict: this.strict, end: true }, function handle(req, res, next) {
        newRoute.dispatch(req, res, next);
    });
    layer.route = newRoute;
    this.stack.push(layer);
    return newRoute;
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
