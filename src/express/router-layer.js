'use strict';

/* A layer of a router or of a route: a path, how it matches, and the handler it calls, as in router 2 */

const { matcher } = require('./router-path');
const deprecate = require('./lib/depd')('router');

const TRAILING_SLASHES = /\/+$/;

/* "/foo/" matches as "/foo" unless the router is strict */
const loosen = (path) => (path instanceof RegExp || path === '/' ? path : String(path).replace(TRAILING_SLASHES, ''));

function isPromise(value) {
    if (value instanceof Promise) return true;
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || typeof value.then !== 'function') return false;
    deprecate('handlers that are Promise-like are deprecated, use a native Promise instead');
    return true;
}

function Layer(path, options, fn) {
    if (!(this instanceof Layer)) return new Layer(path, options, fn);
    const opts = options || {};
    const matchOptions = {
        sensitive: opts.sensitive,
        end: opts.end === undefined ? true : opts.end,
        trailing: !opts.strict,
    };
    const matcherOf = (p) => matcher(opts.strict ? p : loosen(p), matchOptions);
    this.handle = fn;
    this.name = fn.name || '<anonymous>';
    this.slash = path === '/' && opts.end === false;
    this.matchers = (Array.isArray(path) ? path.flat(Infinity) : [path]).map(matcherOf);
    this.route = undefined;
    this.method = undefined;
}

/* { params, path } or false. Throws when a parameter does not decode */
Layer.prototype.match = function match(path) {
    if (path == null) return false;
    if (this.slash) return { params: {}, path: '' };
    const matchers = this.matchers;
    for (let i = 0; i < matchers.length; i++) {
        const found = matchers[i](path);
        if (found !== false) return found;
    }
    return false;
};

const noop = () => {};

/* A promise that a handler returns goes to next() when it rejects */
function onRejected(next) {
    return (error) => next(error || new Error('Rejected promise'));
}

Layer.prototype.handleRequest = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next();
    try {
        const ret = fn(req, res, next);
        if (isPromise(ret)) ret.then(noop, onRejected(next));
    } catch (err) {
        next(err);
    }
};

Layer.prototype.handleError = function handleError(error, req, res, next) {
    const fn = this.handle;
    if (fn.length !== 4) return next(error);
    try {
        const ret = fn(error, req, res, next);
        if (isPromise(ret)) ret.then(noop, onRejected(next));
    } catch (err) {
        next(err);
    }
};

module.exports = Layer;
module.exports.isPromise = isPromise;
