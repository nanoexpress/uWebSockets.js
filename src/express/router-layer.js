'use strict';

/* A layer of a router or of a route: a path, how it matches, and the handler it calls, as in router 2 */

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
function onRejected(next) {
    return (error) => next(error || new Error('Rejected promise'));
}

Layer.prototype.handleRequest = function handleRequest(req, res, next) {
    const fn = this.handle;
    if ((fn === this._handle ? this._length : fn.length) > 3) return next();
    /* of a route its handlers are traced, not the layer that leads to them */
    if (tracing.isOn && this.route === undefined) return tracing.traceRequest(this, fn, req, res, next);
    try {
        const ret = fn(req, res, next);
        if (ret !== undefined && isPromise(ret)) ret.then(null, onRejected(next));
    } catch (err) {
        next(err);
    }
};

Layer.prototype.handleError = function handleError(error, req, res, next) {
    const fn = this.handle;
    if ((fn === this._handle ? this._length : fn.length) !== 4) return next(error);
    if (tracing.isOn) return tracing.traceError(this, fn, error, req, res, next);
    try {
        const ret = fn(error, req, res, next);
        if (isPromise(ret)) ret.then(null, onRejected(next));
    } catch (err) {
        next(err);
    }
};

module.exports = Layer;
module.exports.isPromise = isPromise;
