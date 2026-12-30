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

const describe = (value) => require('util').inspect(value, { customInspect: false });
const receivedType = (value) => `type ${typeof value} (${describe(value)})`;

/* A numeric string, including a port with surrounding spaces, takes the TCP form. */
const isPath = (value) => typeof value === 'string' && !(Number(value) >= 0);

/* (port, host, backlog, callback), (path, callback), (options, callback), (callback) as net.Server.listen takes them */
function listenArguments(args) {
    const callback = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
    let port = 0;
    let host;
    let path;
    let exclusive = false;
    let ipv6Only = false;
    let signal;
    const first = args[0];
    if (first !== null && typeof first === 'object') {
        signal = first.signal;
        if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
            const received = signal === null ? 'null' : typeof signal === 'object' ? 'an instance of Object' : receivedType(signal);
            throw errorOf(TypeError, 'ERR_INVALID_ARG_TYPE', `The "options.signal" property must be an instance of AbortSignal. Received ${received}`);
        }
        if ('port' in first) port = first.port ?? 0;
        else {
            path = first.path;
            if (!isPath(path)) {
                const why = 'path' in first ? 'is invalid' : 'must have the property "port" or "path"';
                throw errorOf(TypeError, 'ERR_INVALID_ARG_VALUE', `The argument 'options' ${why}. Received ${describe(first)}`);
            }
        }
        host = first.host;
        exclusive = Boolean(first.exclusive);
        ipv6Only = first.ipv6Only === true;
    } else if (isPath(first)) {
        path = first;
    } else {
        port = first ?? 0;
        if (typeof args[1] === 'string') host = args[1];
    }
    if (host === '') host = undefined;
    if (typeof port !== 'number' && typeof port !== 'string') {
        const options = typeof first === 'object' ? first : { port };
        throw errorOf(TypeError, 'ERR_INVALID_ARG_VALUE', `The argument 'options' is invalid. Received ${describe(options)}`);
    }
    const value = Number(port);
    if (!Number.isInteger(value) || value < 0 || value > 65535 || (typeof port === 'string' && !port.trim())) {
        throw errorOf(RangeError, 'ERR_SOCKET_BAD_PORT', `options.port should be >= 0 and < 65536. Received ${receivedType(port)}.`);
    }
    return { port: value, host, path, exclusive, ipv6Only, signal, callback };
}

/* The listen socket of the app on port and host, or on path; false when it cannot listen there */
function listenOn(app, port, host, path, ipv6Only) {
    const options = isClusterWorker() ? 0 : LISTEN_EXCLUSIVE_PORT;
    let listenSocket = false;
    const done = (socket) => {
        listenSocket = socket;
    };
    if (path !== undefined) app.listen_unix(done, path);
    else if (ipv6Only && typeof Bun !== 'undefined' && typeof app._listen === 'function') {
        /* Bun.serve takes this option, while the public uWS listen flags have no such bit. */
        app._listen({ hostname: host, port, ipv6Only, reusePort: port !== 0 && options === 0 }, done);
    } else if (host !== undefined) app.listen(host, port, options, done);
    else app.listen(port, options, done);
    return listenSocket;
}

/* Bun holds a server that was stopped until the loop turns, about 20 kB: a program that listens again on each 'close'
 * would have them pile up, as neither event waits for a turn. So with this many listens in one, 'listening' does, or
 * 'close' of a server that was closed before it */
const LISTENS_IN_A_TURN = 16;
let listens = 0;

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
        this._ipv6Only = false;
        /* whether 'listening' came since the last listen() */
        this._listened = false;
        this._ssl = false;
        this._closing = false;
        this._draining = undefined;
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
        const { port, host, path, exclusive, ipv6Only, signal, callback } = listenArguments(args);
        if (this._listenSocket !== null) {
            throw errorOf(Error, 'ERR_SERVER_ALREADY_LISTEN', 'Listen method has been called more than once without closing.');
        }
        this._givenApp = given;
        this._exclusive = exclusive;
        this._ipv6Only = ipv6Only;
        linkNodeHttp();
        if (callback) this.once('listening', callback);
        const id = ++this._listeningId;
        /* net.Server remembers the last pipe name even after a failed bind or close. */
        if (path !== undefined) this._pipeName = path;
        this._removeAbort?.();
        if (signal !== undefined) {
            const abort = () => {
                if (id === this._listeningId) this.close();
            };
            if (signal.aborted) process.nextTick(abort);
            else {
                signal.addEventListener('abort', abort, { once: true });
                this._removeAbort = () => {
                    signal.removeEventListener('abort', abort);
                    this._removeAbort = undefined;
                };
            }
        }
        if (host === undefined || path !== undefined) {
            this._bind(given, port, undefined, path);
        } else {
            /* as Node does, also for an address, which it listens on a tick later */
            require('dns').lookup(host, { all: true }, (err, addresses) => {
                if (id !== this._listeningId) return;
                if (err) this.emit('error', err);
                else {
                    /* An IPv6 link-local address without a scope is a last resort. */
                    const chosen = addresses.find(({ address }) => !/^fe[89ab][0-9a-f]:/i.test(address)) ?? addresses[0];
                    this._bind(given, port, chosen.address);
                }
            });
        }
        return this;
    }

    _bind(given, port, host, path) {
        const app = given ?? uWS.App();
        this._serveOn(app);
        /* such a tool has patched the emit() of http.Server as well, and would trace each request twice */
        if (isServeTraced()) this.emit = EventEmitter.prototype.emit;
        let listenSocket = listenOn(app, port, host, path, this._ipv6Only);
        /* On Windows the addon lets only a port asked for by number be listened on again while connections closed
         * on it wait (TIME_WAIT), as closeAllConnections() does with an app of its own: so the port it
         * chose is asked for */
        if (typeof Bun === 'undefined' && listenSocket && given === null && port === 0 && path === undefined) {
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
        /* The kernel gives a compressed IPv6 address even when listen() got all eight groups. Bun leaves the scope
         * of a link-local one out, without which closeAllConnections() cannot listen there again */
        this._host = host === undefined || host.includes('%') ? host : listenSocket.address?.address ?? host;
        this._path = path;
        this._closing = false;
        this._listened = false;
        if (this._unref) this.unref();
        /* cluster knows nothing of this listen socket: a worker that is disconnected ends when the server closes */
        if (isClusterWorker()) process.once('disconnect', this._onDisconnect);
        /* counted anew in the next turn; not for the first, which is the only one of most programs */
        if (typeof Bun !== 'undefined' && ++listens === 2) setImmediate(() => { listens = 0; });
        (listens < LISTENS_IN_A_TURN ? process.nextTick : setImmediate)(() => {
            if (this._listenSocket === null) return;
            this._listened = true;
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
        const options = path === undefined ? { port, host, exclusive: true } : { path, exclusive: true };
        server.listen(options, () => server.close(() => {
            this.emit('error', errorOf(Error, 'UNKNOWN', `listen UNKNOWN: unknown error ${path ?? `${host ?? '::'}:${port}`}`));
        }));
    }

    address() {
        if (this._listenSocket === null) return this._pipeName ?? null;
        if (this._path !== undefined) return this._path;
        const host = this._host;
        if (host === undefined) return { address: '::', family: 'IPv6', port: this._port };
        return { address: host, family: require('net').isIP(host) === 6 ? 'IPv6' : 'IPv4', port: this._port };
    }

    /* end() can leave bytes in Bun's queue. Keep each listener until its stop
     * completes, including earlier listens that closeAllConnections must reach.
     * WebSockets on a supplied app belong to its caller. */
    _stopBun(app, socket) {
        const pending = socket.pendingRequests;
        uWS.us_listen_socket_close(socket);
        const stopped = app._stopped(socket);
        if (this._ownApp) {
            this._routed = this._uws = null;
            /* stop() leaves a connection with half a request, which nothing could close any more */
            if (!pending) setImmediate(() => socket.stop(true));
        }
        if (!pending || !stopped || (!this._ownApp && socket.pendingWebSockets)) return false;
        const draining = this._draining ??= new Set();
        draining.add(socket);
        stopped.then(() => {
            draining.delete(socket);
            if (draining.size) return;
            this._draining = undefined;
            /* not in the promise: what a listener throws is an uncaught exception, as in Node */
            if (this._listenSocket === null) process.nextTick(() => this.emit('close'));
        });
        return true;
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
        this._removeAbort?.();
        process.removeListener('disconnect', this._onDisconnect);
        if (this._listenSocket !== null) {
            const socket = this._listenSocket;
            const app = this._uws;
            this._listenSocket = null;
            /* Node keeps the name, Bun's node:http does not */
            if (typeof Bun !== 'undefined') this._pipeName = undefined;
            if (app !== null && (this._ownApp || this._appIsOpen())) {
                if (typeof Bun === 'undefined') uWS.us_listen_socket_close(socket);
                else if (this._stopBun(app, socket)) return this;
            }
        }
        if (this._draining) return this;
        if (typeof Bun !== 'undefined' && (this._ownApp || (this._requests === 0 && this._upgrades === 0))) {
            /* after the 'listening' of a listen() in the same tick, as Bun's node:http has it; Node emits it before */
            const id = this._listeningId;
            const isCrowded = !this._listened && listens >= LISTENS_IN_A_TURN;
            process.nextTick(() => (id === this._listeningId && !isCrowded ? this.emit('close') : setImmediate(() => this.emit('close'))));
            return this;
        }
        this._closing = true;
        if (this._requests === 0) this._closeConnections();
        return this;
    }

    /* Pending Bun listeners can be stopped individually, even on a shared app. Only
     * an app of our own can be closed and replaced while still listening. */
    closeAllConnections() {
        /* a turn of the loop, for uWS to send what it holds */
        if (this._draining) for (const socket of this._draining) setImmediate(() => socket.stop(true));
        if (this._uws === null || !this._ownApp) return;
        this._uws.close();
        this._uws = null;
        if (this._listenSocket === null) return;
        const app = uWS.App();
        this._serveOn(app);
        const listenSocket = listenOn(app, this._port, this._host, this._path, this._ipv6Only);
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
        if (this._draining) for (const socket of this._draining) socket.closeIdleConnections();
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
