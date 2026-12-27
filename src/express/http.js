'use strict';

/* Node's http.IncomingMessage and http.ServerResponse over the res and req of uWS, for what Express,
 * its tests and common middleware use.
 *
 * What uWS asks for and Node does not: its req is gone once the handler returns, the body is lost
 * unless onData is attached before that, a response that is answered later needs onAborted and its
 * writes need cork, nothing may touch its res once it responded or was aborted. So a request keeps
 * method and url; headers are read when asked for, or copied when the handler returns with the
 * response still open (attachLate). A response keeps its headers here and writes status, headers and
 * body in one cork when it ends.
 *
 * Once a server listens, req and res inherit from node:http's IncomingMessage and ServerResponse
 * (node:http is loaded then, not with the layer): instanceof holds, and the methods of Node that are
 * not overridden here work on them (tests/express/node-prototypes.js says which is which). The state
 * of a Readable is only made when somebody else than a body parser reads the body; a response does not
 * use Node's writing at all */

const fs = require('fs');
/* in Node the globals are accessors, which cost a call each time */
const process = require('process');
const { Buffer } = require('buffer');
const { AsyncResource } = require('async_hooks');
const { constants } = require('os');
const { Readable, Stream } = require('stream');
const EventEmitter = require('events');
const statuses = require('./lib/statuses');
const { etag, getHeadersObject, [Symbol.for('uWS.isTellingOfBody')]: isTellingOfBody, [Symbol.for('uWS.getField')]: getField,
    [Symbol.for('uWS.getHeaderList')]: getHeaderList } = require('../index.js');

const isBun = process.versions.bun !== undefined;
const BEFORE_NODE_24 = Number.parseInt(process.versions.node, 10) < 24;

/* The response being handled by the uWS handler that is running: its writes are corked already */
let current = null;

/* What current was when a connection closed last: that of the response maybe, as its handler can close all of the server
 * or of the app. No abort handler is attached to tell by then, see attachLate() */
let closedDuring = null;

/* The request and the part of a body that uWS gave a handler last. They are valid while that runs, with the ticks and
 * microtasks it leaves, and what is answered meanwhile uWS sends when it is over */
let givenRequest = null;
let givenPart = null;

/* ---- errors as node:http raises them ---- */

/* The first line of the stack names the code, as with Node's errors: "TypeError [ERR_...]: message" */
function nodeError(Base, code, message) {
    const err = new Base(message);
    err.code = code;
    err.name = `${Base.name} [${code}]`;
    /* the stack is rendered when first read, with the name it has then */
    err.stack;
    delete err.name;
    return err;
}

const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const INVALID_HEADER_CHAR = /[^\t\x20-\x7e\x80-\xff]/;

function validateHeaderName(name) {
    if (typeof name !== 'string' || !name || !TOKEN.test(name)) {
        throw nodeError(TypeError, 'ERR_INVALID_HTTP_TOKEN', `Header name must be a valid HTTP token ["${name}"]`);
    }
}

function validateHeaderValue(name, value) {
    if (value === undefined) {
        throw nodeError(TypeError, 'ERR_HTTP_INVALID_HEADER_VALUE', `Invalid value "${value}" for header "${name}"`);
    }
    if (typeof value !== 'number' && INVALID_HEADER_CHAR.test(value)) {
        throw nodeError(TypeError, 'ERR_INVALID_CHAR', `Invalid character in header content ["${name}"]`);
    }
}

const headersSentError = (action) => nodeError(Error, 'ERR_HTTP_HEADERS_SENT', `Cannot ${action} headers after they are sent to the client`);

function validateChunk(chunk) {
    if (chunk === null) throw nodeError(TypeError, 'ERR_STREAM_NULL_VALUES', 'May not write null values to stream');
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE',
            `The "chunk" argument must be of type string or an instance of Buffer or Uint8Array. Received ${describe(chunk)}`);
    }
}

function describe(value) {
    if (value == null) return String(value);
    if (typeof value === 'function') return `function ${value.name}`;
    if (typeof value === 'object') return value.constructor?.name ? `an instance of ${value.constructor.name}` : 'an object';
    return `type ${typeof value} (${String(value).slice(0, 25)})`;
}

/* ---- the connection ---- */

/* "0000:0000:0000:0000:0000:ffff:7f00:0001", as uWS writes an IPv6 address, the way Node does: "::ffff:127.0.0.1" */
function formatAddress(text) {
    if (text.length !== 39) return text;
    /* an IPv4 client of a server that listens on IPv6 as well, as listen(port) does: without the parse of all eight */
    if (text.startsWith('0000:0000:0000:0000:0000:ffff:')) {
        const high = parseInt(text.slice(30, 34), 16);
        const low = parseInt(text.slice(35), 16);
        return `::ffff:${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    const groups = text.split(':').map((group) => parseInt(group, 16));
    if (groups.length !== 8) return text;
    /* the longest run of two or more zero groups becomes "::" */
    let bestStart = -1;
    let bestLength = 1;
    for (let i = 0; i < 8;) {
        if (groups[i] !== 0) {
            i++;
            continue;
        }
        let j = i;
        while (j < 8 && groups[j] === 0) j++;
        if (j - i > bestLength) {
            bestStart = i;
            bestLength = j - i;
        }
        i = j;
    }
    const hex = groups.map((group) => group.toString(16));
    if (bestStart === -1) return hex.join(':');
    return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`;
}

const isLoopback = (address) => address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');

/* The port of a client that has left is asked of the system in vain: uWS says -1 then, without its sign */
const endpointOf = (address, port) => ({ address, family: address.indexOf(':') === -1 ? 'IPv4' : 'IPv6', port: port >= 0 && port <= 65535 ? port : undefined });

/* An address as uWS gives it, the way Node does. A path has none */
const addressOf = (text, port) => (text === '' ? {} : endpointOf(formatAddress(text), port));

const REQUEST_IP = Symbol.for('uWS.requestIP');

/* On Bun the client is asked for with each request. Bun writes most addresses as Node does */
function bunPeerOf(res) {
    const peer = res[REQUEST_IP]();
    return peer === null ? {} : endpointOf(formatAddress(peer.address), peer.port);
}

/* The emitter of a socket, set up as Node sets up that of a stream: with the usual events as fields of _events from the
 * start, a listener that is removed leaves undefined in its field. Any other emitter takes a new _events when its last
 * listener goes. The old one of a connection that waited for a request is in V8's old generation by then, and still has
 * the listeners that on-finished, morgan or res.sendFile() put on the socket for that request: nothing points to it, but
 * a collection of the young generation does not ask, so the request and all that hangs on it stayed until a full one
 * (benchmark/optimizations/express-young-generation.md). On Bun a socket is made for each request */
function SocketEvents() {
    if (!isBun) {
        this._events = { close: undefined, error: undefined, prefinish: undefined, finish: undefined, drain: undefined, data: undefined, end: undefined, readable: undefined };
    }
    EventEmitter.call(this);
}
Object.setPrototypeOf(SocketEvents.prototype, EventEmitter.prototype);
Object.setPrototypeOf(SocketEvents, EventEmitter);

/* What req.socket and res.socket are, and the server's 'connection' gives: one per connection, made when it is asked for,
 * over what uWS has of a connection (getConnection()). Bun.serve tells of none: there it is one per request, over the
 * res of uWS */
class Socket extends SocketEvents {
    constructor(connection, server) {
        super();
        /* of uWS, until it is closed. Null on Bun, and where it was asked for too late, see connectionOf() */
        this._connection = connection;
        /* the response in flight: undefined before the first one, null between two. On Bun the one it is made for */
        this._response = undefined;
        /* the server of the layer, and the one the program has */
        this._serving = server;
        this.server = server._front;
        /* true on TLS sockets only, as in Node; Express reads it for req.protocol */
        this.encrypted = server._ssl ? true : undefined;
        this.timeout = server.timeout || undefined;
        /* the timer of setTimeout() while no response is in flight */
        this._idle = null;
        this._peername = null;
        this._sockname = null;
        /* whether its address is a trusted proxy, see trustsSocket() */
        this._trust = null;
        this._destroyed = false;
        /* the bytes, once the connection is closed */
        this._bytesRead = 0;
        this._bytesWritten = 0;
    }

    /* The events that have a listener. The emitter of Node 22 gives every field of _events, whatever is in it; its
     * streams and the emitter of Node 24 leave out those whose listener was removed */
    eventNames() {
        const events = this._events;
        const names = [];
        if (this._eventsCount > 0) {
            for (const key of Reflect.ownKeys(events)) if (events[key] !== undefined) names.push(key);
        }
        return names;
    }

    /* Who knows the client: null when nobody does any more */
    get _uws() {
        if (!isBun) return this._connection;
        return this._response._uwsDone ? null : this._response._uws;
    }

    _getpeername() {
        /* on Bun a listener of 'finish' may be the first to ask, with the response over */
        const uws = isBun ? this._response._uws : this._uws;
        if (this._peername === null && uws !== null) this._peername = isBun ? bunPeerOf(uws) : addressOf(uws.getRemoteAddressAsText(true), uws.getRemotePort());
        return this._peername ?? {};
    }

    _getsockname() {
        if (this._sockname === null) {
            const connection = this._connection;
            this._sockname = connection === null ? this._listenedOn() : addressOf(connection.getLocalAddressAsText(true), connection.getLocalPort());
        }
        return this._sockname;
    }

    /* Our address where uWS does not tell it: the one listened on. Of a wildcard, the loopback address a client on one
     * came from */
    _listenedOn() {
        const { _host: host, _port: port, _path: path } = this._serving;
        if (path !== undefined) return {};
        const isAddress = host !== undefined && host !== '::' && host !== '0.0.0.0' && require('net').isIP(host) !== 0;
        const address = isAddress ? host : this.remoteAddress;
        if (address === undefined || !(isAddress || isLoopback(address))) return { port };
        return { address, family: address.indexOf(':') === -1 ? 'IPv4' : 'IPv6', port };
    }

    get remoteAddress() {
        return this._getpeername().address;
    }

    get remotePort() {
        return this._getpeername().port;
    }

    get remoteFamily() {
        return this._getpeername().family;
    }

    get localAddress() {
        return this._getsockname().address;
    }

    get localPort() {
        return this._getsockname().port;
    }

    get localFamily() {
        return this._getsockname().family;
    }

    address() {
        const { address, family, port } = this._getsockname();
        return address === undefined ? {} : { address, family, port };
    }

    get destroyed() {
        return this._destroyed;
    }

    get readable() {
        return !this._destroyed;
    }

    get writable() {
        return !this._destroyed && !this._ended;
    }

    /* What ends a server by its connections leaves one with a response in flight alone, and has that say Connection: close */
    get _httpMessage() {
        return this._response;
    }

    /* On Bun the bytes of the body of the request, as it does not count those of the head */
    get bytesRead() {
        if (!isBun) return this._connection === null ? this._bytesRead : this._connection.getBytesRead();
        const req = this._response.req;
        if (req === undefined) return 0;
        return req._received;
    }

    get bytesWritten() {
        if (isBun) return undefined;
        if (this._response) flushGathered(this._response);
        return this._connection === null ? this._bytesWritten : this._connection.getBytesWritten();
    }

    /* uWS writes no raw bytes on a connection of HTTP: what is written goes into the response in flight */
    write(chunk, encoding, callback) {
        if (this._response) return this._response.write(chunk, encoding, callback);
        if (typeof encoding === 'function') callback = encoding;
        if (typeof callback === 'function') {
            process.nextTick(callback, nodeError(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'The write() method is not implemented between responses'));
        }
        return false;
    }

    /* Closes the connection, after what is given */
    end(chunk, encoding, callback) {
        if (typeof chunk === 'function') {
            callback = chunk;
            chunk = undefined;
        } else if (typeof encoding === 'function') {
            callback = encoding;
            encoding = undefined;
        }
        if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
        if (typeof callback === 'function') this.once('close', () => callback());
        const res = this._response;
        /* what waits of the response goes first, see onWritable() */
        const isWaiting = isBun && res && res._stream !== null && res._stream.ending && !res._uwsDone;
        if ((res && !res._ended) || (this._connection === null && !isWaiting)) return this.destroy();
        this._ended = true;
        if (!res) this._connection.end();
        return this;
    }

    /* The body of the request stops coming, until resume(). The response goes on */
    pause() {
        const res = this._response;
        if (!this._paused && res && !res._uwsDone) {
            this._paused = true;
            res._uws.pause();
        }
        return this;
    }

    resume() {
        const res = this._response;
        if (this._paused) {
            this._paused = false;
            /* unless the request holds it back until its reader asks for more */
            if (res && !res._uwsDone && (res.req === undefined || !res.req._paused)) res._uws.resume();
        }
        return this;
    }

    destroy(err) {
        if (this._destroyed) return this;
        const res = this._response;
        if (res && res._heldEnd) endHeld(res);
        /* what the handler has written since it returned is out, see below */
        if (res && current !== res) flushGathered(res);
        const uws = this._uws;
        this._destroyed = true;
        this._error = err ?? null;
        if (res && !res._uwsDone) {
            res._uwsDone = true;
            if (isCurrent(res)) current._uwsDone = true;
            /* The close() of the connection sends what waits, which are the answers to the requests before in the same read.
             * As in Node, nothing is sent of what the handler has written just now: the close() of the response sends nothing.
             * uWS has no such response where an object made of it has ended it, see flushGathered() */
            const wroteNow = isCurrent(res) && res._stream !== null;
            try { (wroteNow || uws === null ? res._uws : uws).close(); } catch {}
        } else if (uws !== null) {
            /* the response is out, but uWS may have to send some of it yet */
            if (this._ended) uws.close();
            else uws.end();
        }
        /* else with the connection, see connectionClosed() */
        if (isBun || uws === null) process.nextTick(socketClosed, this);
        return this;
    }

    /* On Bun, the end of this object alone: its connection may go on with the next request */
    _gone() {
        if (this._destroyed) return;
        this._destroyed = true;
        process.nextTick(socketClosed, this);
    }

    setTimeout(msecs, callback) {
        this.timeout = msecs;
        if (callback) {
            if (msecs > 0) this.once('timeout', callback);
            else this.removeListener('timeout', callback);
        }
        if (this._response) {
            setIdleTimeout(this._response, msecs);
        } else {
            clearTimeout(this._idle);
            this._idle = msecs > 0 && !this._destroyed ? setTimeout(socketTimedOut, msecs, this).unref() : null;
        }
        return this;
    }

    setNoDelay(enable = true) {
        this._connection?.setNoDelay(Boolean(enable));
        return this;
    }

    setKeepAlive(enable, initialDelay) {
        this._connection?.setKeepAlive(Boolean(enable), ~~(initialDelay / 1000));
        return this;
    }

    ref() {
        return this;
    }

    unref() {
        return this;
    }
}

/* req.socket over TLS. Of what a TLSSocket knows, uWS gives the certificate of the client, which an SSLApp asks
 * for when it has a ca_file_name: one its CA did not sign fails the handshake, so one that came is authorized.
 * Not known: the chain, why there is none (authorizationError), the protocol, the cipher and ALPN */
class TLSSocket extends Socket {
    constructor(connection, server) {
        super(connection, server);
        /* as on a TLS socket of Node, whose timeout for the handshake is set back to 0 after it */
        this.timeout ??= 0;
        this._certificate = undefined;
    }

    /* The certificate in PEM, '' without one, read while uWS has the connection, as the address. The adapter of
     * Bun asks for none */
    _readCertificate() {
        const uws = this._uws;
        if (this._certificate === undefined && uws !== null) {
            const certificate = typeof uws.getX509Certificate === 'function' ? uws.getX509Certificate() : '';
            /* 'connection' comes before the handshake, a request after it */
            if (certificate === '' && this._response === undefined) return '';
            this._certificate = certificate;
        }
        return this._certificate ?? '';
    }

    get authorized() {
        return this._readCertificate() !== '';
    }

    getPeerCertificate() {
        return peerCertificate(this._readCertificate());
    }
}

/* A certificate in PEM, or '', as getPeerCertificate() of Node gives it, but without issuerCertificate when detailed */
function peerCertificate(pem) {
    return pem === '' ? {} : new (require('crypto').X509Certificate)(pem).toLegacyObject();
}

/* The end of a socket, with the response this cuts off */
function socketClosed(socket) {
    if (socket._closed) return;
    const err = socket._error;
    /* Node's server listens for the errors of its sockets: an error is no one else's but listeners' */
    if (err && socket.listenerCount('error') !== 0) socket.emit('error', err);
    if (socket._response) aborted(socket._response);
    emitSocketClose(socket);
}

function emitSocketClose(socket) {
    if (socket._closed) return;
    socket._closed = true;
    socket.emit('close', Boolean(socket._error));
}

/* uWS closed the connection, or has made it a WebSocket. 'close' comes in a later phase of the loop, as when a handle of
 * Node is closed, or with the end of the response this cuts off, see aborted() */
function connectionClosed(bytesRead, bytesWritten, connection) {
    const socket = connection[SOCKET];
    /* upgrade.js has taken it */
    if (socket._connection === null) return;
    socket._connection = null;
    socket._bytesRead = bytesRead;
    socket._bytesWritten = bytesWritten;
    socket._destroyed = true;
    clearTimeout(socket._idle);
    setImmediate(socketClosed, socket);
}

/* What the object of uWS for a connection has its socket by */
const SOCKET = Symbol('socket');

/* The socket of a connection, or one of its own for null. Type: the class of one that is made */
function socketOn(connection, server, Type = server._ssl ? TLSSocket : Socket) {
    let socket = connection?.[SOCKET];
    if (socket === undefined) {
        socket = new Type(connection, server);
        if (connection !== null) {
            connection[SOCKET] = socket;
            connection.onClose(connectionClosed, true);
        }
    }
    return socket;
}

/* What uWS has of the connection of a response. Null when it is closed, and once the response is out and the handler of
 * the request has returned: to keep it then would cost each request, so one that asks for its socket no sooner than that
 * gets one that is of no connection. See keepClient() */
function connectionOf(res) {
    if (isBun || res._aborted) return null;
    const uwsReq = res.req === undefined ? null : res.req._uwsReq;
    if (uwsReq !== null) return uwsReq.getConnection() ?? null;
    return res._uwsDone ? null : res._uws.getConnection() ?? null;
}

function socketOf(res) {
    if (res._socket === null) {
        const socket = socketOn(connectionOf(res), res._server);
        if (isBun || !res._settled) assignSocket(res, socket);
        else res._socket = socket;
        /* it may be asked for after the client has gone */
        if (res._aborted) socket._destroyed = true;
    }
    return res._socket;
}

/* trust(address, 0) of the address that a socket has. What lib/proxy-addr.js compiled says the same of an address each time:
 * that is kept with a socket of the layer, for the accessors and requests to come */
function trustsSocket(socket, address, trust) {
    const known = socket?._trust;
    if (known === undefined || trust.compiled !== trust) return trust(address, 0);
    if (known !== null && known.by === trust && known.address === address) return known.isTrusted;
    const isTrusted = trust(address, 0);
    socket._trust = { by: trust, address, isTrusted };
    return isTrusted;
}

/* The response is in flight on this socket from now on, until settle() */
function assignSocket(res, socket) {
    const isFirst = socket._response === undefined;
    if (socket._idle !== null) {
        clearTimeout(socket._idle);
        socket._idle = null;
        if (isFirst) setIdleTimeout(res, socket.timeout);
    }
    /* Node sets it anew with each request but the first */
    if (!isFirst) socket.timeout = res._server.timeout;
    if (socket._paused) socket._paused = false;
    socket._response = res;
    res._socket = socket;
}

/* A request came on a connection that is asked for already */
function assignConnection(res, connection) {
    const socket = connection[SOCKET];
    if (socket !== undefined) assignSocket(res, socket);
}

/* Before a response is out that somebody listens to: a listener of 'finish', such as a logger, may be the first to ask for
 * the client, and uWS may have closed the connection by then */
function keepClient(res) {
    if (!isBun && res._events !== undefined && res._socket === null) socketOf(res)._getpeername();
}

/* As net.Socket.setTimeout: after msecs with nothing sent or received, timedOut. One timer per
 * response, for socket.setTimeout, req.setTimeout, res.setTimeout and the timeout of the server */
function setIdleTimeout(res, msecs) {
    if (res._timeout !== null) clearTimeout(res._timeout);
    res._timeout = null;
    if (msecs > 0 && !res._settled) {
        res._timeout = setTimeout(timedOut, msecs, res);
        res._timeout.unref?.();
        /* each part of the body starts it anew */
        if (res.req !== undefined && res.req._awaited !== null) takeParts(res.req);
    }
}

/* A timeout as uWS takes it: in whole seconds, none the sooner for it, and 0 where there is none, which for Node is
 * also one that is no finite number */
const seconds = (msecs) => (Number.isFinite(msecs) && msecs > 0 ? Math.min(Math.ceil(msecs / 1000), 2 ** 30) : 0);

/* Before the last of a response goes to uWS: with it the timer ends, and what the client has not taken then is for uWS to
 * time */
function leaveTimeout(res) {
    if (res._timeout !== null) res._uws.setStall(seconds(res._timeout._idleTimeout));
}

/* What Node's server does with a connection that timed out: the request (while it is received), the
 * response and the server are told, and when none of them listens, the connection is closed */
function timedOut(res) {
    /* no write() refreshes the timer while uWS sends a file: how far it is tells whether something was sent */
    const stream = res._stream;
    if (stream !== null && stream.pending === FILE) {
        const before = stream.offset;
        stream.offset = res._uws.getWriteOffset();
        if (stream.offset !== before) {
            res._timeout.refresh();
            return;
        }
    }
    /* nor does what the parser of the body gets */
    const { req } = res;
    if (req !== undefined && req._parser !== null && !req.complete && req._parser.received !== req._parser.receivedBefore) {
        req._parser.receivedBefore = req._parser.received;
        res._timeout.refresh();
        return;
    }
    res._timeout = null;
    socketTimedOut(socketOf(res));
}

function socketTimedOut(socket) {
    const res = socket._response;
    const req = res?.req;
    const reqTimeout = req !== undefined && !req.complete && req.emit('timeout', socket);
    const resTimeout = res?.emit('timeout', socket);
    const serverTimeout = socket.server.emit('timeout', socket);
    if (!reqTimeout && !resTimeout && !serverTimeout) socket.destroy();
    socket.emit('timeout');
}

/* ---- the request ---- */

/* Node's rules for a header that comes more than once: these keep the first */
const SINGLE_HEADERS = new Set(['age', 'authorization', 'content-length', 'content-type', 'etag', 'expires', 'from', 'host',
    'if-modified-since', 'if-unmodified-since', 'last-modified', 'location', 'max-forwards', 'proxy-authorization', 'referer',
    'retry-after', 'server', 'user-agent']);

/* lowercase: false for names as uWS gives them, in lowercase already */

module.exports = {
    validateHeaderName,
    validateHeaderValue,
    addressOf,
    peerCertificate,
    trustsSocket,
    setIdleTimeout,
    seconds,
    socketOn,
    assignConnection,
    Socket,
};
