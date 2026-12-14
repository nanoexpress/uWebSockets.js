'use strict';

/* What app.listen() returns: a uWS.App serving the application, with the surface of a node:http
 * server that applications and tests use (listen, address, close, the listening, error and close
 * events). Each listen() is an App of its own, so close() can end the connections left open */

const EventEmitter = require('events');
const { isIP } = require('net');
const uWS = require('../index.js');
const { requestType, responseType, attachLate, release, setCurrent } = require('./http');

/* A port another listen socket has is an error, as with Node, and not shared */
const LISTEN_EXCLUSIVE_PORT = 1;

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

class Server extends EventEmitter {
    constructor(app) {
        super();
        this._app = app;
        this._uws = null;
        this._listenSocket = null;
        this._port = undefined;
        this._host = undefined;
        this._path = undefined;
        this._ssl = false;
        this._requests = 0;
        this._closing = false;
        /* the constructors of requests and responses, for the prototypes of the application */
        this._requestProto = null;
        this._responseProto = null;
        this._Request = null;
        this._Response = null;
        this._onRequest = (uwsRes, uwsReq) => this._serve(uwsRes, uwsReq);
    }

    get listening() {
        return this._listenSocket !== null;
    }

    /* what supertest looks at to know a server it started is still open */
    get _handle() {
        return this._listenSocket;
    }

    listen(...args) {
        const { port, host, path, callback } = listenArguments(args);
        if (callback) this.once('listening', callback);
        if (this._listenSocket !== null) {
            process.nextTick(() => this.emit('error', listenError('ERR_SERVER_ALREADY_LISTEN', 'listen', host ?? '::', port)));
            return this;
        }
        const app = uWS.App();
        app.any('/*', this._onRequest);
        const done = (listenSocket) => {
            if (!listenSocket) {
                app.close();
                const err = listenError('EADDRINUSE', 'listen', path ?? (host === undefined ? '::' : host), path === undefined ? port : undefined);
                process.nextTick(() => this.emit('error', err));
                return;
            }
            this._uws = app;
            this._listenSocket = listenSocket;
            this._port = path === undefined ? uWS.us_socket_local_port(listenSocket) : undefined;
            this._host = host;
            this._path = path;
            this._closing = false;
            process.nextTick(() => {
                if (this._listenSocket !== null) this.emit('listening');
            });
        };
        if (path !== undefined) app.listen_unix(done, path);
        else if (host !== undefined) app.listen(host, port, LISTEN_EXCLUSIVE_PORT, done);
        else app.listen(port, LISTEN_EXCLUSIVE_PORT, done);
        return this;
    }

    address() {
        if (this._listenSocket === null) return null;
        if (this._path !== undefined) return this._path;
        const host = this._host;
        if (host === undefined) return { address: '::', family: 'IPv6', port: this._port };
        return { address: host, family: isIP(host) === 6 ? 'IPv6' : 'IPv4', port: this._port };
    }

    /* Stops listening; the connections are closed once the requests in flight are answered */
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
            uWS.us_listen_socket_close(this._listenSocket);
            this._listenSocket = null;
        }
        this._closing = true;
        if (this._requests === 0) this._closeConnections();
        return this;
    }

    closeAllConnections() {
        if (this._uws !== null) {
            this._uws.close();
            this._uws = null;
        }
    }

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
        const app = this._app;
        if (app.request !== this._requestProto) {
            this._requestProto = app.request;
            this._Request = requestType(app.request);
        }
        if (app.response !== this._responseProto) {
            this._responseProto = app.response;
            this._Response = responseType(app.response);
        }
        const query = uwsReq.getQuery();
        const url = query === undefined ? uwsReq.getUrl() : uwsReq.getUrl() + '?' + query;
        const res = new this._Response(uwsRes, this);
        const req = new this._Request(uwsReq, res, url);
        res.req = req;
        this._requests++;
        setCurrent(res);
        try {
            app(req, res);
        } finally {
            setCurrent(null);
            if (res._uwsDone) release(req);
            else attachLate(req, res, uwsReq);
        }
    }
}

module.exports = Server;
