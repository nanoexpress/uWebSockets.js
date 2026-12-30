'use strict';

/* How the server of app.listen() listens and closes on Node (server.js serves the requests; uws-listener.js is
 * this on Bun and on Windows). The server is a net.Server: Node's own code takes the arguments of listen(),
 * looks the host up, binds, makes the errors, emits the events and, in a worker of a cluster, listens through
 * the primary. But no connection becomes a socket of Node: uWS accepts them on the descriptor Node has bound,
 * and those the primary of a cluster accepts are handed over to uWS */

const net = require('net');
const http = require('http');
const uWS = require('../index.js');
const { linkNodeHttp, closeWhenSent, destroyCurrent } = require('./http');
const { isUwsApp, isSslApp, onClose } = require('./uws-app');

/* Has uWS accept the connections of a handle of Node, where net.Server has libuv do it: its listen() gives the
 * app a duplicate of the descriptor. The handle stays open beside it: closing it removes the file of a unix
 * socket, and tells the primary of a cluster that shares it */
function acceptOn(handle, app) {
    const { close } = handle;
    let listenSocket;
    let appIsOpen;
    handle.listen = (backlog) => {
        if (handle.getsockname !== undefined) {
            const name = {};
            /* that the address is taken bind() leaves for listen() to tell */
            const err = handle.getsockname(name);
            if (err) return err;
            /* the server has its address until its own close(), also when the app is closed before it */
            handle.getsockname = (out) => {
                Object.assign(out, name);
                return 0;
            };
        }
        listenSocket = app.listen_fd(handle.fd, backlog);
        if (typeof listenSocket === 'number') return listenSocket;
        appIsOpen = onClose(app, () => close.call(handle));
        return 0;
    };
    handle.close = (callback) => {
        if (appIsOpen?.()) uWS.us_listen_socket_close(listenSocket);
        close.call(handle, callback);
    };
    handle.ref = () => uWS.us_listen_socket_ref(listenSocket);
    handle.unref = () => uWS.us_listen_socket_unref(listenSocket);
}

/* The servers with connections left of an earlier listen() */
const draining = new Set();

class Listener extends net.Server {
    constructor() {
        super();
        /* the uWS app it serves from, and whether that is the one of its own; that one; the one to listen on */
        this._uws = null;
        this._ownApp = true;
        this._ownUws = null;
        this._nextUws = null;
        this._port = undefined;
        this._host = undefined;
        this._path = undefined;
        this._ssl = false;
        this._closing = false;
        this._sweep = undefined;
        /* of an app the caller gave, see _emitCloseIfDrained(): the connections there were when they were counted */
        this._left = 0;
        this._drainingBindings = undefined;
    }

    /* net.Server puts the handle here that it has bound, or node:cluster got from the primary, and then has it
     * listen. One without a descriptor is cluster's own: the primary listens, see _handOver() */
    get _handle() {
        return this._nodeHandle;
    }

    set _handle(handle) {
        this._nodeHandle = handle;
        if (handle !== null && handle.fd !== undefined) acceptOn(handle, this._nextUws);
    }

    /* listen([uwsApp], ...the arguments of net.Server.listen). The application is the catch-all route of
     * the uWS app: the routes and WebSockets the caller gave it go first. Without one it listens on the one given
     * last, as a server of https stays one when it listens again */
    listen(...args) {
        const given = isUwsApp(args[0]) ? args.shift() : null;
        if (this._handle === null) this._nextUws = given ?? this._nextUws ?? (this._ownUws = uWS.App());
        linkNodeHttp();
        return super.listen(...args);
    }

    /* What net.Server.listen() comes to once the address is known. Node keeps it a method for those who wrap it */
    _listen2(...args) {
        const app = this._nextUws;
        this._serveOn(app);
        super._listen2(...args);
        if (this._handle === null) return;
        if (this._handle.fd === undefined) this._handOver(app);
        /* A new port does not release the connections of the last listen(). The app may
         * also serve unrelated ports, so keep just the bindings that still have work. */
        if (this._closing && (!this._ownApp || app !== this._uws)) {
            const port = this._uwsPort();
            const left = this._uws.getConnections(port);
            if (left > 0) {
                const previous = this._drainingBindings ??= [];
                draining.add(this);
                if (!previous.some((binding) => binding.app === this._uws && binding.port === port)) {
                    previous.push({ app: this._uws, port, left });
                }
            }
        }
        this._uws = app;
        this._ownApp = app === this._ownUws;
        this._ssl = isSslApp(app);
        const name = this.address();
        this._path = typeof name === 'string' ? name : undefined;
        this._host = name?.address;
        this._port = name?.port;
        /* uWS tells connections apart by their port: those there are of this server from now on */
        for (const server of draining) if (server !== this) server._forget(app, this._uwsPort());
        this._stopClosing();
    }

    /* The connections the primary of a cluster hands to this worker go to uWS, on duplicates of their descriptors.
     * With one too many Node does what it always does */
    _handOver(app) {
        const handle = this._handle;
        const { close, onconnection } = handle;
        const appIsOpen = onClose(app, close);
        handle.close = () => {
            appIsOpen();
            close();
        };
        handle.onconnection = (err, client) => {
            if (this.maxConnections != null && this._connections >= this.maxConnections) {
                onconnection.call(handle, err, client);
            } else {
                app.adoptSocket(client.fd, undefined, true);
                client.close();
            }
        };
    }

    /* Stops listening and closes the idle connections, as http.Server does. Each of the others is closed with the
     * answer to its next request, which says so, or when it was idle for keepAliveTimeout; 'close' comes after the
     * last one. Of an app the caller gave this concerns the connections to the port of listen(), not its WebSockets
     * and its other listen sockets */
    close(callback) {
        if (this._handle !== null) {
            this._closing = true;
            this._countAnew();
            /* each request goes through _emitRequest() from now on */
            this._direct = null;
            this._closeConnections();
        }
        return super.close(callback);
    }

    _stopClosing() {
        if (!this._closing) return;
        this._closing = false;
        this._direct = this._app;
        clearInterval(this._sweep);
    }

    /* 'request' when the application is not its one listener, and while the server closes: what is answered then
     * says that it is the last on its connection, as node:http's does */
    _emitRequest(req, res) {
        if (this._closing) res.setHeader('Connection', 'close');
        this.emit('request', req, res);
    }

    /* Nothing is in flight: the connections are idle from now on */
    _closeConnections() {
        clearInterval(this._sweep);
        if (this.keepAliveTimeout > 0) this._sweep = setInterval(() => this._sweepIdle(), this.keepAliveTimeout).unref();
    }

    _sweepIdle() {
        this.closeIdleConnections();
        this._countAnew();
        if (!this._ownApp) this._emitCloseIfDrained();
    }

    /* A connection that became a WebSocket has left, which uWS does not tell: what was counted may be too much */
    _countAnew() {
        this._left = 0;
        if (this._drainingBindings) for (const binding of this._drainingBindings) binding.left = 0;
    }

    /* Called by close(), and for each connection that closes after it. An app the caller gave counts more than the
     * connections of this server: those are counted, and not again before as many have closed as there were */
    _emitCloseIfDrained() {
        /* Forget each port as soon as its last connection leaves. The caller may reuse
         * it for an unrelated listener while this server listens elsewhere. */
        let previous = 0;
        if (this._drainingBindings) {
            /* Closing a socket can call back here in the middle of closeAllConnections(). */
            this._drainingBindings = this._drainingBindings.filter((binding) => {
                const { app, port } = binding;
                if (app === this._uws && port === this._uwsPort()) return false;
                if (--binding.left < 1) binding.left = app.getConnections(port);
                previous += binding.left;
                return binding.left > 0;
            });
            this._forget();
        }
        if (this._ownApp) {
            if (this._handle === null && this._connections === 0) this._stopClosing();
            super._emitCloseIfDrained();
        } else if (this._handle === null && --this._left < 1) {
            this._left = this._uws.getConnections(this._uwsPort()) + this._upgrades + previous;
            if (this._left > 0) return;
            this._stopClosing();
            /* as in net.Server: a listen() that comes before it does not take it back */
            process.nextTick(() => this.emit('close'));
        }
    }

    /* Leaves the connections of an earlier listen() on that port of the app, if one is given, to another server */
    _forget(app, port) {
        const left = this._drainingBindings.filter((binding) => binding.app !== app || binding.port !== port);
        this._drainingBindings = left.length > 0 ? left : undefined;
        if (left.length === 0) draining.delete(this);
    }

    /* The port that tells the connections of this server from the others of an app the caller gave; a unix socket
     * has -1. Undefined when all of them are its own */
    _uwsPort() {
        return this._ownApp ? undefined : this._port ?? -1;
    }

    closeAllConnections() {
        closeWhenSent(() => {
            destroyCurrent(this);
            this._uws?.closeAllConnections(this._uwsPort());
            if (this._drainingBindings) for (const { app, port } of this._drainingBindings) app.closeAllConnections(port);
        });
    }

    closeIdleConnections() {
        closeWhenSent(() => {
            this._uws?.closeIdleConnections(this._uwsPort());
            if (this._drainingBindings) for (const { app, port } of this._drainingBindings) app.closeIdleConnections(port);
        });
    }
}

/* So that it is an instance of http.Server, and closes as one; what the constructor of http.Server sets up is for
 * sockets of Node */
Object.setPrototypeOf(Listener.prototype, http.Server.prototype);

module.exports = Listener;
