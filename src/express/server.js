'use strict';

/* What app.listen() returns: a uWS app serving the application, with the surface of a node:http
 * server that applications and tests use (listen, address, close, the timeouts, getConnections, the
 * listening, connection, request, upgrade, timeout, error and close events). It serves from an App of its own,
 * or from the app of uWS the caller gives listen() first, for TLS (uWS.SSLApp) and WebSockets, which stays the
 * caller's. This is how it serves; how it listens and closes is in the class it extends */

const { channel, Channel } = require('diagnostics_channel');
const { emit } = require('events').prototype;
const isBun = process.versions.bun !== undefined;
const Listener = isBun || process.platform === 'win32' ? require('./uws-listener') : require('./net-listener');
const { requestType, responseType, responseFinish: finished, attachLate, release, setCurrent, setIdleTimeout, seconds, keepAlive, socketOn, assignConnection, noteClose, requestField, hasNo, WITH_BODY, Declared } = require('./http');
const tracing = require('./router-tracing');
const { waiting, settle, beginWaiting, hidesFields } = require('./prototypes');
const { methods } = require('./utils');
/* upgrade.js, once a request asked for one: require() looks a path up each time */
let upgrades = null;

/* The methods node:http serves. uWS takes any token, and the router any case: "post" would pass where
 * middleware looks for "POST". CONNECT is for proxies: it goes to the 'connect' listeners */
const METHODS = new Set(methods.map((method) => method.toUpperCase()));
METHODS.delete('CONNECT');

/* The channels node:http and node:net publish on, by which tools trace a server. Those of Bun do not, and tools that
 * know it listen there and trace its servers in another way: it would be twice */
const published = (name) => (isBun ? { hasSubscribers: false, publish() {} } : channel(name));
const connected = published('net.server.socket');
const created = published('http.server.response.created');
const started = published('http.server.request.start');
/* A node:http response begins the entry. Its constructor reads the headers of HTTP/1.1 only when observed.
 * The creation channel must not report this response. */
function nodeResponse(method, url, observed) {
    const kind = Object.getPrototypeOf(created);
    const isTold = created.hasSubscribers;
    if (isTold) Object.setPrototypeOf(created, Channel.prototype);
    try {
        return new (require('http').ServerResponse)({
            method, url, httpVersionMajor: 1, httpVersionMinor: 1, get headers() { return observed(); },
        });
    } catch {
        /* A Node that does this another way gives no entries. */
        return null;
    } finally {
        if (isTold) Object.setPrototypeOf(created, kind);
    }
}

function hasHttpObserver() {
    let isObserved = false;
    const response = nodeResponse('GET', '/', () => {
        isObserved = true;
        return {};
    });
    return isObserved && response !== null;
}

let diagnostics;

/* https, loaded by a server that serves TLS */
let https = null;
function httpsEmit() { return (https ??= require('https')).Server.prototype.emit; }

/* An expectation node:http knows, and what uWS answers of it itself, before the request is here: Bun the field alone */
const CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;
const ANSWERED = isBun ? /^100-continue$/i : /(?:^|,)[ \t]*100-continue[ \t]*(?:$|,)/i;

/* Whether the request expects something that uWS has not answered, or 'checkContinue' is listened for. Asked of a
 * request that can have a body, which reads its headers anyway, unless the addon tells that this field is not there: not of
 * GET and HEAD. One that has none as a rule may not: there it is the one field, as on Bun, where a field costs a twentieth
 * of them all. An application's own req.headers is not looked for: node:http asks before the application sees the request,
 * and the look costs more than all else here */
function unexpected(req, front) {
    if (req._headers === null && req._rawHeaders === null && (req._declared !== null || hasNo(req, WITH_BODY))) {
        req._headersSkipped = true;
        return false;
    }
    const expect = isBun || req.method === 'OPTIONS' || req.method === 'DELETE' ? requestField(req, 'expect') : req.headers.expect;
    /* as node:http, which reads Expect of HTTP/1.1 only */
    return expect !== undefined && req.httpVersionMinor === 1 && !(ANSWERED.test(expect) && front.listenerCount('checkContinue') === 0);
}

class Server extends Listener {
    /* front: a server of node:http whose connections it serves, see take-over.js. handleOwn(app, req, res): what calls the
     * application of listen() */
    constructor(app, front, handleOwn) {
        super();
        /* as Node makes it, but no hash table in V8: _serve() reads it for each request */
        this._events = Object.setPrototypeOf({}, null);
        /* the server that the program has: its events and settings count */
        this._front = front ?? this;
        this._app = app;
        /* the application is a listener of 'request', as of node:http's server, and nearly always the only one: then
         * it is called without the cost of emit(), see _serve(). Null while the server closes */
        this._direct = app;
        this._handleOwn = handleOwn;
        /* the Index of the router by which requests are made with the prototypes of mounted applications, see prototypes.js */
        this._index = null;
        if (front === undefined) this.on('request', app);
        /* the last app the application was added to as the catch-all route */
        this._routed = null;
        this._requests = 0;
        /* the connections open, as filter() of uWS counts them, see _connections; and those of them that 'upgrade'
         * listeners have */
        this._counted = 0;
        this._upgrades = 0;
        /* on Bun, whether 'connection' was listened for, see _connect(): noted then, as a look into the listeners at
         * each request costs about 130 instructions */
        this._connects = false;
        if (isBun) {
            this.on('newListener', (name) => {
                if (name === 'connection') this._connects = true;
            });
        }
        /* the constructors of requests and responses, for the prototypes of the application */
        this._requestProto = null;
        this._responseProto = null;
        this._Request = null;
        this._Response = null;
        /* Probe after the listen callbacks, on the first request. */
        this._isObserved = isBun ? false : undefined;
        this._onRequest = (uwsRes, uwsReq, connection, given, url, ancient, headers, bodyType, bodyLength) => {
            tracing.look();
            this._serve(uwsRes, uwsReq, connection, given, url, ancient, headers, bodyType, bodyLength);
        };
        this._onUpgrade = (uwsRes, uwsReq, connection) => {
            tracing.look();
            this._serveUpgrade(uwsRes, uwsReq, connection);
        };
        this._onConnect = (uwsRes, uwsReq) => {
            tracing.look();
            if (this._front.listenerCount('connect') > 0) require('./upgrade').upgrade(this, uwsRes, uwsReq, 'CONNECT');
            else uwsReq.getConnection().close();
        };
        /* node:http's: whether a request that asks for an upgrade goes to the 'upgrade' listeners */
        this.shouldUpgradeCallback = function () {
            return this.listenerCount('upgrade') > 0;
        };
        this._onConnection = (uwsRes, count) => this._connection(uwsRes, count);
        this._onCount = (count) => this._count(count);
        /* node:http's, with its defaults, see _setTimeouts() */
        this._timeout = 0;
        this._keepAliveTimeout = 5000;
        this._keepAliveTimeoutBuffer = 1000;
        this._headersTimeout = 60000;
        this._requestTimeout = 300000;
        /* these do nothing: uWS takes up to 100 headers */
        this.maxHeadersCount = null;
        this.maxRequestsPerSocket = 0;
    }

    /* Tools trace the requests of node:http and node:https by patching emit() of http.Server and of https.Server, and
     * tell one from the other by whose was called: over TLS it is that of https.Server */
    get emit() {
        return this._ssl ? httpsEmit() : super.emit;
    }

    set emit(value) {
        Object.defineProperty(this, 'emit', { value, writable: true, enumerable: true, configurable: true });
    }

    /* The application is the catch-all route of the app, which counts its connections (Bun.serve has
     * no filter, and nothing for upgrades and tunnels: there they are requests as any other) */
    _serveOn(app) {
        if (this._routed === app) return;
        app.any('/*', this._onRequest, this._onUpgrade, true);
        if (typeof app.filter === 'function') {
            app.connect('/*', this._onConnect);
            app.filter(this._onConnection, this._onCount);
        }
        this._routed = app;
        this._setTimeouts();
    }

    /* Called when the server begins to listen and when one of its timeouts is set. uWS keeps them, for all connections
     * of the app; the time without traffic while a request is worked on is that of _serve(). As with node:http a body
     * that stalls and a response that is not taken have no limit but these. On Bun no answer tells the clients of
     * keepAliveTimeout: the two fields take 5 % of the instructions of a small one there */
    _setTimeouts() {
        if (typeof this._routed?.setTimeouts !== 'function') return;
        const idle = seconds(this._keepAliveTimeout);
        const headers = seconds(this._headersTimeout);
        const request = seconds(this._requestTimeout);
        this._routed.setTimeouts({
            open: seconds(this._timeout),
            idle: idle > 0 ? idle + seconds(this._keepAliveTimeoutBuffer) : seconds(this._timeout),
            stall: 0,
            /* Node takes the shorter of the two for the head, whichever it is */
            head: request > 0 ? Math.min(headers, request) : headers,
            request: request > 0 ? Math.max(headers, request) : 0,
            keepAlive: isBun ? undefined : keepAlive(this),
        });
    }

    /* A connection opened (count 1) or closed (-1): counted, and true when _connection() has something to do for it. All
     * connections come here, most of them no further: see filter() of uWS, which lets this queue nothing */
    _count(count) {
        this._counted += count;
        if (count < 0) {
            noteClose();
            return this._closing;
        }
        /* with no code of the application, which could queue: not listenerCount(), and maxConnections may be a getter */
        return this._events.connection !== undefined || 'maxConnections' in this || connected.hasSubscribers;
    }

    /* The rest of what a connection that opened or closed needs. One over maxConnections is closed at once */
    _connection(uwsRes, count) {
        if (count < 0) {
            this._emitCloseIfDrained();
        } else if (this.maxConnections != null && this._connections > this.maxConnections) {
            uwsRes.close();
        } else if (this.listenerCount('connection') !== 0 || connected.hasSubscribers) {
            const connection = uwsRes.getConnection();
            /* an app the caller gave may listen elsewhere as well */
            if (this._ownApp || connection.getLocalPort() === (this._port ?? -1)) {
                const socket = socketOn(connection, this);
                this.emit('connection', socket);
                /* as net.Server tells the tools of it, after the listeners */
                if (connected.hasSubscribers) connected.publish({ socket });
            }
        }
    }

    /* An upgraded connection closed. It left HTTP, and uWS tells filter() of those in HTTP only */
    _upgradeClosed() {
        this._upgrades--;
        if (this._count(-1)) this._connection(null, -1);
    }

    /* What net.Server and node:cluster compare with maxConnections. uWS does not tell when a connection becomes a
     * WebSocket, as on an app the caller gave: there they are counted anew when they seem to be as many */
    get _connections() {
        if (!this._ownApp && this._counted >= this.maxConnections) this._counted = this._uws.getConnections() + this._upgrades;
        return this._counted;
    }

    set _connections(count) {
        this._counted = count;
    }

    /* The connections open, without WebSockets of uWS; on Bun, where uWS does not count them, the requests in flight */
    getConnections(callback) {
        let count = this._requests;
        if (typeof this._routed?.filter === 'function') count = this._ownApp ? this._connections : this._uws.getConnections() + this._upgrades;
        if (typeof callback === 'function') process.nextTick(callback, null, count);
        return this;
    }

    setTimeout(msecs, callback) {
        this.timeout = msecs;
        if (callback) this.on('timeout', callback);
        return this;
    }

    _requestDone() {
        this._requests--;
        if (this._requests === 0 && this._closing) this._closeConnections();
    }

    /* connection: what uWS has of it, once the socket of a request before or of 'connection' was asked for. Behind it what
     * the addon tells of a request, see _serveOn(): undefined on Bun, and for one that asked for an upgrade */
    _serve(uwsRes, uwsReq, connection, given, url, ancient, headers, bodyType, bodyLength) {
        const method = given === true ? 'GET' : given ?? uwsReq.getCaseSensitiveMethod();
        /* compared once; the addon gives the usual methods as internalized strings, as the literals are */
        const get = method === 'GET';
        /* one node:http does not serve, without the application: 400 and the connection closed, as Node answers
         * what its parser refuses, or for CONNECT, which comes here on Bun only, the connection closed */
        if (!get && !METHODS.has(method)) {
            if (method === 'CONNECT') uwsRes.close();
            else uwsRes.omitDate().respond('400 Bad Request', undefined, undefined, true);
            return;
        }
        const app = this._app;
        url ??= uwsReq.getFullUrl();
        const guess = this._index !== null ? this._guess(url) : null;
        const { request, response } = guess !== null ? guess.first : app;
        if (request !== this._requestProto) {
            this._requestProto = request;
            this._Request = requestType(request);
        }
        if (response !== this._responseProto) {
            this._responseProto = response;
            this._Response = responseType(response);
        }
        const res = new this._Response(uwsRes, this, !get && method === 'HEAD');
        const declared = bodyLength === undefined ? null : new Declared(bodyType, bodyLength);
        const req = new this._Request(uwsReq, res, method, url, ancient, headers, declared);
        res.req = req;
        this._requests++;
        if (this._timeout > 0) setIdleTimeout(res, this._timeout);
        if (connection !== undefined) assignConnection(res, connection);
        if (guess !== null) beginWaiting(req, app, guess);
        const front = this._front;
        setCurrent(res, uwsReq);
        let isSeen = false;
        try {
            if (this._connects && !this._connect(req, res)) return;
            isSeen = created.hasSubscribers || started.hasSubscribers || finished.hasSubscribers || (this._isObserved ??= hasHttpObserver());
            if (isSeen) {
                this._serveSeen(req, res, get || method === 'HEAD');
                return;
            }
            /* a tool has patched emit(), here or on the prototype: it is to see each request, and the end of each
             * response, which is not emitted when no one listens to it */
            const traced = front.emit !== emit;
            if (traced) res._events ??= { __proto__: null };
            if (!get && method !== 'HEAD' && unexpected(req, front)) {
                this._expectation(req, res);
            } else if (!traced && front._events.request === this._direct) {
                if (this._connects || this._handleOwn === undefined) app(req, res);
                else this._handleOwn(app, req, res);
            } else {
                this._emitRequest(req, res);
            }
        } finally {
            setCurrent(null);
            if (res._uwsDone) {
                if (isSeen) diagnostics.end(res);
                release(req);
            } else {
                attachLate(req, res, uwsReq);
            }
        }
    }

    /* Keep the observed path apart from the dispatch that runs without observers. */
    _serveSeen(req, res, hasNoBody) {
        diagnostics ??= require('./http-diagnostics');
        /* Timing is no longer needed after the last observer disconnects. */
        if (this._isObserved !== false) this._isObserved = diagnostics.time(req, res, nodeResponse);
        const isTold = created.hasSubscribers || started.hasSubscribers || finished.hasSubscribers;
        if (isTold) diagnostics.publish(this, req, res);
        const front = this._front;
        const traced = front.emit !== emit;
        if (traced) res._events ??= { __proto__: null };
        if (!hasNoBody && unexpected(req, front)) this._expectation(req, res);
        else if (traced || front._events.request !== this._direct) this._emitRequest(req, res);
        else if (isTold || this._connects || this._handleOwn === undefined) this._app(req, res);
        else this._handleOwn(this._app, req, res);
    }

    /* The node of the Index with the mounted application that will be the first to call something for a url. Null where none
     * is known, or somebody gets the request before the application of listen() */
    _guess(url) {
        const front = this._front;
        if (this._handleOwn === undefined || this._connects || front.emit !== emit || front._events.request !== this._direct
            || created.hasSubscribers || started.hasSubscribers || finished.hasSubscribers) return null;
        const node = this._index.find(url);
        return node.first && !hidesFields(node.first.request) ? node : null;
    }

    /* A request that asks for an upgrade. With a method that is not served it is no more than that */
    _serveUpgrade(uwsRes, uwsReq, connection) {
        const method = uwsReq.getCaseSensitiveMethod();
        let taken = false;
        try {
            taken = METHODS.has(method) && (upgrades ??= require('./upgrade')).upgrade(this, uwsRes, uwsReq, method);
        } catch (err) {
            /* as Node leaves the connection when shouldUpgradeCallback throws: open, and without an answer */
            uwsRes.onAborted(() => {});
            throw err;
        }
        if (!taken) this._serve(uwsRes, uwsReq, connection);
    }

    /* 'connection' on Bun, where it is listened for, one per request: Bun.serve tells of no connection. It closes with
     * the response, so that what ends a server by its connections (stoppable, http-terminator) holds those in flight
     * alone. False when a listener closed it */
    _connect(req, res) {
        const socket = req.socket;
        res.once('close', () => socket._gone());
        this.emit('connection', socket);
        return !socket.destroyed;
    }

    /* An expectation other than 100-continue: 417 without the application, unless checkExpectation is listened for. A
     * listener of checkContinue has the request instead of the application */
    _expectation(req, res) {
        if (waiting.req === req) settle();
        const expect = requestField(req, 'expect');
        if (CONTINUE.test(expect)) {
            res._continued = ANSWERED.test(expect);
            if (this._front.listenerCount('checkContinue') !== 0) {
                /* as Node, unless writeContinue() is called: the body may come or not */
                res.shouldKeepAlive = false;
                this._front.emit('checkContinue', req, res);
            } else {
                res.writeContinue();
                this._emitRequest(req, res);
            }
        } else if (this._front.listenerCount('checkExpectation') !== 0) {
            this._front.emit('checkExpectation', req, res);
        } else {
            res.writeHead(417);
            res.end();
        }
    }
}

for (const name of ['timeout', 'keepAliveTimeout', 'keepAliveTimeoutBuffer', 'headersTimeout', 'requestTimeout']) {
    const field = '_' + name;
    Object.defineProperty(Server.prototype, name, {
        configurable: true,
        get() {
            return this[field];
        },
        set(msecs) {
            this[field] = msecs;
            this._setTimeouts();
        },
    });
}

module.exports = Server;
