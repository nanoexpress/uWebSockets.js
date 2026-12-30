'use strict';

/* A route: the handlers of one path by method, dispatched in the order they were added, as in router 2 */

const Layer = require('./router-layer');
const { methods } = require('./utils');

/* What Object.create(null) makes is a hash table in V8, slower to read */
const withoutPrototype = (object) => Object.setPrototypeOf(object, null);

/* The names of the methods as requests have them. V8 finds one of these in the methods of a route by its address, where a
 * string that toLowerCase() makes for a request is hashed, looked up among all names and compared by its characters */
const NAMES = withoutPrototype(Object.fromEntries(methods.map((name) => [name.toUpperCase(), name])));

function Route(path) {
    this.path = path;
    /* with room for one handler, where V8 makes room for 17 at the first push(). Not of a constant: V8 on Node 22 drops the room then */
    this.stack = [path];
    this.stack.pop();
    this.methods = withoutPrototype({});
    /* whether its handlers read req.query again, see utils.js; no key of the route to a program */
    Object.defineProperty(this, '_queryReads', { value: { score: 0 }, configurable: true });
}

/* The name of a method in this.methods. HEAD is for the handlers of GET unless it has its own */
Route.prototype._nameOf = function _nameOf(method) {
    if (method === 'GET') return 'get';
    const name = typeof method === 'string' ? NAMES[method] ?? method.toLowerCase() : method;
    return name === 'head' && !this.methods.head ? 'get' : name;
};

Route.prototype._handlesMethod = function _handlesMethod(method) {
    const methods = this.methods;
    return Boolean((method === 'GET' ? methods.get : methods[this._nameOf(method)]) || methods._all);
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

const isFor = (layer, name) => !layer.method || layer.method === name;

/* Where in the stack the handler for a method is when there is just one, else -1 */
Route.prototype._onlyHandler = function _onlyHandler(method) {
    const stack = this.stack;
    const name = this._nameOf(method);
    let only = -1;
    for (let i = 0; i < stack.length; i++) {
        if (!isFor(stack[i], name)) continue;
        if (only !== -1) return -1;
        only = i;
    }
    return only;
};

Route.prototype.dispatch = function dispatch(req, res, done) {
    if (this.stack.length === 0) return done();
    req.route = this;
    this._runFrom(0, req.method, req, res, done);
};

/* Runs the handlers for a method from stack[idx] on: the one the request came to the route with, whatever a handler makes
 * of req.method */
Route.prototype._runFrom = function _runFrom(idx, method, req, res, done, error) {
    const stack = this.stack;
    const name = this._nameOf(method);
    let sync = 0;
    next(error);

    function next(err) {
        if (err && err === 'route') return done();
        if (err && err === 'router') return done(err);
        if (idx >= stack.length) return done(err);
        if (++sync > 100) return setImmediate(next, err);
        while (idx < stack.length && !isFor(stack[idx], name)) idx++;
        if (idx >= stack.length) return done(err);
        const layer = stack[idx++];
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
