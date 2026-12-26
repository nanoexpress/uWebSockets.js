'use strict';

/* A layer of a router or of a route: a path, how it matches, and the handler it calls, as in router 2 */

const { types } = require('util');
const { compile } = require('./router-path');
const tracing = require('./router-tracing');

/* depd, loaded by the first deprecation */
let deprecate;

const TRAILING_SLASHES = /\/+$/;

/* "/foo/" matches as "/foo" unless the router is strict */
const loosen = (path) => (path instanceof RegExp || path === '/' ? path : String(path).replace(TRAILING_SLASHES, ''));

/* What has a then(), as the router of Express asks; a handler that returns its response, as (req, res) => res.send()
 * does, is asked no more than that */
function isPromise(value) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || typeof value.then !== 'function') return false;
    if (!(value instanceof Promise)) (deprecate ??= require('./lib/depd')('router'))('handlers that are Promise-like are deprecated, use a native Promise instead');
    return true;
}

/* Asked of the addon, on Bun of Bun, for which what is no promise is fulfilled too (an object with the prototype of one).
 * Where the addon does not load, no promise is known to be fulfilled */
const isFulfilled = process.versions.bun !== undefined
    ? (value) => Bun.peek.status(value) === 'fulfilled' && types.isPromise(value)
    : require('../index.js')[Symbol.for('uWS.isFulfilled')] ?? (() => false);
const { then } = Promise.prototype;

/* Whether what the handler of a layer returned is a promise that can reject. That of an async function which awaited nothing
 * is fulfilled by now, and to ask costs a fraction of what a then() does. A handler whose promise was not is asked about no
 * more: most await something each time. (A then() or a constructor, which then() calls, that is not the promise's own is called) */
function canReject(layer, value) {
    if (!isPromise(value)) return false;
    if (!layer._settles || value.then !== then || value.constructor !== Promise) return true;
    if (isFulfilled(value)) return false;
    /* (a frozen layer is asked each time) */
    Reflect.set(layer, '_settles', false);
    return true;
}

/* "/" as every handler of a route has it */
const ROOT_PATHS = [compile('/', { sensitive: false, end: true, trailing: true })];

function Layer(path, options, fn) {
    if (!(this instanceof Layer)) return new Layer(path, options, fn);
    const opts = options || {};
    const matchOptions = {
        sensitive: opts.sensitive,
        end: opts.end === undefined ? true : opts.end,
        trailing: !opts.strict,
    };
    const compileOne = (p) => compile(opts.strict ? p : loosen(p), matchOptions);
    this.handle = fn;
    this.name = fn.name || '<anonymous>';
    this.rawPath = Array.isArray(path) ? path.flat(Infinity) : path;
    this.slash = path === '/' && opts.end === false;
    if (Array.isArray(path)) this.paths = this.rawPath.map(compileOne);
    else this.paths = path === '/' && matchOptions.end === true && !opts.strict && !opts.sensitive ? ROOT_PATHS : [compileOne(path)];
    /* 0 for "/" of use(), which every path matches, else that of its paths, of several the greatest */
    this.kind = this.slash ? 0 : this.paths.length === 1 ? this.paths[0].kind : Math.max(...this.paths.map((compiled) => compiled.kind));
    /* the handler and its number of parameters as registered: reading that of a function is a call in V8 */
    this._handle = fn;
    this._length = fn.length;
    /* whether each promise it returned was fulfilled by then, see canReject() */
    this._settles = true;
    this.route = undefined;
    this.method = undefined;
}

/* As router 2 has them, which this layer does not use */
Object.defineProperty(Layer.prototype, 'matchers', {
    get() { return this.paths.map((compiled) => (p) => compiled.match(p)); },
});

/* { params, path, keys, pattern } or false. Throws when a parameter does not decode */
Layer.prototype.match = function match(path) {
    if (path == null) return false;
    const { paths, rawPath } = this;
    if (this.slash) return { params: {}, path: '', keys: [], pattern: rawPath };
    for (let i = 0; i < paths.length; i++) {
        const found = paths[i].match(path);
        if (found === false) continue;
        const pattern = Array.isArray(rawPath) ? rawPath[i] : rawPath;
        return { params: found.params, path: found.path, keys: Object.keys(found.params), pattern };
    }
    return false;
};

/* A promise that a handler returns goes to next() when it rejects */
function followPromise(layer, returned, next) {
    if (canReject(layer, returned)) returned.then(null, (error) => next(error || new Error('Rejected promise')));
}

Layer.prototype.handleRequest = function handleRequest(req, res, next) {
    const fn = this.handle;
    if ((fn === this._handle ? this._length : fn.length) > 3) return next();
    /* of a route its handlers are traced, not the layer that leads to them */
    if (tracing.isOn && this.route === undefined) return tracing.traceRequest(this, fn, req, res, next);
    try {
        const ret = fn(req, res, next);
        if (ret !== undefined) followPromise(this, ret, next);
    } catch (err) {
        next(err);
    }
};

Layer.prototype.handleError = function handleError(error, req, res, next) {
    const fn = this.handle;
    if ((fn === this._handle ? this._length : fn.length) !== 4) return next(error);
    if (tracing.isOn) return tracing.traceError(this, fn, error, req, res, next);
    try {
        followPromise(this, fn(error, req, res, next), next);
    } catch (err) {
        next(err);
    }
};

module.exports = Layer;
module.exports.isPromise = isPromise;
module.exports.followPromise = followPromise;
