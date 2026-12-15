'use strict';

/* What app.listen() returns: a uWS app serving the application, with the surface of a node:http
 * server that applications and tests use (listen, address, close, the timeouts, getConnections, the
 * listening, request, timeout, error and close events). Each listen() is an App of its own, so close()
 * can end the connections left open; or the app of uWS the caller gives first, for TLS (uWS.SSLApp)
 * and WebSockets, which stays the caller's */

const EventEmitter = require('events');
const uWS = require('../index.js');
const { requestType, responseType, attachLate, release, setCurrent, setIdleTimeout, linkNodeHttp } = require('./http');
const { methods } = require('./utils');

/* The methods node:http serves. uWS takes any token, and the router any case: "post" would pass where
 * middleware looks for "POST". CONNECT is for proxies, and Node serves it only to a 'connect' listener */
const METHODS = new Set(methods.map((method) => method.toUpperCase()));
METHODS.delete('CONNECT');

/* A port another listen socket has is an error, as with Node, and not shared; but the workers of a cluster
 * share theirs, as with Node: without the flag uSockets sets SO_REUSEPORT, and Linux spreads the connections
 * over them. A worker has a channel to its primary: node:cluster is not loaded in a process without one */
const LISTEN_EXCLUSIVE_PORT = 1;
const listenOptions = () => (process.channel !== undefined && require('cluster').isWorker ? 0 : LISTEN_EXCLUSIVE_PORT);

/* How index.js marks the apps SSLApp makes: on Bun an App and an SSLApp are of one class */
const SSL_APP = Symbol.for('uWS.SSLApp');

/* An app of uWS (uWS.App(), uWS.SSLApp()), not the options of listen() */
const isUwsApp = (value) => value !== null && typeof value === 'object' && typeof value.any === 'function' && typeof value.ws === 'function';

/* The close() of an app the caller gave closes the listen sockets of the servers on it, and uSockets frees
 * them a turn of the loop later: it is counted, for the close() of such a server not to close its listen
 * socket again. An own property of the app, not enumerable, in front of the close() of the prototype */
const CLOSES = Symbol('closes of the app');
function closesOf(app) {
    if (!Object.hasOwn(app, CLOSES)) {
        const closeApp = app.close;
        Object.defineProperty(app, CLOSES, { value: 0, writable: true });
        Object.defineProperty(app, 'close', {
            configurable: true,
            writable: true,
            value: function close(...args) {
                app[CLOSES]++;
                return closeApp.apply(this, args);
            },
        });
    }
    return app[CLOSES];
}

function listenError(code, syscall, address, port) {
    const where = port === undefined ? address : `${address}:${port}`;
    const err = new Error(`${syscall} ${code}: ${code === 'EADDRINUSE' ? 'address already in use' : 'cannot listen'} ${where}`);
    err.code = code;
    err.syscall = syscall;
    err.address = address;
    if (port !== undefined) err.port = port;
    return err;
}

/* (port, host, backlog, callback), (path, callback), (options, callback), (callback) as net.Server.listen takes them */
function listenArguments(args) {
    const callback = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    let port = 0;
    let host;
    let path;
    const first = args[0];
    if (first !== null && typeof first === 'object') {
        if (first.path !== undefined) path = String(first.path);
        else port = first.port ?? 0;
        host = first.host;
    } else if (typeof first === 'string' && first !== '' && !/^\d+$/.test(first)) {
        path = first;
    } else if (first !== undefined && first !== null) {
        port = first;
        if (typeof args[1] === 'string') host = args[1];
    }
    port = Number(port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        const err = new RangeError(`options.port should be >= 0 and < 65536. Received ${port}.`);
        err.code = 'ERR_SOCKET_BAD_PORT';
        throw err;
    }
    return { port, host, path, callback };
}

/* The listen socket of the app on port and host, or on path; false when it cannot listen there */
function listenOn(app, port, host, path) {
    let listenSocket = false;
    const done = (socket) => {
        listenSocket = socket;
    };
    if (path !== undefined) app.listen_unix(done, path);
    else if (host !== undefined) app.listen(host, port, listenOptions(), done);
    else app.listen(port, listenOptions(), done);
    return listenSocket;
}

/* An expectation node:http knows: uWS answers it itself */
const CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;

/* Whether the request expects what node:http does not know. Asked of a request that can have a body, which
 * reads its headers anyway: not of GET and HEAD */
function unexpected(req) {
    const expect = req.headers.expect;
    return expect !== undefined && !CONTINUE.test(expect);
}

class Server extends EventEmitter {
    constructor(app) {
        super();
        this._app = app;
        /* the uWS app it serves from; whether listen() made it, or the caller gave it */
        this._uws = null;
        this._ownApp = false;
        /* of an app the caller gave: how many times it was closed when listen() had its listen socket */
        this._closes = 0;
        /* the last app the application was added to as the catch-all route */
        this._routed = null;
        this._listenSocket = null;
        this._port = undefined;
        this._host = undefined;
        this._path = undefined;
        this._ssl = false;
        this._requests = 0;
        this._closing = false;
        /* the connections open, as filter() of uWS counts them */
        this._connections = 0;
        /* the constructors of requests and responses, for the prototypes of the application */
        this._requestProto = null;
        this._responseProto = null;
        this._Request = null;
        this._Response = null;
        this._onRequest = (uwsRes, uwsReq) => this._serve(uwsRes, uwsReq);
        this._onConnection = (uwsRes, count) => this._connection(uwsRes, count);
        /* node:http's, with its defaults. Of these only timeout acts: uWS closes idle connections and
         * slow heads itself after 10 s, and takes up to 100 headers */
        this.timeout = 0;
        this.keepAliveTimeout = 5000;
        this.headersTimeout = 60000;
        this.requestTimeout = 300000;
        this.maxHeadersCount = null;
        this.maxRequestsPerSocket = 0;
    }

    get listening() {
        return this._listenSocket !== null;
    }

    /* what supertest looks at to know a server it started is still open */
    get _handle() {
        return this._listenSocket;
    }

    /* listen([uwsApp], ...the arguments of net.Server.listen). The application is the catch-all route of
     * the uWS app: the routes and WebSockets the caller gave it go first */
    listen(...args) {
        const given = isUwsApp(args[0]) ? args.shift() : null;
        const { port, host, path, callback } = listenArguments(args);
        linkNodeHttp();
        if (callback) this.once('listening', callback);
        if (this._listenSocket !== null) {
            process.nextTick(() => this.emit('error', listenError('ERR_SERVER_ALREADY_LISTEN', 'listen', host ?? '::', port)));
            return this;
        }
        /* Node looks a host up first, and listens on a later tick */
        if (host !== undefined && path === undefined) process.nextTick(() => this._bind(given, port, host, path));
        else this._bind(given, port, host, path);
        return this;
    }

    _bind(given, port, host, path) {
        const app = given ?? uWS.App();
        this._serveOn(app);
        let listenSocket = listenOn(app, port, host, path);
        /* uSockets lets only a port asked for by number be listened on again while connections closed
         * on it wait (TIME_WAIT), as closeAllConnections() does with an app of its own: so the port it
         * chose is asked for */
        if (listenSocket && given === null && port === 0 && path === undefined) {
            const chosen = uWS.us_socket_local_port(listenSocket);
            uWS.us_listen_socket_close(listenSocket);
            listenSocket = listenOn(app, chosen, host, path) || listenOn(app, 0, host, path);
        }
        if (!listenSocket) {
            if (given === null) app.close();
            const err = listenError('EADDRINUSE', 'listen', path ?? (host === undefined ? '::' : host), path === undefined ? port : undefined);
            process.nextTick(() => this.emit('error', err));
            return;
        }
        this._uws = app;
        this._ownApp = given === null;
        this._closes = given === null ? 0 : closesOf(given);
        this._ssl = given !== null && given[SSL_APP] === true;
        this._listenSocket = listenSocket;
        this._port = path === undefined ? uWS.us_socket_local_port(listenSocket) : undefined;
        this._host = host;
        this._path = path;
        this._closing = false;
        process.nextTick(() => {
            if (this._listenSocket !== null) this.emit('listening');
        });
    }

    /* The application is the catch-all route of the app, which counts its connections (Bun.serve has
     * no filter) */
    _serveOn(app) {
        if (this._routed === app) return;
        app.any('/*', this._onRequest);
        if (typeof app.filter === 'function') app.filter(this._onConnection);
        this._routed = app;
    }

    /* A connection opened (count 1) or closed (-1). One over maxConnections is closed at once */
    _connection(uwsRes, count) {
        this._connections += count;
        if (count > 0 && this.maxConnections != null && this._connections > this.maxConnections) uwsRes.close();
    }

    /* The connections open; on Bun, where uWS does not count them, the requests in flight */
    getConnections(callback) {
        const count = typeof this._routed?.filter === 'function' ? this._connections : this._requests;
        if (typeof callback === 'function') process.nextTick(callback, null, count);
        return this;
    }

    setTimeout(msecs, callback) {
        this.timeout = msecs;
        if (callback) this.on('timeout', callback);
        return this;
    }

    address() {
        if (this._listenSocket === null) return null;
        if (this._path !== undefined) return this._path;
        const host = this._host;
        if (host === undefined) return { address: '::', family: 'IPv6', port: this._port };
        return { address: host, family: require('net').isIP(host) === 6 ? 'IPv6' : 'IPv4', port: this._port };
    }

    /* Stops listening; once the requests in flight are answered, the connections are closed and 'close'
     * is emitted. Of an app the caller gave, only the listen socket of listen() is closed: the app keeps
     * its routes (the application among them), its other listen sockets, its connections and WebSockets,
     * for the caller to end with its close(). When the caller closed the app first, the listen socket went
     * with it, and close() only stops the server */
    close(callback) {
        if (typeof callback === 'function') {
            if (this._listenSocket === null) {
                this.once('close', () => {
                    const err = new Error('Server is not running.');
                    err.code = 'ERR_SERVER_NOT_RUNNING';
                    callback(err);
                });
            } else {
                this.once('close', callback);
            }
        }
        if (this._listenSocket !== null) {
            /* not when the app closed it: closeAllConnections() the App of its own, or the caller its app */
            const app = this._uws;
            if (app !== null && (this._ownApp || app[CLOSES] === this._closes)) uWS.us_listen_socket_close(this._listenSocket);
            this._listenSocket = null;
        }
        this._closing = true;
        if (this._requests === 0) this._closeConnections();
        return this;
    }

    /* Closes the App of its own, whose listen socket closes with its connections: while the server
     * listens, a new App listens where it did. Does nothing to an app the caller gave */
    closeAllConnections() {
        if (this._uws === null || !this._ownApp) return;
        this._uws.close();
        this._uws = null;
        if (this._listenSocket === null) return;
        const app = uWS.App();
        this._serveOn(app);
        const listenSocket = listenOn(app, this._port, this._host, this._path);
        if (!listenSocket) {
            app.close();
            this._listenSocket = null;
            const err = listenError('EADDRINUSE', 'listen', this._path ?? this._host ?? '::', this._port);
            process.nextTick(() => this.emit('error', err));
            return;
        }
        this._uws = app;
        this._listenSocket = listenSocket;
    }

    /* uWS cannot close one connection that has no request: only all of them, when none has one */
    closeIdleConnections() {
        if (this._requests === 0) this.closeAllConnections();
    }

    _closeConnections() {
        this._closing = false;
        /* a turn of the loop, for uWS to send what it holds */
        setImmediate(() => {
            this.closeAllConnections();
            this.emit('close');
        });
    }

    _requestDone() {
        this._requests--;
        if (this._requests === 0 && this._closing) this._closeConnections();
    }

    /* uWS cannot leave a listen socket out of what keeps the process alive */
    ref() {
        return this;
    }

    unref() {
        return this;
    }

    _serve(uwsRes, uwsReq) {
        const method = uwsReq.getCaseSensitiveMethod();
        /* compared once; the addon gives the usual methods as internalized strings, as the literals are */
        const get = method === 'GET';
        /* one node:http does not serve, without the application: 400 and the connection closed, as Node answers
         * what its parser refuses, or for CONNECT the connection closed, as with no 'connect' listener */
        if (!get && !METHODS.has(method)) {
            if (method === 'CONNECT') uwsRes.close();
            else uwsRes.omitDate().respond('400 Bad Request', undefined, undefined, true);
            return;
        }
        const app = this._app;
        if (app.request !== this._requestProto) {
            this._requestProto = app.request;
            this._Request = requestType(app.request);
        }
        if (app.response !== this._responseProto) {
            this._responseProto = app.response;
            this._Response = responseType(app.response);
        }
        const res = new this._Response(uwsRes, this, !get && method === 'HEAD');
        const req = new this._Request(uwsReq, res, method, uwsReq.getFullUrl());
        res.req = req;
        this._requests++;
        if (this.timeout > 0) setIdleTimeout(res, this.timeout);
        setCurrent(res);
        try {
            if (!get && method !== 'HEAD' && unexpected(req)) {
                this._expectation(req, res);
            } else {
                app(req, res);
                if (this._events.request !== undefined) this.emit('request', req, res);
            }
        } finally {
            setCurrent(null);
            if (res._uwsDone) release(req);
            else attachLate(req, res, uwsReq);
        }
    }

    /* An expectation other than 100-continue: 417 without the application, unless checkExpectation is listened for */
    _expectation(req, res) {
        if (this.listenerCount('checkExpectation') !== 0) {
            this.emit('checkExpectation', req, res);
        } else {
            res.writeHead(417);
            res.end();
        }
    }
}

module.exports = Server;
