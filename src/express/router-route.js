'use strict';

/* A route: the handlers of one path by method, dispatched in the order they were added, as in router 2 */

const Layer = require('./router-layer');
const { methods } = require('./utils');

function Route(path) {
    this.path = path;
    this.stack = [];
    this.methods = Object.create(null);
}

Route.prototype._handlesMethod = function _handlesMethod(method) {
    if (this.methods._all) return true;
    let name = typeof method === 'string' ? method.toLowerCase() : method;
    if (name === 'head' && !this.methods.head) name = 'get';
    return Boolean(this.methods[name]);
};

/* The methods this route answers, uppercased, HEAD included where GET is; '*' for all() if asked */
Route.prototype._methods = function _methods(includeAll) {
    const list = [];
    for (const method of Object.keys(this.methods)) {
        if (method === '_all') {
            if (includeAll) list.push('*');
        } else {
            list.push(method.toUpperCase());
        }
    }
    if (this.methods.get && !this.methods.head) list.push('HEAD');
    return list;
};

Route.prototype.dispatch = function dispatch(req, res, done) {
    const stack = this.stack;
    if (stack.length === 0) return done();
    let idx = 0;
    let sync = 0;
    let method = typeof req.method === 'string' ? req.method.toLowerCase() : req.method;
    if (method === 'head' && !this.methods.head) method = 'get';
    req.route = this;
    next();

    function next(err) {
        if (err && err === 'route') return done();
        if (err && err === 'router') return done(err);
        if (idx >= stack.length) return done(err);
        if (++sync > 100) return setImmediate(next, err);
        let layer;
        let match = false;
        while (match !== true && idx < stack.length) {
            layer = stack[idx++];
            match = !layer.method || layer.method === method;
        }
        if (match !== true) return done(err);
        if (err) layer.handleError(err, req, res, next);
        else layer.handleRequest(req, res, next);
        sync = 0;
    }
};

function addHandlers(route, method, args) {
    const callbacks = args.flat(Infinity);
    if (callbacks.length === 0) throw new TypeError('argument handler is required');
    for (const fn of callbacks) {
        if (typeof fn !== 'function') throw new TypeError('argument handler must be a function');
        const layer = new Layer('/', {}, fn);
        layer.method = method;
        route.methods[method === undefined ? '_all' : method] = true;
        route.stack.push(layer);
    }
    return route;
}

Route.prototype.all = function all(...handlers) {
    return addHandlers(this, undefined, handlers);
};

for (const method of methods) {
    Route.prototype[method] = function (...handlers) {
        return addHandlers(this, method, handlers);
    };
}

module.exports = Route;
