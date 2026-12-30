'use strict';

/* An application gives a request and its response its own prototypes. V8 takes up to 9,000 instructions to change one, more
 * with each field of the object, and only what the program or a tool calls can see it: a request on its way through mounted
 * applications gets the prototypes of the one it is in when something is about to be called, not before */

const { isProxy } = require('util').types;
const { handleRequest } = require('./router-layer').prototype;
const tracing = require('./router-tracing');

const isBun = process.versions.bun !== undefined;

/* The request that has yet to get the prototypes of an application. Never while others run. made: where nothing was called
 * for it before, the application with whose prototypes it was made, else null. isNew: whether it waits since it was made */
const waiting = { req: null, app: null, made: null, isNew: false };

/* Only for Node.js 22, and to be deleted with it: takeRequest() and takeResponse() then are Object.setPrototypeOf(). There V8
 * makes a new hidden class each time a property is added to an object that had some when its prototype was changed, and each
 * later access to the object takes thousands of instructions. So what will probably come is added before the change. Objects
 * made of a request or response, and proxies, are left alone. route: where one is called next, and not a middleware */
const isForgetful = Number.parseInt(process.versions.node) < 24;
const isLayers = (object, field) => !isProxy(object) && Object.hasOwn(object, field);
const PASSING = Symbol('passing');
const takeRequest = isForgetful ? (req, request, route) => {
    if (!isLayers(req, '_uwsReq')) {
        Object.setPrototypeOf(req, request);
    } else if (route !== undefined && !('route' in request)) {
        /* where req.query is kept */
        const { _parsed, _queryText, _queryFound } = req;
        req.route = route;
        req._parsed = _parsed;
        req._queryText = _queryText;
        req._queryFound = _queryFound;
        Object.setPrototypeOf(req, request);
    } else {
        /* A middleware comes before the route, and adds what it likes. A property that is there only while the prototype
         * changes makes the request a hash table: its class stays the same whatever is added */
        req[PASSING] = true;
        Object.setPrototypeOf(req, request);
        delete req[PASSING];
    }
} : Object.setPrototypeOf;
const takeResponse = isForgetful ? (res, response) => {
    if (isLayers(res, '_uws')) {
        /* where res.locals, the values of header fields and what req.ip asks are kept */
        const { _locals, _ownValues, _socket } = res;
        res._locals = _locals;
        res._ownValues = _ownValues;
        res._socket = _socket;
    }
    Object.setPrototypeOf(res, response);
} : Object.setPrototypeOf;

/* For a request that the server has made with the prototypes of the first application of a node, see learn() */
function beginWaiting(req, app, node) {
    node.guesses++;
    waiting.req = req;
    waiting.app = app;
    waiting.made = node.first;
    waiting.isNew = true;
}

/* Called where waiting.req is the request, before anything of the program is. route: as takeRequest() has it */
function settle(route) {
    const { req, app, made, isNew } = waiting;
    const { res } = req;
    waiting.req = null;
    if (Object.getPrototypeOf(req) !== app.request) takeRequest(req, app.request, route);
    if (Object.getPrototypeOf(res) !== app.response) takeResponse(res, app.response);
    if (made !== null && made !== app) learn(res._server, req.originalUrl || req.url, app, isNew);
}

/* On the function by which an application is mounted, that function: a wrapper may be given its properties */
const MOUNT = Symbol('mount');

/* Whether a layer leads into a mounted application, and calls nothing else */
const isMount = ({ handle, _handle, handleRequest: call }) => handle[MOUNT] === handle && handle === _handle && call === handleRequest && !tracing.isOn;

/* The routers that applications made for themselves, or the last request got. app.router is not read for a look ahead: a program
 * may have put a getter of its own there, that is asked once for each request */
const routers = new WeakMap();

/* The server makes the next request for such a path with the prototypes of this application. When that is wrong, settle()
 * puts it right. Not where a middleware comes first, see comesFirst(). And not on Bun, where a change costs a tenth,
 * and a request has url and method on its prototype, which hides from hidesFields() what a program puts there */
function learn(server, url, app, isNew) {
    if (isBun) return;
    const router = routers.get(server._app);
    /* The application has not made a router, so the program put one there: from now on note the one that requests get */
    if (router === undefined) server._handleOwn &&= server._handleOwn.noting;
    const index = router?._known?.index;
    if (!index?.root) return;
    const node = index.find(url);
    if (node.first === undefined) return;
    /* where requests wait from the start, this one did until a middleware behind the first route was called */
    if (!isNew && node.first !== null) return;
    /* A wrong guess costs a change when the application of the server is the first after all, a right one saves it: no more
     * of them where one of eight is wrong, but for the first few */
    if (app === server._app) node.wrongGuesses++;
    node.first = node.wrongGuesses * 8 <= node.guesses + 16 && comesFirst(node) && canStartWith(app, server._app) ? app : undefined;
    server._index = index;
}

/* Whether a mounted application comes before all middleware of a node. On Node 22 one wrong guess is enough for V8 to make slower
 * code of the router, as takeRequest() then makes a hash table of the request */
function comesFirst(node) {
    let { next } = node.start;
    while (next.layer !== null && next.layer.route !== undefined) next = next.next;
    return next.layer !== null && isMount(next.layer);
}

/* Whether the constructors of http.js can set their fields under the prototypes of an application: not where a program has
 * defined a getter or a constant, which the fields of an object that is there already hide */
function canStartWith(app, outer) {
    return [[app.request, outer.request], [app.response, outer.response]].every(([proto, end]) => {
        for (let object = proto; object !== end; object = Object.getPrototypeOf(object)) {
            if (object === null || Object.values(Object.getOwnPropertyDescriptors(object)).some(({ writable }) => !writable)) return false;
        }
        return true;
    });
}

/* The same for each guess, by the names that Express sets on a request: a getter that is newer than what canStartWith() saw */
const hidesFields = (request) => 'url' in request || 'method' in request || 'originalUrl' in request || 'baseUrl' in request
    || 'params' in request || 'next' in request;

module.exports = { routers, waiting, settle, beginWaiting, takeRequest, takeResponse, isMount, hidesFields, MOUNT };
