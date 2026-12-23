'use strict';

/* A server that the program made itself, http.createServer(app), served by uWS as that of app.listen() is. It stays what
 * it is: Node goes on to listen for it, to accept, to count its connections and to close it. But a connection that Node
 * has accepted goes to uWS, on a duplicate of its descriptor, and what comes on it to the listeners of the server, as
 * from node:http. When the server asks for something that uWS does not do, see fits(), node:http has the connections to
 * come, and the others from their next request on. The server is looked at for each connection and each request, as
 * node:http does, so it does not matter when the program sets what. Which servers these are is in created-servers.js */

const http = require('http');
const net = require('net');
const { channel } = require('diagnostics_channel');
const EventEmitter = require('events');
const uWS = require('../index.js');
const Server = require('./server');
const { isApplication } = require('./created-servers');
const { IncomingMessage, ServerResponse, Socket: LayerSocket, socketOn, noteClose, linkNodeHttp } = require('./http');

const connected = channel('net.server.socket');

/* Node 26 counts a connection on which nothing has come yet as idle, and uWS does not */
const UNUSED_IS_IDLE = Number.parseInt(process.versions.node, 10) >= 26;

/* The timeouts of a server, which uWS keeps as node:http does */
const TIMEOUTS = ['timeout', 'keepAliveTimeout', 'keepAliveTimeoutBuffer', 'headersTimeout', 'requestTimeout'];

/* The fields of a server that are no reason to leave it to node:http: what uWS does as that does, and the state of Node,
 * of which the names of the strings begin with an underscore */
const SERVED = new Set([...TIMEOUTS, 'shouldUpgradeCallback', 'keepAlive', 'keepAliveInitialDelay', 'kCapture', 'async_id_symbol']);

/* All others: the options of createServer(), also those of later versions, and what a program may set on the server. Each
 * with its value where nothing is asked for */
const plain = new http.Server();
/* Those of them that Node 22 to 26 have, which asMade() reads one by one: a loop over the names costs twenty times as much.
 * OTHERS has the ones of versions to come */
const [INCOMING, RESPONSE, OPTIMIZE, SHAPE, UNIQUE] = ['IncomingMessage', 'ServerResponse', 'OptimizeEmptyRequestsOption', 'shapeMode', 'kUniqueHeaders']
    .map((name) => Object.getOwnPropertySymbols(plain).find(({ description }) => description === name) ?? Symbol(name));
const READ = new Set(['maxHeaderSize', 'insecureHTTPParser', 'httpValidation', 'connectionsCheckingInterval', 'requireHostHeader',
    'joinDuplicateHeaders', 'rejectNonStandardBodyWrites', 'allowHalfOpen', 'pauseOnConnect', 'noDelay', 'highWaterMark',
    'httpAllowHalfOpen', 'maxHeadersCount', 'maxRequestsPerSocket', INCOMING, RESPONSE, OPTIMIZE, SHAPE, UNIQUE]);
const OTHERS = [];
for (const key of Reflect.ownKeys(plain)) {
    const name = typeof key === 'symbol' ? key.description : key;
    if (name[0] !== '_' && !SERVED.has(name) && !READ.has(key)) OTHERS.push([key, plain[key]]);
}
/* Node 22 has no httpValidation: what a program writes there is nothing to it */
const HAS_VALIDATION = 'httpValidation' in plain;

/* Whether what the server was made with, and what may be set on it since, is as of a server that asks for nothing */
function asMade(server) {
    return server.maxHeaderSize === plain.maxHeaderSize && server.insecureHTTPParser === plain.insecureHTTPParser &&
        (server.httpValidation === plain.httpValidation || !HAS_VALIDATION) &&
        server.connectionsCheckingInterval === plain.connectionsCheckingInterval && server.requireHostHeader === plain.requireHostHeader &&
        server.joinDuplicateHeaders === plain.joinDuplicateHeaders && server.rejectNonStandardBodyWrites === plain.rejectNonStandardBodyWrites &&
        server.allowHalfOpen === plain.allowHalfOpen && server.pauseOnConnect === plain.pauseOnConnect && server.noDelay === plain.noDelay &&
        server.highWaterMark === plain.highWaterMark && server.httpAllowHalfOpen === plain.httpAllowHalfOpen &&
        server.maxHeadersCount === plain.maxHeadersCount && server.maxRequestsPerSocket === plain.maxRequestsPerSocket &&
        server[INCOMING] === plain[INCOMING] && server[RESPONSE] === plain[RESPONSE] && server[OPTIMIZE] === plain[OPTIMIZE] &&
        server[SHAPE] === plain[SHAPE] && server[UNIQUE] === plain[UNIQUE];
}

/* In place of the listener of 'connection' by which node:http reads a socket: those of uWS are read. As the listeners
 * of once() it has the one it is for on it, which listeners() gives and removeListener() finds */
function readByNode(socket) {
    if (behinds.get(this)._opening !== socket) http._connectionListener.call(this, socket);
}
readByNode.listener = http._connectionListener;

/* The socket that the other listeners of 'connection' get. What it cannot do for them, as to read the connection or to write
 * before there is a request, has node:http take the connection, until they have returned: then it is a socket as of Node */
const NewSocket = class Socket extends LayerSocket {
    /* Has node:http take it, with all connections to come if the listeners read what they get. False when it is too late */
    _leave(isRead) {
        const uwsRes = this._opening;
        if (uwsRes === null || this._destroyed) return false;
        this._opening = null;
        this._serving._isRead ||= isRead;
        require('./upgrade').giveToNode(this._serving, uwsRes, null);
        return true;
    }
};
for (const name of ['on', 'addListener', 'prependListener', 'once', 'prependOnceListener']) {
    NewSocket.prototype[name] = function (event, listener) {
        if (event !== 'close' && event !== 'timeout' && this._leave(true)) return this[name](event, listener);
        return EventEmitter.prototype[name].call(this, event, listener);
    };
}
const WRITES = new Set(['write', 'end', 'pause']);
for (let node = net.Socket.prototype; node !== EventEmitter.prototype; node = Object.getPrototypeOf(node)) {
    for (const key of Reflect.ownKeys(node)) {
        if (key in LayerSocket.prototype && !WRITES.has(key)) continue;
        Object.defineProperty(NewSocket.prototype, key, {
            configurable: true,
            get() {
                return this._leave(!WRITES.has(key)) ? this[key] : LayerSocket.prototype[key];
            },
            set(value) {
                Object.defineProperty(this, key, { configurable: true, enumerable: true, writable: true, value });
            },
        });
    }
}

/* Whether uWS does all that the server asks for, with the next connection */
function fits(server) {
    const { connection } = server._events;
    if (connection !== readByNode && !(Array.isArray(connection) && connection.includes(readByNode))) return false;
    if (!asMade(server)) return false;
    for (const [key, value] of OTHERS) {
        if (server[key] !== value) return false;
    }
    return !server.blockList && fitsStill(server);
}

/* The same for the next request, of what a program may ask for while the connection is open */
function fitsStill(server) {
    const { clientError, checkContinue, timeout } = server._events;
    return clientError === undefined && checkContinue === undefined && timeout === undefined && server.maxRequestsPerSocket === 0;
}

/* closeAllConnections() and closeIdleConnections() of node:http go through a list that the server has once it listens. They
 * find the connections of uWS there as one more, to destroy. False if there is no such list */
function joinList(server, behind) {
    const list = server[Object.getOwnPropertySymbols(server).find(({ description }) => description === 'http.server.connections')];
    if (list === undefined) return false;
    const { all, idle } = list;
    list.all = () => [...all.call(list), { socket: { destroy: () => behind.closeAllConnections() } }];
    list.idle = () => [...idle.call(list), { socket: { destroy: () => behind.closeIdleConnections() } }];
    return true;
}

/* The members that the layer's class has, as own ones of the object */
function ownMembers(object, proto) {
    for (const key of Reflect.ownKeys(proto)) {
        if (!Object.hasOwn(object, key)) Object.defineProperty(object, key, Object.getOwnPropertyDescriptor(proto, key));
    }
}

/* What makes the requests where something gets them before an application: they are as those of node:http, and may come to
 * anything. Express itself gives the two objects prototypes that end in the classes of node:http, whose members do not
 * work on them. Before that it sets req.res, in every version: they keep their members from there on */
const NO_APPLICATION = {
    request: Object.create(IncomingMessage.prototype, {
        res: {
            configurable: true,
            get() {},
            set(res) {
                /* the constructor, see requestType() */
                if (this._response === undefined) return;
                Object.defineProperty(this, 'res', { configurable: true, enumerable: true, writable: true, value: res });
                ownMembers(this, IncomingMessage.prototype);
                ownMembers(this._response, ServerResponse.prototype);
            },
        },
    }),
    response: ServerResponse.prototype,
};

/* The apps of uWS of servers that have closed, for those to come: the addon keeps an app until its thread ends, and
 * supertest makes a server for each request */
const spareApps = [];
const BEHIND = Symbol('server');

function makeApp() {
    const uws = uWS.App();
    uws.any('/*', (res, req, connection, ...described) => {
        const behind = uws[BEHIND];
        if (behind._look(res, req)) behind._onRequest(res, req, connection, ...described);
    }, (res, req, connection) => {
        const behind = uws[BEHIND];
        if (behind._look(res, req)) behind._onUpgrade(res, req, connection);
    }, true);
    uws.connect('/*', (res, req) => {
        const behind = uws[BEHIND];
        if (behind._look(res, req)) behind._onConnect(res, req);
    });
    uws.filter((res, count) => uws[BEHIND]._onConnection(res, count), (count) => uws[BEHIND]._onCount(count));
    return uws;
}

/* The server of the layer behind one of node:http: it serves, and does not listen */
class Behind extends Server {
    constructor(front) {
        super(NO_APPLICATION, front);
        /* the handle of Node whose connections it gets, null while the server does not listen */
        this._accepting = null;
        this._isListed = false;
        /* the socket that the listeners of 'connection' have just now, and whether they read theirs */
        this._opening = null;
        this._isRead = false;
        /* what uWS has of each connection, for closeIdleConnections() */
        this._open = UNUSED_IS_IDLE ? new Set() : null;
    }

    /* The server listens: from now on uWS gets the connections that the handle accepts */
    _accept(handle) {
        const server = this._front;
        const { close, onconnection } = handle;
        this._accepting = handle;
        const name = server.address();
        this._path = typeof name === 'string' ? name : undefined;
        this._host = name?.address;
        this._port = name?.port;
        handle.onconnection = (err, client) => {
            const isFull = server.maxConnections != null && server._connections >= server.maxConnections;
            if (err || isFull || this._isRead || !fits(server) || !this._adopt(client)) onconnection.call(handle, err, client);
        };
        handle.close = (callback) => {
            this._accepting = null;
            this._restWhenDone();
            close.call(handle, callback);
        };
    }

    /* False when the process has no descriptor left for it */
    _adopt(client) {
        const server = this._front;
        this._isListed ||= joinList(server, this);
        if (!this._isListed) return false;
        if (this._uws === null) {
            this._uws = this._routed = spareApps.pop() ?? makeApp();
            this._uws[BEHIND] = this;
            this._setTimeouts();
        }
        this._lookAtTimeouts();
        if (server.keepAlive) client.setKeepAlive?.(true, server.keepAliveInitialDelay);
        if (this._uws.adoptSocket(client.fd, undefined, true) === false) return false;
        client.close();
        return true;
    }

    _restWhenDone() {
        if (this._uws === null || this._accepting !== null || this._counted !== 0) return;
        this._uws[BEHIND] = null;
        spareApps.push(this._uws);
        this._uws = this._routed = null;
    }

    _lookAtTimeouts() {
        const server = this._front;
        if (server.timeout !== this._timeout || server.keepAliveTimeout !== this._keepAliveTimeout || server.keepAliveTimeoutBuffer !== this._keepAliveTimeoutBuffer
            || server.headersTimeout !== this._headersTimeout || server.requestTimeout !== this._requestTimeout) {
            for (const name of TIMEOUTS) this['_' + name] = server[name];
            this._setTimeouts();
        }
    }

    /* A request: takes what the program has set by now. False if node:http has the connection from here on */
    _look(uwsRes, uwsReq) {
        const server = this._front;
        if (!fitsStill(server)) {
            require('./upgrade').giveToNode(this, uwsRes, uwsReq);
            return false;
        }
        this._lookAtTimeouts();
        const listener = server._events.request;
        if (listener !== this._direct) {
            this._direct = isApplication(listener) ? listener : null;
            /* the first of several: the others get what it has given its prototypes */
            this._app = this._direct ?? (isApplication(listener?.[0]) ? listener[0] : NO_APPLICATION);
        }
        return true;
    }

    /* Counts a connection as node:net counts its own, see Server._count() */
    _count(count) {
        const server = this._front;
        this._counted += count;
        server._connections += count;
        if (count < 0) {
            noteClose();
            /* only a server that has stopped listening waits for the last */
            return this._accepting === null;
        }
        /* (an emit of its own may be a getter, which is not to run here) */
        return UNUSED_IS_IDLE || server._events.connection !== readByNode || Object.hasOwn(server, 'emit') || server.emit !== EventEmitter.prototype.emit || connected.hasSubscribers;
    }

    /* The listeners of a connection are told of it, or the server that has closed of its end */
    _connection(uwsRes, count) {
        const server = this._front;
        if (count < 0) {
            server._emitCloseIfDrained();
            this._restWhenDone();
            return;
        }
        if (UNUSED_IS_IDLE) {
            const connection = uwsRes.getConnection();
            this._open.add(connection);
            connection.onClose(() => this._open.delete(connection));
        }
        if (server._events.connection !== readByNode || server.emit !== EventEmitter.prototype.emit || connected.hasSubscribers) {
            const socket = this._opening = Object.setPrototypeOf(socketOn(uwsRes.getConnection(), this), NewSocket.prototype);
            socket._opening = uwsRes;
            try {
                server.emit('connection', socket);
                if (connected.hasSubscribers) connected.publish({ socket });
            } finally {
                this._opening = socket._opening = null;
            }
        }
    }

    closeIdleConnections() {
        super.closeIdleConnections();
        if (!UNUSED_IS_IDLE) return;
        for (const connection of this._open) if (connection.getBytesRead() === 0) connection.close();
    }

    _emitRequest(req, res) {
        this._front.emit('request', req, res);
    }
}

const behinds = new WeakMap();

/* Called when a server listens, or while it does */
function takeOver(server) {
    let behind = behinds.get(server);
    if (behind === undefined) {
        linkNodeHttp();
        behind = new Behind(server);
        behinds.set(server, behind);
        const { connection } = server._events;
        if (connection === http._connectionListener) server._events.connection = readByNode;
        else if (Array.isArray(connection) && connection.includes(http._connectionListener)) connection[connection.indexOf(http._connectionListener)] = readByNode;
    }
    if (server._handle !== null && server._handle !== behind._accepting) behind._accept(server._handle);
}

module.exports = takeOver;
