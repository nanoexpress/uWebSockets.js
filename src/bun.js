/* uWS.App for Bun, on Bun.serve: what index.js exports when the engine is Bun, where the native
 * addon does not load. The router follows HttpRouter.h and use() and setYield() follow
 * AppWrapper.h, so an app routes the same on both engines. tests/yield.js runs on both.
 *
 * Not here: H3App, getParts, DeclarativeResponse responses, server names (domain() stays on the one
 * router), filter and app descriptors. Bun adds a content-type to a body that has none, sends a
 * body written in pieces chunked (no content-length), and its WebSocket settings are per server:
 * those of the first ws() route are used. */

const EMPTY = new ArrayBuffer(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* what a response is set to by upgrade(): fetch then returns nothing */
const UPGRADED = {};
/* bodies with a content-length up to this are read in one piece */
const WHOLE_BODY_LIMIT = 1024 * 1024;
const STREAM_HIGH_WATER_MARK = 256 * 1024;

/* the methods a route of Bun.serve can be given for */
const NATIVE_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

const NOT_FOUND = '<html><body><h1>File Not Found</h1><hr><i>uWebSockets/20 Server</i></body></html>';
const REQ_INVALID = 'uWS.HttpRequest must not be accessed after await or route handler return. See documentation for uWS.HttpRequest and consult the user manual.';
const RES_INVALID = 'uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response. See documentation for uWS.HttpResponse and consult the user manual.';
const WS_INVALID = 'Invalid access of closed uWS.WebSocket/SSLWebSocket.';
const NO_RESPONSE = 'Returning from a request handler without responding or attaching an abort handler is forbidden!';
const ROUTES_LOCKED = 'Routes cannot be changed from inside a uWS.App.use handler.';
const ASYNC_USE = 'Error: An async uWS.App.use handler must attach uWS.HttpResponse.onAborted before its first await, and respond. The request was closed.';

const text = (value) => (typeof value === 'string' ? value : decoder.decode(value));

/* a copy: the caller may reuse its buffer once the call returns */
const bytes = (value) => {
    if (typeof value === 'string') return encoder.encode(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
};

const arrayBuffer = (chunk) => (chunk.byteLength === chunk.buffer.byteLength
    ? chunk.buffer : chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));

/* "::ffff:127.0.0.1" the way the addon writes it: all eight groups, four digits each */
const addressText = (address) => {
    if (!address.includes(':')) return address;
    const v4 = address.includes('.') ? address.slice(address.lastIndexOf(':') + 1).split('.').map(Number) : null;
    const groups = v4 ? `${address.slice(0, address.lastIndexOf(':') + 1)}${(v4[0] << 8 | v4[1]).toString(16)}:${(v4[2] << 8 | v4[3]).toString(16)}` : address;
    const [head, tail] = groups.split('::').map((part) => (part ? part.split(':') : []));
    const all = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
    return all.map((group) => group.padStart(4, '0')).join(':');
};

/* a response that resets the connection */
const closedResponse = () => new Response(new ReadableStream({ start(controller) { controller.error(); } }));

/* The matching tree of HttpRouter.h. One handler per node; a handler returns true when the request is
 * taken and false when the next one is to be tried */
class Node {
    constructor(name, high) {
        this.name = name;
        this.high = high;
        this.children = [];
        this.handler = null;
    }
}

/* "/user/:id" is ["user", ":"], the names are kept by the handler */
const segmentsOf = (pattern) => pattern.split('/').slice(1).map((segment) => (segment[0] === ':' ? ':' : segment));

/* Where the parameters of a pattern are in the segments of a url, and their names */
const parametersOf = (pattern) => {
    const at = [];
    let names = null;
    pattern.split('/').forEach((segment, index) => {
        if (segment[0] === ':') {
            (names ??= {})[segment.slice(1)] = at.length;
            at.push(index);
        }
    });
    return { at, names };
};

/* What Bun.serve takes as a route and matches as the router does: named parameters, each name
 * once, and a wildcard only as the last segment */
const isNative = (pattern) => {
    const segments = pattern.split('/');
    const names = segments.filter((segment) => segment[0] === ':');
    return segments[0] === '' && segments.length > 1 && names.every((name) => name.length > 1) && new Set(names).size === names.length
        && segments.every((segment, index) => (segment.includes('*') ? segment === '*' && index === segments.length - 1 : !segment.includes(':', 1)));
};

/* Upgrade routes first. Then static, parameter, wildcard; the tree of use() the other way around */
function addHandler(tree, pattern, handler, high, wildcardsFirst) {
    const rank = (node) => {
        const kind = node.name === '*' ? 2 : node.name === ':' ? 1 : 0;
        return (node.high ? 0 : 3) + (wildcardsFirst ? 2 - kind : kind);
    };
    let node = tree;
    for (const name of segmentsOf(pattern)) {
        let child = node.children.find((c) => c.name === name && c.high === high);
        if (!child) {
            child = new Node(name, high);
            let at = 0;
            while (at < node.children.length && rank(node.children[at]) <= rank(child)) at++;
            node.children.splice(at, 0, child);
        }
        node = child;
    }
    node.handler = handler;
}

function runHandlers(node, segments, at, res, req) {
    if (at === segments.length) {
        return node.handler !== null && node.handler(res, req);
    }
    const segment = segments[at];
    const children = node.children;
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const name = child.name;
        if (name === '*') {
            if (child.handler !== null && child.handler(res, req)) return true;
        } else if (name === ':' ? segment.length !== 0 : name === segment) {
            if (runHandlers(child, segments, at + 1, res, req)) return true;
        }
    }
    return false;
}

/* The handlers runHandlers would call for every url that matches the segments of a pattern, in its
 * order, were none to take the request. False when that depends on the url: a parameter or a
 * wildcard of the pattern where the tree has a segment that only some urls have */
function collectHandlers(node, segments, at, handlers) {
    if (at === segments.length) {
        if (node.handler !== null) handlers.push(node.handler);
        return true;
    }
    const segment = segments[at];
    for (const child of node.children) {
        if (child.name === '*') {
            if (child.handler !== null) handlers.push(child.handler);
        } else if (segment === '*' || (segment === ':' && child.name !== ':')) {
            return false;
        } else if (segment === ':' || (child.name === ':' ? segment.length !== 0 : child.name === segment)) {
            if (!collectHandlers(child, segments, at + 1, handlers)) return false;
        }
    }
    return true;
}

class HttpRequest {
    /* url and segments are known ahead for a static route that Bun matched, see _routes() */
    constructor(request, url, segments) {
        this._request = request;
        this._url = url;
        this._segments = segments;
        /* null until the url is read, undefined when it has none */
        this._query = null;
        /* parametersOf() the pattern of the handler that is running */
        this._pattern = null;
        this._yield = false;
    }

    /* request.url is the costly part of a request: read when it is asked for */
    _parse() {
        const url = this._request.url;
        /* past "http://" or "https://" and the host */
        const start = url.indexOf('/', 8);
        const query = url.indexOf('?', start);
        this._query = query === -1 ? undefined : url.slice(query + 1);
        return query === -1 ? url.slice(start) : url.slice(start, query);
    }

    /* as with the addon, the request is gone once its handlers have returned */
    _live() {
        const request = this._request;
        if (request === null) throw new Error(REQ_INVALID);
        return request;
    }

    getHeader(lowerCaseKey) {
        return this._live().headers.get(text(lowerCaseKey)) ?? '';
    }

    getParameter(index) {
        this._live();
        const pattern = this._pattern;
        if (typeof index !== 'number') index = pattern.names?.[text(index)];
        const at = pattern.at[index];
        return at === undefined ? '' : (this._segments ??= this.getUrl().split('/'))[at];
    }

    getUrl() {
        this._live();
        return this._url ??= this._parse();
    }

    getMethod() {
        return this._live().method.toLowerCase();
    }

    getCaseSensitiveMethod() {
        return this._live().method;
    }

    getQuery(key) {
        this._live();
        if (this._query === null) this._parse();
        if (key === undefined || this._query === undefined) return this._query;
        return new URLSearchParams(this._query).get(key) ?? undefined;
    }

    forEach(cb) {
        this._live().headers.forEach((value, key) => cb(key, value));
    }

    setYield(_yield) {
        this._live();
        this._yield = _yield;
        return this;
    }
}

class HttpResponse {
    constructor(request, server) {
        this._request = request;
        this._server = server;
        this._status = 200;
        this._headers = undefined;
        /* responded, upgraded, closed or aborted: nothing more can be done with it */
        this._done = false;
        this._onAborted = null;
        /* the answer, while the handlers run. Once fetch has returned a promise, _resolve takes it */
        this._response = undefined;
        this._resolve = null;
        /* of the body stream that write() and tryEnd() start */
        this._controller = null;
        this._offset = 0;
        this._onWritable = null;
        this._blocked = false;
    }

    _open() {
        if (this._done) throw new Error(RES_INVALID);
    }

    _respond(response) {
        if (this._resolve === null) this._response = response;
        else this._resolve(response === UPGRADED ? undefined : response);
    }

    _init() {
        return this._status === 200 && this._headers === undefined ? undefined : { status: this._status, headers: this._headers };
    }

    _stream() {
        const stream = new ReadableStream({
            start: (controller) => { this._controller = controller; },
            pull: () => {
                if (this._blocked && this._onWritable !== null) {
                    this._blocked = false;
                    this._onWritable(this._offset);
                }
            },
            cancel: () => this._abort(),
        }, { highWaterMark: STREAM_HIGH_WATER_MARK, size: (chunk) => chunk.byteLength });
        this._respond(new Response(stream, this._init()));
        return this._controller;
    }

    _enqueue(controller, chunk) {
        const data = bytes(chunk);
        if (data.byteLength) {
            this._offset += data.byteLength;
            controller.enqueue(data);
        }
    }

    _abort() {
        if (this._done) return;
        this._done = true;
        if (this._onAborted !== null) this._onAborted();
        if (this._resolve !== null) this._resolve(closedResponse());
    }

    writeStatus(status) {
        this._open();
        this._status = parseInt(text(status), 10);
        return this;
    }

    writeHeader(key, value) {
        this._open();
        (this._headers ??= []).push([text(key), text(value)]);
        return this;
    }

    write(chunk) {
        this._open();
        const controller = this._controller ?? this._stream();
        this._enqueue(controller, chunk);
        this._blocked = controller.desiredSize <= 0;
        return !this._blocked;
    }

    end(body, closeConnection) {
        this._open();
        if (closeConnection) this.writeHeader('connection', 'close');
        this._done = true;
        if (this._controller !== null) {
            if (body !== undefined) this._enqueue(this._controller, body);
            this._controller.close();
        } else {
            this._respond(new Response(body, this._init()));
        }
        return this;
    }

    endWithoutBody(reportedContentLength, closeConnection) {
        if (reportedContentLength !== undefined) this.writeHeader('content-length', String(reportedContentLength));
        return this.end(undefined, closeConnection);
    }

    /* Takes the whole chunk, where the addon may take a part of it: getWriteOffset() says so, which
     * is what a caller resumes from in onWritable() */
    tryEnd(fullBodyOrChunk, totalSize) {
        this._open();
        let controller = this._controller;
        if (controller === null) {
            if (fullBodyOrChunk.length >= totalSize || fullBodyOrChunk.byteLength >= totalSize) {
                this.end(fullBodyOrChunk);
                return [true, true];
            }
            controller = this._stream();
        }
        this._enqueue(controller, fullBodyOrChunk);
        const done = this._offset >= totalSize;
        if (done) {
            this._done = true;
            controller.close();
        }
        this._blocked = !done && controller.desiredSize <= 0;
        return [!this._blocked, done];
    }

    close() {
        if (!this._done) {
            const controller = this._controller;
            this._abort();
            if (controller !== null) controller.error();
            else if (this._resolve === null) this._response = closedResponse();
        }
        return this;
    }

    getWriteOffset() {
        this._open();
        return this._offset;
    }

    onWritable(handler) {
        this._open();
        this._onWritable = handler;
        return this;
    }

    onAborted(handler) {
        this._open();
        this._onAborted = handler;
        return this;
    }

    onData(handler) {
        this._open();
        const request = this._request;
        const length = request.headers.get('content-length');
        if (request.body === null) {
            queueMicrotask(() => handler(EMPTY, true));
        } else if (length !== null && Number(length) <= WHOLE_BODY_LIMIT) {
            /* a request that fails is reported by onAborted() */
            request.arrayBuffer().then((body) => handler(body, true), () => {});
        } else {
            (async () => {
                /* one behind, to know which is the last */
                let held;
                for await (const chunk of request.body) {
                    if (held !== undefined) handler(arrayBuffer(held), false);
                    held = chunk;
                }
                handler(held === undefined ? EMPTY : arrayBuffer(held), true);
            })().catch(() => {});
        }
        return this;
    }

    collectBody(maxSize, handler) {
        this._open();
        this._request.arrayBuffer().then((body) => handler(body.byteLength > maxSize ? null : body), () => {});
        return this;
    }

    pause() {}

    resume() {}

    getRemoteAddressAsText() {
        this._open();
        const address = this._server.requestIP(this._request);
        return encoder.encode(address === null ? '' : addressText(address.address)).buffer;
    }

    getRemotePort() {
        this._open();
        const address = this._server.requestIP(this._request);
        return address === null ? 0 : address.port;
    }

    getProxiedRemoteAddressAsText() {
        this._open();
        return EMPTY;
    }

    /* context is what the upgrade handler of ws() got: the behavior of its route */
    upgrade(userData, secWebSocketKey, secWebSocketProtocol, secWebSocketExtensions, context) {
        this._open();
        const protocol = secWebSocketProtocol ? text(secWebSocketProtocol).split(',')[0].trim() : '';
        if (protocol) this.writeHeader('sec-websocket-protocol', protocol);
        const upgraded = this._server.upgrade(this._request, { data: { behavior: context, userData, ws: null }, headers: this._headers });
        this._done = true;
        this._respond(upgraded ? UPGRADED : closedResponse());
    }

    cork(cb) {
        cb();
        return this;
    }
}

/* What a behavior of ws() is called with: the user data of upgrade() is copied onto it, as it is by the addon */
class WebSocket {
    #socket;

    constructor(socket) {
        this.#socket = socket;
    }

    /* null on close */
    _set(socket) {
        this.#socket = socket;
    }

    #live() {
        if (this.#socket === null) throw new Error(WS_INVALID);
        return this.#socket;
    }

    /* 1 sent, 0 buffered as there is backpressure, 2 dropped */
    #sent(result) {
        return result > 0 ? 1 : result === -1 ? 0 : 2;
    }

    send(message, isBinary, compress) {
        const socket = this.#live();
        return this.#sent(isBinary ? socket.sendBinary(typeof message === 'string' ? encoder.encode(message) : message, compress)
            : socket.sendText(text(message), compress));
    }

    getBufferedAmount() {
        return this.#live().getBufferedAmount();
    }

    end(code, shortMessage) {
        this.#live().close(code, shortMessage === undefined ? undefined : text(shortMessage));
    }

    close() {
        this.#live().terminate();
    }

    ping(message) {
        return this.#sent(this.#live().ping(message));
    }

    subscribe(topic) {
        this.#live().subscribe(text(topic));
        return true;
    }

    unsubscribe(topic) {
        const socket = this.#live();
        const subscribed = socket.isSubscribed(text(topic));
        socket.unsubscribe(text(topic));
        return subscribed;
    }

    isSubscribed(topic) {
        return this.#live().isSubscribed(text(topic));
    }

    getTopics() {
        return this.#live().subscriptions;
    }

    publish(topic, message, isBinary, compress) {
        return this.#live().publish(text(topic), frame(message, isBinary), compress) > 0;
    }

    cork(cb) {
        this.#live().cork(cb);
        return this;
    }

    getRemoteAddressAsText() {
        return encoder.encode(addressText(this.#live().remoteAddress)).buffer;
    }

    getUserData() {
        return this;
    }
}

/* Bun sends a string as text and anything else as binary */
const frame = (message, isBinary) => (isBinary ? (typeof message === 'string' ? encoder.encode(message) : message) : text(message));

const websocketHandlers = (behavior = {}) => ({
    maxPayloadLength: behavior.maxPayloadLength,
    idleTimeout: behavior.idleTimeout,
    backpressureLimit: behavior.maxBackpressure,
    closeOnBackpressureLimit: behavior.closeOnBackpressureLimit ? true : undefined,
    sendPings: behavior.sendPingsAutomatically,
    perMessageDeflate: !!behavior.compression,
    open(socket) {
        socket.binaryType = 'arraybuffer';
        const data = socket.data;
        data.ws = Object.assign(new WebSocket(socket), data.userData);
        data.userData = null;
        data.behavior.open?.(data.ws);
    },
    message(socket, message) {
        const handler = socket.data.behavior.message;
        if (handler === undefined) return;
        if (typeof message === 'string') handler(socket.data.ws, encoder.encode(message).buffer, false);
        else handler(socket.data.ws, message, true);
    },
    drain(socket) {
        socket.data.behavior.drain?.(socket.data.ws);
    },
    ping(socket, message) {
        socket.data.behavior.ping?.(socket.data.ws, arrayBuffer(message));
    },
    pong(socket, message) {
        socket.data.behavior.pong?.(socket.data.ws, arrayBuffer(message));
    },
    close(socket, code, reason) {
        const { ws, behavior } = socket.data;
        ws._set(null);
        behavior.close?.(ws, code, encoder.encode(reason ?? '').buffer);
    },
});

class TemplatedApp {
    /* options are those of SSLApp: App takes none, as with the addon */
    constructor(options) {
        this._options = options;
        /* the trees of use(), of each method and of any() */
        this._early = new Node('', false);
        this._methods = new Map();
        this._any = null;
        /* the handlers of use() by pattern */
        this._uses = new Map();
        /* the patterns Bun matches itself, see _routes() */
        this._native = new Set();
        this._locked = false;
        this._behavior = undefined;
        this._servers = [];
        this._fetch = (request, server) => this._handle(request, server);
    }

    _handle(request, server) {
        const res = new HttpResponse(request, server);
        const req = new HttpRequest(request, null, null);
        let handled;
        try {
            const segments = req._segments = (req._url = req._parse()).split('/');
            handled = (this._early.children.length !== 0 && runHandlers(this._early, segments, 1, res, req))
                || this._route(this._methods.get(request.method), segments, res, req)
                || this._route(this._any, segments, res, req);
        } catch (e) {
            handled = this._threw(res, e);
        }
        return this._answer(res, req, handled);
    }

    /* A pattern is a route of Bun.serve where the handlers the router would call are the same for
     * every url that Bun matches to it: then request.url is not read and the tree is not walked.
     * Which pattern Bun picks among those that match does not matter, only that the url matches it.
     * Everything else comes through fetch */
    _routes() {
        const routes = {};
        for (const pattern of this._native) {
            const segments = segmentsOf(pattern);
            segments.unshift('');
            const fixed = !segments.includes(':') && !segments.includes('*');
            for (const method of NATIVE_METHODS) {
                const handlers = [];
                const trees = [this._early, this._methods.get(method), this._any];
                if (!trees.every((tree) => tree == null || collectHandlers(tree, segments, 1, handlers))) continue;
                (routes[pattern] ??= {})[method] = (request, server) => {
                    const res = new HttpResponse(request, server);
                    const req = fixed ? new HttpRequest(request, pattern, segments) : new HttpRequest(request, null, null);
                    let handled = false;
                    try {
                        for (let i = 0; i < handlers.length && !handled; i++) handled = handlers[i](res, req);
                    } catch (e) {
                        handled = this._threw(res, e);
                    }
                    return this._answer(res, req, handled);
                };
            }
        }
        return routes;
    }

    /* routes may change while it listens */
    _changed() {
        for (const server of this._servers) server.reload({ routes: this._routes(), fetch: this._fetch });
        return this;
    }

    /* an uncaught exception, as it is with the addon, and the request does not go on */
    _threw(res, e) {
        res.close();
        queueMicrotask(() => { throw e; });
        return true;
    }

    _answer(res, req, handled) {
        req._request = null;

        if (!handled) {
            res._done = true;
            return new Response(NOT_FOUND, { status: 404 });
        }
        const response = res._response;
        if (response !== undefined) {
            return response === UPGRADED ? undefined : response;
        }
        /* a handler has an abort handler and responds later */
        return new Promise((resolve) => {
            res._resolve = resolve;
            res._request.signal.addEventListener('abort', () => res._abort());
        });
    }

    _route(tree, segments, res, req) {
        return tree != null && runHandlers(tree, segments, 1, res, req);
    }

    _add(method, pattern, handler, high = false) {
        if (this._locked) throw new Error(ROUTES_LOCKED);
        pattern = text(pattern);
        let tree = method === '*' ? this._any : this._methods.get(method);
        if (!tree) {
            tree = new Node('', false);
            if (method === '*') this._any = tree;
            else this._methods.set(method, tree);
        }
        if (isNative(pattern)) this._native.add(pattern);
        const parameters = parametersOf(pattern);
        addHandler(tree, pattern, (res, req) => {
            req._pattern = parameters;
            handler(res, req);
            if (req._yield) {
                req._yield = false;
                return false;
            }
            if (!res._done && res._onAborted === null) throw new Error(NO_RESPONSE);
            return true;
        }, high, false);
        return this._changed();
    }

    /* The handlers of one pattern, in the order they were added. One that responds, or attaches an
     * abort handler without setYield(true), keeps the request */
    _use(handlers, res, req) {
        for (let i = 0; i < handlers.length; i++) {
            const watched = res._onAborted;
            req._pattern = handlers[i].parameters;
            this._locked = true;
            let returned;
            try {
                returned = handlers[i].handler(res, req);
            } finally {
                this._locked = false;
            }
            if (res._done) return true;
            if (req._yield) {
                req._yield = false;
            } else if (res._onAborted !== watched) {
                return true;
            } else if (returned instanceof Promise) {
                console.error(ASYNC_USE);
                res.close();
                return true;
            }
        }
        return false;
    }

    use(pattern, handler) {
        if (this._locked) throw new Error(ROUTES_LOCKED);
        pattern = text(pattern);
        const key = segmentsOf(pattern).join('/');
        if (handler === null) {
            this._uses.delete(key);
            addHandler(this._early, pattern, null, false, true);
            return this._changed();
        }
        let handlers = this._uses.get(key);
        if (handlers === undefined) {
            handlers = [];
            this._uses.set(key, handlers);
            addHandler(this._early, pattern, (res, req) => this._use(handlers, res, req), false, true);
        }
        handlers.push({ handler, parameters: parametersOf(pattern) });
        return this._changed();
    }

    ws(pattern, behavior) {
        this._behavior ??= behavior;
        return this._add('GET', pattern, (res, req) => {
            const key = req.getHeader('sec-websocket-key');
            if (!key) {
                req.setYield(true);
            } else if (behavior.upgrade) {
                behavior.upgrade(res, req, behavior);
            } else {
                res.upgrade({}, key, req.getHeader('sec-websocket-protocol'), req.getHeader('sec-websocket-extensions'), behavior);
            }
        }, true);
    }

    listen(...args) {
        const cb = args.pop();
        const hostname = typeof args[0] === 'number' ? undefined : text(args.shift());
        const options = this._options;
        let server = false;
        try {
            server = Bun.serve({
                hostname,
                port: args[0],
                tls: options?.key_file_name ? {
                    key: Bun.file(options.key_file_name),
                    cert: Bun.file(options.cert_file_name),
                    passphrase: options.passphrase,
                    ca: options.ca_file_name && Bun.file(options.ca_file_name),
                    dhParamsFile: options.dh_params_file_name,
                } : undefined,
                routes: this._routes(),
                fetch: this._fetch,
                websocket: websocketHandlers(this._behavior),
            });
            this._servers.push(server);
        } catch (e) {
            /* the callback is told */
        }
        cb(server);
        return this;
    }

    publish(topic, message, isBinary, compress) {
        let published = false;
        for (const server of this._servers) {
            published = server.publish(text(topic), frame(message, isBinary), compress) > 0 || published;
        }
        return published;
    }

    numSubscribers(topic) {
        return this._servers.reduce((count, server) => count + server.subscriberCount(text(topic)), 0);
    }

    /* there are no server names: all of it is the one router */
    domain() {
        return this;
    }

    close() {
        for (const server of this._servers.splice(0)) server.stop(true);
        return this;
    }
}

for (const [name, method] of [['get', 'GET'], ['post', 'POST'], ['options', 'OPTIONS'], ['del', 'DELETE'], ['patch', 'PATCH'],
    ['put', 'PUT'], ['head', 'HEAD'], ['connect', 'CONNECT'], ['trace', 'TRACE'], ['any', '*']]) {
    TemplatedApp.prototype[name] = function (pattern, handler) {
        return this._add(method, pattern, handler);
    };
}

module.exports = {
    App: () => new TemplatedApp(undefined),
    SSLApp: (options) => new TemplatedApp(options),
    us_listen_socket_close: (listenSocket) => listenSocket.stop(),
    us_socket_local_port: (socket) => socket.port,
    DISABLED: 0,
    SHARED_COMPRESSOR: 1,
    SHARED_DECOMPRESSOR: 256,
    DEDICATED_COMPRESSOR: 248,
    DEDICATED_DECOMPRESSOR: 3840,
};
