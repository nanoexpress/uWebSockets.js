'use strict';

/* How the server of app.listen() listens and closes where uWS binds itself: on Bun, and on Windows, where Node gives
 * no descriptors (server.js serves the requests; net-listener.js is this on Node elsewhere). Each listen() is an
 * App of its own, so close() can end the connections left open, or the app the caller gave */

/* node:dns, node:net and node:util are loaded where they are used, as node:fs and node:os in http.js: few servers need
 * them, and they are a tenth of a start on Bun */
const EventEmitter = require('events');
const http = require('http');
const { isProxy } = require('util/types');
const uWS = require('../index.js');
const { linkNodeHttp } = require('./http');
const { isUwsApp, isSslApp, onClose } = require('./uws-app');

/* A port another listen socket has is an error, as with Node, and not shared; but the workers of a cluster
 * share theirs, as with Node: without the flag uSockets sets SO_REUSEPORT, and Linux spreads the connections
 * over them. A worker has a channel to its primary: node:cluster is not loaded in a process without one */
const LISTEN_EXCLUSIVE_PORT = 1;
const isClusterWorker = () => process.channel !== undefined && require('cluster').isWorker;

const errorOf = (Base, code, message) => Object.assign(new Base(message), { code });

/* Whether a tool traces what Bun.serve() serves, for which it has put a function or a Proxy in its place */
const isServeTraced = () => typeof Bun !== 'undefined' && (isProxy(Bun.serve) || !String(Bun.serve).includes('[native code]'));

let hasWarned = false;

/* (port, host, backlog, callback), (path, callback), (options, callback), (callback) as net.Server.listen takes them */
function listenArguments(args) {
    const callback = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    let port = 0;
    let host;
    let path;
    let exclusive = false;
    const first = args[0];
    if (first !== null && typeof first === 'object') {
        if (first.path !== undefined) path = String(first.path);
        else port = first.port ?? 0;
        host = first.host;
        exclusive = Boolean(first.exclusive);
    } else if (typeof first === 'string' && first !== '' && !/^\d+$/.test(first)) {
        path = first;
    } else if (first !== undefined && first !== null) {
        port = first;
        if (typeof args[1] === 'string') host = args[1];
    }
    if (host === '') host = undefined;
    port = Number(port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw errorOf(RangeError, 'ERR_SOCKET_BAD_PORT', `options.port should be >= 0 and < 65536. Received ${port}.`);
    }
    return { port, host, path, exclusive, callback };
}

/* The listen socket of the app on port and host, or on path; false when it cannot listen there */
function listenOn(app, port, host, path) {
    const options = isClusterWorker() ? 0 : LISTEN_EXCLUSIVE_PORT;
    let listenSocket = false;
    const done = (socket) => {
        listenSocket = socket;
    };
    if (path !== undefined) app.listen_unix(done, path);
    else if (host !== undefined) app.listen(host, port, options, done);
    else app.listen(port, options, done);
    return listenSocket;
}

class Listener extends EventEmitter {
    constructor() {
        super();
        /* Like net.Server, capture the stream default when this server is created. */
        this.highWaterMark = require('stream').getDefaultHighWaterMark?.(false);
        /* the uWS app it serves from; whether listen() made it, or the caller gave it */
        this._uws = null;
        this._ownApp = true;
        /* the last app the caller gave, see listen() */
        this._givenApp = null;
        /* of an app the caller gave: whether it is open still, and its close() is of no concern any more */
        this._appIsOpen = null;
        this._listenSocket = null;
        this._port = undefined;
        this._host = undefined;
        this._path = undefined;
        this._exclusive = false;
        this._ssl = false;
        this._closing = false;
        this._unref = false;
        /* counts listen() and close(): either makes a listen() void that still looks its host up */
        this._listeningId = 0;
        this._onDisconnect = () => this.close();
    }

    /* What a server on Bun is listened for: 'connection' is emitted by the requests (_connect() of server.js), and
     * 'upgrade' never, as Bun.serve gives nobody the connection */
    _noteListeners() {
        this.on('newListener', (name) => {
            if (name === 'connection') this._connects = true;
            else if (name === 'upgrade' && !hasWarned && this._givenApp === null) {
                hasWarned = true;
                process.emitWarning("Bun.serve cannot emit 'upgrade'. Enable 'node http' before app.listen() or use http.createServer(app).");
            }
        });
    }

    get listening() {
        return this._listenSocket !== null;
    }

    /* what supertest looks at to know a server it started is still open */
    get _handle() {
        return this._listenSocket;
    }

    /* listen([uwsApp], ...the arguments of net.Server.listen). The application is the catch-all route of
     * the uWS app: the routes and WebSockets the caller gave it go first. Without one it listens on the one given
     * last, as a server of https stays one when it listens again */
    listen(...args) {
        const given = isUwsApp(args[0]) ? args.shift() : this._givenApp;
        const { port, host, path, exclusive, callback } = listenArguments(args);
        if (this._listenSocket !== null) {
            throw errorOf(Error, 'ERR_SERVER_ALREADY_LISTEN', 'Listen method has been called more than once without closing.');
        }
        this._givenApp = given;
        this._exclusive = exclusive;
        linkNodeHttp();
        if (callback) this.once('listening', callback);
        const id = ++this._listeningId;
        if (host === undefined || path !== undefined) {
            this._bind(given, port, undefined, path);
        } else {
            /* as Node does, also for an address, which it listens on a tick later */
            require('dns').lookup(host, (err, address) => {
                if (id !== this._listeningId) return;
                if (err) this.emit('error', err);
                else this._bind(given, port, address);
            });
        }
        return this;
    }

    _bind(given, port, host, path) {
        const app = given ?? uWS.App();
        this._serveOn(app);
        /* such a tool has patched the emit() of http.Server as well, and would trace each request twice */
        if (isServeTraced()) this.emit = EventEmitter.prototype.emit;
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
            this._emitListenError(port, host, path);
            return;
        }
        this._uws = app;
        this._ownApp = given === null;
        this._appIsOpen = given === null ? null : onClose(given, () => {});
        this._ssl = isSslApp(app);
        this._listenSocket = listenSocket;
        this._port = path === undefined ? uWS.us_socket_local_port(listenSocket) : undefined;
        this._host = host;
        this._path = path;
        this._closing = false;
        if (this._unref) this.unref();
        /* cluster knows nothing of this listen socket: a worker that is disconnected ends when the server closes */
        if (isClusterWorker()) process.once('disconnect', this._onDisconnect);
        process.nextTick(() => {
            if (this._listenSocket === null) return;
            this.emit('listening');
            /* a listener may have closed it */
            if (typeof Bun !== 'undefined' && this._listenSocket !== null && this._port !== undefined && !this._exclusive && isClusterWorker()) this._tellPrimary();
        });
    }

    /* The primary of a cluster is told that a worker listens ('listening', worker.state) in a message that on Bun only its
     * own http.Server can send: one says it with the address of this server, and listens for a moment on a free port */
    _tellPrimary() {
        const address = this.address();
        const server = new http.Server();
        server.address = () => address;
        server.once('error', () => {});
        server.listen({ port: 0, host: this._host, exclusive: true }, () => setImmediate(() => server.close()));
    }

    /* uWS tells that it could not listen, not why: Node's net is asked, with the same listen() */
    _emitListenError(port, host, path) {
        const server = require('net').createServer();
        server.once('error', (err) => this.emit('error', err));
        server.listen({ port, host, path, exclusive: true }, () => server.close(() => {
            this.emit('error', errorOf(Error, 'UNKNOWN', `listen UNKNOWN: unknown error ${path ?? `${host ?? '::'}:${port}`}`));
        }));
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
            if (this._listenSocket === null) this.once('close', () => callback(errorOf(Error, 'ERR_SERVER_NOT_RUNNING', 'Server is not running.')));
            else this.once('close', callback);
        }
        this._listeningId++;
        process.removeListener('disconnect', this._onDisconnect);
        if (this._listenSocket !== null) {
            /* not when the app closed it: closeAllConnections() the App of its own, or the caller its app */
            const app = this._uws;
            if (app !== null && (this._ownApp || this._appIsOpen())) uWS.us_listen_socket_close(this._listenSocket);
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
            this._emitListenError(this._port, this._host, this._path);
            return;
        }
        this._uws = app;
        this._listenSocket = listenSocket;
        if (this._unref) this.unref();
    }

    /* Where the app cannot close one connection that has no request, all of them, when none has one */
    closeIdleConnections() {
        if (this._uws !== null && this._uws.closeIdleConnections !== undefined) this._uws.closeIdleConnections(this._port);
        else if (this._requests === 0) this.closeAllConnections();
    }

    async [Symbol.asyncDispose]() {
        await require('util').promisify(this.close).call(this);
    }

    /* Called for each connection that closes after close(): 'close' waits for the requests here, and for the connections
     * that 'upgrade' listeners have, not for the others */
    _emitCloseIfDrained() {
        if (this._requests === 0 && this._upgrades === 0) this._closeConnections();
    }

    /* 'request' when the application is not its one listener */
    _emitRequest(req, res) {
        this.emit('request', req, res);
    }

    _closeConnections() {
        this._closing = false;
        /* a turn of the loop, for uWS to send what it holds */
        setImmediate(() => {
            this.closeAllConnections();
            if (this._upgrades === 0) this.emit('close');
            /* it comes with the last of them, unless the server listens again */
            else this._closing = this._listenSocket === null;
        });
    }

    /* Whether the listen socket keeps the process alive, also that of a listen() to come */
    ref() {
        this._unref = false;
        if (this._listenSocket !== null) uWS.us_listen_socket_ref?.(this._listenSocket);
        return this;
    }

    unref() {
        this._unref = true;
        if (this._listenSocket !== null) uWS.us_listen_socket_unref?.(this._listenSocket);
        return this;
    }
}

/* So that it is an instance of http.Server, and that an emit() patched there is called. Of what that has, all
 * that concerns sockets of Node is replaced above */
Object.setPrototypeOf(Listener.prototype, http.Server.prototype);

module.exports = Listener;
