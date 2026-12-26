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

/* in Node the globals are accessors, which cost a call each time */
const process = require('process');
const { Buffer } = require('buffer');
const { AsyncResource, executionAsyncId } = require('async_hooks');
const { Readable, Stream } = require('stream');
const EventEmitter = require('events');
const statuses = require('./lib/statuses');
const { ownOnBun } = require('./lib/cached');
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

/* The one of the runtime, also where a program has put another in its place for require() */
let net;
const REQUEST_IP = Symbol.for('uWS.requestIP');

/* The client of a connection. Node asks the system for all of it at once, which knows it no more when the client has reset the
 * connection. uWS keeps the address from the start, so the port tells: null then, and the next read asks again, as in Node.
 * The client of a server that listens on a path has no address, now or later */
function peerOf(connection) {
    const text = connection.getRemoteAddressAsText(true);
    if (text === '') return {};
    const port = connection.getRemotePort();
    return port >= 0 && port <= 65535 ? addressOf(text, port) : null;
}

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
 * res of uWS. Allocate in Socket so Bun can store its 18 fields inline. Link the prototypes below as for
 * SocketEvents. */
class Socket {
    constructor(connection, server) {
        SocketEvents.call(this);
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
        if (this._peername === null && uws !== null) this._peername = isBun ? bunPeerOf(uws) : peerOf(uws);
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
        const isAddress = host !== undefined && host !== '::' && host !== '0.0.0.0' && (net ??= process.getBuiltinModule?.('net') ?? require('net')).isIP(host) !== 0;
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

    /* Node reports pending again once the handle is gone. */
    get pending() {
        return this._destroyed;
    }

    get closed() {
        return this._destroyed;
    }

    get readyState() {
        return this._destroyed ? 'closed' : this._ended ? 'readOnly' : 'open';
    }

    get readable() {
        return !this._destroyed;
    }

    get writable() {
        return !this._destroyed && !this._ended;
    }

    get errored() {
        return this._error ?? null;
    }

    /* HTTP writes go through the response that owns the connection. */
    get writableLength() {
        return this._response?.writableLength ?? 0;
    }

    get bufferSize() {
        return this._destroyed ? undefined : this.writableLength;
    }

    get writableNeedDrain() {
        /* On Bun the socket emits no 'drain' to wait for */
        return !isBun && (this._response?.writableNeedDrain ?? false);
    }

    get readableHighWaterMark() {
        return this._serving.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
    }

    get writableHighWaterMark() {
        return this._serving.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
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

    isPaused() {
        return this._paused;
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
             * As in Node, nothing is sent of what the handler has written just now, but by res.destroy() behind such answers.
             * uWS has no such response where an object made of it has ended it, see flushGathered() */
            const wroteNow = isCurrent(res) && res._stream !== null;
            try {
                if (uws === null) res._uws.close();
                else uws.close(wroteNow, byResponse);
            } catch {}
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

    /* As that of net.Socket: closes the connection once all is out that was written */
    destroySoon() {
        const res = this._response;
        if (isBun && res && res._ended) res._uws._closeSoon();
        /* a response that has not ended, of which uWS has a part yet that the client did not take */
        if (!res || res._ended || res._stream === null || !res._stream.waiting) return void this.end();
        this._ended = true;
        callbacksOf(res._stream).push(() => this.destroy());
    }

    /* (uWS closes in order, without a reset) */
    resetAndDestroy() {
        return this.destroy();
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

Object.setPrototypeOf(Socket.prototype, SocketEvents.prototype);
Object.setPrototypeOf(Socket, SocketEvents);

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

/* The same for upgrade.js, which takes the connection right away. One that is not there yet gets the prototype of Type at once:
 * when it is changed later, V8 of Node 22 gives each socket a hidden class of its own from the next property on, and no inline
 * cache holds for two of them */
function socketToUpgrade(connection, server, Type) {
    return connection?.[SOCKET] ?? Reflect.construct(server._ssl ? TLSSocket : Socket, [connection, server], Type);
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
        stream.offset = isBun ? res._uws.fileTaken() : res._uws.getWriteOffset();
        /* where Bun does not tell how far it is, it closes a connection that is silent itself */
        if (stream.offset !== before || stream.offset === undefined) {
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

/* On Bun a field that came more than once is one value, joined with ", ". The first of them ends where a whole value, as its
 * name has them, stands before a ", ": one alone has nothing behind it. User-Agent, From, Server and the other schemes of
 * Authorization can hold a ", " anywhere, and stay as Bun gives them. Bun refuses a second Host, and a second Content-Length
 * that is not the same */
const firstOf = (value) => new RegExp(`^(?:${value}|)(?=, )`, 'i');
const DATE_OR_NUMBER = firstOf('[a-z]{3,9}, [^,]* GMT|\\d+');
const URL_ALONE = firstOf('\\S+');
const CREDENTIALS = firstOf('(?:Basic|Bearer) [^\\s,]+');
const FIRSTS = new Map([
    ...['age', 'content-length', 'expires', 'if-modified-since', 'if-unmodified-since', 'last-modified', 'max-forwards', 'retry-after']
        .map((key) => [key, DATE_OR_NUMBER]),
    ['content-type', firstOf('[^\\s,;"]+(?:; *[^\\s,;"=]+=(?:"[^"]*"|[^\\s,;"]+))*')],
    ['etag', firstOf('(?:W/)?"[^"]*"')],
    ['location', URL_ALONE],
    ['referer', URL_ALONE],
    ['authorization', CREDENTIALS],
    ['proxy-authorization', CREDENTIALS],
]);
const singleValue = (key, value) => {
    if (typeof value !== 'string' || !value.includes(', ')) return value;
    return FIRSTS.get(key)?.exec(value)?.[0] ?? value;
};

/* The same for each field that is read alone. To look for the ", " takes longer than all else here, so not in the Content-Type
 * that the last request had too, nor in what is as short as most a Content-Length */
let loneType;
function valueAlone(key, value) {
    if (value === null) return undefined;
    if (value === loneType || (value.length < 4 && value.charCodeAt(0) !== 44 && value.charCodeAt(1) !== 44)) return value;
    if (key === 'content-type' && !value.includes(', ')) {
        loneType = ownOnBun(value);
        return value;
    }
    return singleValue(key, value);
}

/* lowercase: false for names as uWS gives them, in lowercase already */
function headersOf(rawHeaders, lowercase) {
    const headers = {};
    /* a program may have left a name without a value */
    for (let i = 0; i < rawHeaders.length - 1; i += 2) {
        const key = lowercase ? rawHeaders[i].toLowerCase() : rawHeaders[i];
        const value = rawHeaders[i + 1];
        /* "constructor" is found in every object, but is no string */
        const previous = headers[key];
        if (typeof previous === 'string') {
            if (!SINGLE_HEADERS.has(key)) headers[key] = previous + (key === 'cookie' ? '; ' : ', ') + value;
        } else if (key !== 'set-cookie') {
            headers[key] = isBun ? singleValue(key, value) : value;
        } else if (previous === undefined) {
            headers[key] = [value];
        } else {
            previous.push(value);
        }
    }
    return headers;
}

/* The same with all the values of a name in a list */
function distinctOf(raw) {
    const distinct = { __proto__: null };
    for (let i = 0; i < raw.length - 1; i += 2) {
        const key = raw[i].toLowerCase();
        if (distinct[key] === undefined) distinct[key] = [raw[i + 1]];
        else distinct[key].push(raw[i + 1]);
    }
    return distinct;
}

/* On Bun, its Headers of a request: they stay when the request has gone, and make a string of a field when it is asked
 * for. The list and the object of all fields take several times as long */
const bunHeaders = (req) => req._bunHeaders ?? keepBunHeaders(req);
/* of requests that take no more fields: the application has frozen them */
const headersOfFrozen = new WeakMap();

function keepBunHeaders(req) {
    const headers = headersOfFrozen.get(req) ?? req._uwsReq.getBunHeaders();
    if (Object.isExtensible(req)) req._bunHeaders = headers;
    else headersOfFrozen.set(req, headers);
    return headers;
}

/* Keeps the headers of a request while uWS has it, for whoever asks later: one string, which the object and the
 * list are made of when asked for; on Bun its Headers */
function keepHeaders(req) {
    if (isBun) bunHeaders(req);
    else if (req._joinedHeaders === null) req._joinedHeaders = req._uwsReq.getExpressHeaders?.() ?? req._uwsReq.getJoinedHeadersWithCapitals();
}

/* What the string of keepHeaders tells of the headers, in its second character: one begins with "if-", as those of a
 * conditional request do, or is Content-Length, Transfer-Encoding or Expect */
const CONDITIONAL = 0x80;
const WITH_BODY = 0x40;

const lookupGetter = Object.prototype.__lookupGetter__;

/* Whether req.headers need not be made where Express reads it: nobody has, so the headers are as they came. They count as
 * read from here on, see the accessor. With checksAccessor nor has anybody put another one in its place, on the request or on
 * a prototype: on Bun always, where all that reads a field asks here */
function skipHeaders(req, checksAccessor = isBun) {
    if (req._headers !== null || req._rawHeaders !== null || (checksAccessor && lookupGetter.call(req, 'headers') !== getHeaders)) return false;
    req._headersSkipped = true;
    return true;
}

/* The Content-Type, if any, and the length of the body of a request, which the addon tells with it */
function Declared(type, length) {
    this.type = type;
    this.length = length;
}

/* What the addon gives of a request whose headers say of its body no more than Content-Type, if any, and Content-Length,
 * see getDeclaredBody() in src/HttpRequestWrapper.h: req.headers need not be made for these. Null for others, and when
 * somebody has read the headers, or put others or an accessor in their place, on the request, a prototype or a Proxy */
function declaredBody(req) {
    const declared = req._declared;
    if (declared === undefined || (declared === null && (!isBun || req.method === 'GET')) || req._headers !== null || req._response.req !== req) return null;
    if ((req._rawHeaders !== null && !req._headersSkipped) || lookupGetter.call(req, 'headers') !== getHeaders) return null;
    req._headersSkipped = true;
    return isBun ? declaredToBun(bunHeaders(req)) : declared;
}

/* The same of Bun's Headers, which join what comes twice with a comma: that is no length. Not asked for GET, which has no body
 * nearly always: that would be one look more */
function declaredToBun(headers) {
    const length = headers.get('content-length');
    if (length === null || !/^\d{1,15}$/.test(length) || headers.has('transfer-encoding') || headers.has('content-encoding')) return null;
    const type = headers.get('content-type');
    /* (a type with a comma may be two) */
    return type && !type.includes(',') ? new Declared(type, Number(length)) : null;
}

const CONDITIONS = ['if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range'];

/* Whether a request has none of those headers, where that is known without req.headers. On Bun its Headers are asked, for
 * the fields that make a request conditional alone; they count as read there too, see closesConnection() */
function hasNo(req, headers) {
    if (isBun) return headers === CONDITIONAL && skipHeaders(req) && !CONDITIONS.some((name) => bunHeaders(req).has(name));
    if (!skipHeaders(req)) return false;
    keepHeaders(req);
    return req._joinedHeaders !== null && (req._joinedHeaders.charCodeAt(1) & headers) === 0;
}

/* One field, as req.headers has it, whose values are joined with ", ", or If-Modified-Since: while nobody read the headers
 * yet the addon looks for it, in the request while uWS has it, else in the string of keepHeaders, as reading them all takes
 * longer */
function requestField(req, name) {
    if (req._uwsReq === undefined || req._lowerHeaders !== null || !skipHeaders(req, true)) return req.headers[name];
    if (isBun) return valueAlone(name, bunHeaders(req).get(name));
    return keptField(req, name);
}

const keptField = (req, name) => (req._uwsReq !== null ? req._uwsReq.getField(name) : getField(name, req._joinedHeaders));

/* What one field of Bun's Headers is not as in req.headers: a list, joined with "; ", or what a plain object has without
 * any header */
const UNLIKE_HEADERS = new Set(['set-cookie', 'cookie', 'constructor', '__proto__']);

/* req.headers[name] on Bun, for req.get() and X-Forwarded-For: one of its Headers takes a twentieth of the time of the
 * object of all of them. Not used on Node, where that object, made once, takes less than the fields from the third on */
function bunField(req, name) {
    /* not for a request of node:http or a Proxy of one */
    if (UNLIKE_HEADERS.has(name) || req._response?.req !== req) return req.headers[name];
    try {
        return requestField(req, name);
    } catch {
        /* Headers throw for what is no name of a header */
        return req.headers[name];
    }
}

/* What req.fresh asks of a request: null when none of its fields begins with "if-", as the string of keepHeaders tells;
 * else the three fields that lib/fresh.js reads, for which the headers are not made */
function conditionsOf(req) {
    if (req._lowerHeaders !== null || !skipHeaders(req)) return req.headers;
    if (isBun) {
        const headers = bunHeaders(req);
        return { 'if-none-match': headers.get('if-none-match'), 'if-modified-since': singleValue('if-modified-since', headers.get('if-modified-since')), 'cache-control': headers.get('cache-control') };
    }
    keepHeaders(req);
    if ((req._joinedHeaders.charCodeAt(1) & CONDITIONAL) === 0) return null;
    /* most have one If-None-Match and nothing of the other two that counts, which one call tells, while uWS has the request */
    const noneMatch = req._uwsReq?.getLoneNoneMatch?.();
    if (noneMatch !== undefined) return { 'if-none-match': noneMatch };
    return {
        'if-none-match': keptField(req, 'if-none-match'),
        'if-modified-since': keptField(req, 'if-modified-since'),
        'cache-control': keptField(req, 'cache-control'),
    };
}

/* Whether a request has If-None-Match or If-Modified-Since, for who asks where Express does not read req.headers: they are
 * not made for it, nor count as read. The string of keepHeaders says whether any field begins with "if-". Under Bun they do
 * count, which says close where the headers were read (closesConnection) */
function hasValidators(req) {
    if (isBun && skipHeaders(req)) {
        const headers = bunHeaders(req);
        return headers.get('if-none-match') !== null || headers.get('if-modified-since') !== null;
    }
    if (isBun || req._headers !== null || req._rawHeaders !== null) {
        const headers = req.headers;
        return headers['if-none-match'] !== undefined || headers['if-modified-since'] !== undefined;
    }
    keepHeaders(req);
    if (req._lowerHeaders === null) {
        return (req._joinedHeaders.charCodeAt(1) & CONDITIONAL) !== 0
            && (keptField(req, 'if-none-match') !== undefined || keptField(req, 'if-modified-since') !== undefined);
    }
    const list = req._lowerHeaders;
    for (let i = 0; i < list.length - 1; i += 2) {
        if (list[i] === 'if-none-match' || list[i] === 'if-modified-since') return true;
    }
    return false;
}

/* Whether a request is new, as far as can be told without its socket, which on Bun is made for each request: its handler
 * runs, nobody has read it, and its response is open */
const isNew = (req) => req._uwsReq != null && req._socket === undefined && !req.complete && req._response._socket === null && !req._response._uwsDone;

/* [key, value, ...] in the order they came, keys in lowercase. Undefined of a request that an application made */
function lowerHeaders(req) {
    if (req._lowerHeaders !== null) return req._lowerHeaders;
    keepHeaders(req);
    if (!isBun) return req._lowerHeaders = getHeaderList(req._joinedHeaders, false);
    const list = [];
    bunHeaders(req).forEach((value, key) => list.push(key, value));
    return req._lowerHeaders = list;
}

/* The same with the keys as they came, of a request of uWS */
const rawHeadersOf = (uwsReq) => getHeaderList(uwsReq.getJoinedHeadersWithCapitals(), true);

/* The headers of a request that has no list of them yet, made by the addon: of the request while uWS has it, else of the
 * string of keepHeaders. Undefined for the few whose names need a look (one that comes twice). Bun's Headers have each
 * name once, but for Set-Cookie */
function keptHeaders(req) {
    if (req._lowerHeaders !== null) return undefined;
    if (isBun) {
        /* takes half the time of forEach(). Set-Cookie is a list in it as well */
        const headers = bunHeaders(req).toJSON();
        if (Object.hasOwn(headers, '__proto__')) delete headers.__proto__;
        for (const key of FIRSTS.keys()) if (headers[key] !== undefined) headers[key] = singleValue(key, headers[key]);
        return headers;
    }
    keepHeaders(req);
    return req._uwsReq ? req._uwsReq.getHeadersObject() : getHeadersObject(req._joinedHeaders);
}

/* What of rawHeaders makes the headers: as in Node, with what a program changed in it, but not what it appended. Null
 * while nobody asked for it */
const givenHeaders = (req) => req._rawHeaders?.slice(0, req._rawCount) ?? null;

/* Ask uWS once whether this is HTTP/1.0, at the latest just before it releases the request */
function isAncient(req) {
    return req._ancient ??= req._uwsReq.isAncient();
}

function IncomingMessage() {}
IncomingMessage.prototype = Object.create(Readable.prototype, { constructor: { value: IncomingMessage, writable: true, configurable: true } });

const readableGetter = Object.getOwnPropertyDescriptor(Readable.prototype, 'readable');
const readableAborted = Object.getOwnPropertyDescriptor(Readable.prototype, 'readableAborted');

/* What an accessor stores when it is set, or keeps once it made it: an own property in its place */
function ownProperty(target, name, value) {
    Object.defineProperty(target, name, { value, writable: true, configurable: true });
}

Object.defineProperties(IncomingMessage.prototype, {
    /* The state of the Readable is made the first time a method of Readable asks for it */
    _readableState: {
        configurable: true,
        get() {
            startReadable(this);
            return this._readableState;
        },
        set(value) {
            ownProperty(this, '_readableState', value);
        },
    },
    /* Of a request that was never read: until its response is out, when Node's server reads it to its end.
     * A body taken whole was read */
    readable: {
        configurable: true,
        get() {
            if (this._taken !== NOT_TAKEN) return this._reader !== null;
            if (this._streaming) return readableGetter.get.call(this);
            /* (a parked body is dropped a little later: until then its stream has it) */
            if (this._parkedLate) return true;
            const res = this._response;
            return !res._finished && !res._aborted;
        },
        set(value) {
            readableGetter.set.call(this, value);
        },
    },
    /* What pino-http asks of every request: a stream that was not made yet is none that was aborted unless its client left
     * before anyone looked, see startReadable() */
    readableAborted: {
        configurable: true,
        get() {
            if (!this._streaming && !this.aborted) return false;
            return readableAborted.get.call(this);
        },
    },
    headers: {
        configurable: true,
        enumerable: true,
        get() {
            if (this._headers == null) {
                /* as in Node, of rawHeaders if that was handed out before, which may have been changed */
                this._headers = this._rawHeaders === null || this._headersSkipped ? keptHeaders(this) ?? headersOf(lowerHeaders(this), false)
                    : headersOf(givenHeaders(this), true);
            }
            return this._headers;
        },
        set(value) {
            this._headers = value;
        },
    },
    headersDistinct: {
        configurable: true,
        get() {
            ownProperty(this, 'headersDistinct', distinctOf(givenHeaders(this) ?? lowerHeaders(this)));
            return this.headersDistinct;
        },
        set(value) {
            ownProperty(this, 'headersDistinct', value);
        },
    },
    rawHeaders: {
        configurable: true,
        enumerable: true,
        get() {
            if (this._rawHeaders === null) {
                if (isBun) {
                    this._rawHeaders = lowerHeaders(this).slice();
                } else {
                    keepHeaders(this);
                    this._rawHeaders = getHeaderList(this._joinedHeaders, true);
                }
                /* a request that an application made has none */
                this._rawCount = this._rawHeaders?.length;
            }
            return this._rawHeaders;
        },
        set(value) {
            this._rawHeaders = value;
        },
    },
    /* The fields behind a chunked body, from its end on. As in Node, trailers that somebody had sooner get them then, see
     * onBody(), and a trailersDistinct does not */
    trailers: {
        configurable: true,
        enumerable: true,
        get() {
            return this._trailers ??= headersOf(this.rawTrailers, true);
        },
        set(value) {
            this._trailers = value;
        },
    },
    trailersDistinct: {
        configurable: true,
        get() {
            ownProperty(this, 'trailersDistinct', distinctOf(this.rawTrailers));
            return this.trailersDistinct;
        },
        set(value) {
            ownProperty(this, 'trailersDistinct', value);
        },
    },
    rawTrailers: {
        configurable: true,
        enumerable: true,
        get() {
            ownProperty(this, 'rawTrailers', []);
            return this.rawTrailers;
        },
        set(value) {
            ownProperty(this, 'rawTrailers', value);
        },
    },
    socket: {
        configurable: true,
        enumerable: true,
        get() {
            return this._socket === undefined ? socketOf(this._response) : this._socket;
        },
        set(value) {
            this._socket = value;
        },
    },
    connection: {
        configurable: true,
        get() {
            return this.socket;
        },
        set(value) {
            this.socket = value;
        },
    },
    client: {
        configurable: true,
        enumerable: true,
        get() {
            return this.socket;
        },
        set(value) {
            Object.defineProperty(this, 'client', { value, writable: true, enumerable: true, configurable: true });
        },
    },
    httpVersion: {
        configurable: true,
        enumerable: true,
        get() {
            return isAncient(this) ? '1.0' : '1.1';
        },
        set(value) {
            Object.defineProperty(this, 'httpVersion', { value, writable: true, enumerable: true, configurable: true });
        },
    },
    httpVersionMinor: {
        configurable: true,
        enumerable: true,
        get() {
            return isAncient(this) ? 0 : 1;
        },
        set(value) {
            Object.defineProperty(this, 'httpVersionMinor', { value, writable: true, enumerable: true, configurable: true });
        },
    },
});
const getHeaders = lookupGetter.call(IncomingMessage.prototype, 'headers');

IncomingMessage.prototype.httpVersionMajor = 1;
IncomingMessage.prototype._trailers = null;
/* what rawHeaders gave or was set to */
IncomingMessage.prototype._rawHeaders = null;
/* of the response Node's client receives: null on a request */
IncomingMessage.prototype.statusCode = null;
IncomingMessage.prototype.statusMessage = null;
/* set on each request: in front of the accessor of Bun's IncomingMessage, which the constructor would call */
IncomingMessage.prototype.aborted = false;
/* the bytes of the body received, for socket.bytesRead */
IncomingMessage.prototype._received = 0;
/* pauses and resumes the body: what uWS's req.onData() gave, which the end of the response leaves valid, or
 * under Bun uWS's res, which it does not */
IncomingMessage.prototype._bodyFlow = null;
/* what its events run in where uWS causes them, see inScope() */
IncomingMessage.prototype._scope = null;
/* the reader of a request that looks like a stream, and is none yet, see _awaitBody() */
IncomingMessage.prototype._awaited = null;
/* Node's streams know the request of a server by these two: what gives up reading one, as a for await that is left, takes
 * its socket from it, so that the response still goes out */
IncomingMessage.prototype._consuming = false;
IncomingMessage.prototype._dumped = false;

/* Whether this is an object made of a request (Object.create(req), a Proxy), not the request that uWS has */
const isDerived = (req) => req._response !== undefined && req._response.req !== req;

/* The request that has the state, which an object made of it has by its prototype */
function originOf(req) {
    while (!Object.hasOwn(req, '_response')) req = Object.getPrototypeOf(req);
    return req;
}

/* A listener of 'timeout' (connect-timeout's, req.setTimeout()) is no reader: the state of the Readable, which its on()
 * asks for whatever the event, is not made for it */
IncomingMessage.prototype.on = function on(name, listener) {
    /* (a parked body: the stream is made first, with the listeners of a Readable in their places, as it would have been) */
    if (this._streaming !== true && (isDerived(this) || (this._streaming === false && (hasParked(this) || this._reader !== null)))) startReadable(this);
    /* (under Bun a body never comes with its head) */
    if (!isBun && listenUnmade(this, name, listener)) return this;
    const { on: add } = name === 'timeout' && !this._streaming ? Stream.prototype : Object.getPrototypeOf(IncomingMessage.prototype);
    return add.call(this, name, listener);
};
IncomingMessage.prototype.addListener = IncomingMessage.prototype.on;

/* what gets the body instead of the stream, see _feed() */
IncomingMessage.prototype._parser = null;
/* the parts of a body that nobody had asked for when the handler returned, while there is no stream; the body once it is
 * whole, see park() */
IncomingMessage.prototype._parkedParts = null;
IncomingMessage.prototype._parkedLength = 0;
IncomingMessage.prototype._parkedBody = null;
IncomingMessage.prototype._parkedTaken = false;
/* who took the body and waits for it, see _takeBody() */
IncomingMessage.prototype._reader = null;
/* a parked body whose response finished in this tick, see finished() */
IncomingMessage.prototype._parkedLate = false;

function startReadable(req) {
    if (isDerived(req)) req = originOf(req);
    req._streaming = true;
    if (req._awaited !== null) {
        startAwaited(req);
        return;
    }
    /* (a body that came with its head has flowed by when the handler is over, but for its end: see endTaken()) */
    const reader = req.aborted || (req._uwsReq === null && !req._parkedTaken) ? null : req._reader;
    if (reader !== null) giveBack(req, req._parkedTaken ? reader.body : null);
    /* only its end is to come: what reads it has another, see _read(), and so has who ends the response, see finished() */
    if (req._taken !== NOT_TAKEN || req._response._ended) req._scope = new AsyncResource('uWS.HttpRequest');
    /* (the constructor forgets the domain that the request was added to) */
    const { domain } = req;
    Readable.call(req);
    if (domain) req.domain = domain;
    const state = req._readableState;
    /* as Node's request, for which a part that came is no reason to read on: only what is read counts as read, see dump().
     * Not one whose body was taken, but for one that was parked: that is whole, and nothing is read on for it */
    if (!isBun && (req._taken === NOT_TAKEN || req._parkedTaken) && !req._consuming) state.readingMore = true;
    if (req._parkedParts !== null || req._parkedBody !== null) unpark(req);
    /* the client left before anyone looked: who asks now whether it is over is told so */
    if (req.aborted) {
        state.destroyed = state.closed = state.closeEmitted = true;
        state.errored = nodeError(Error, 'ECONNRESET', 'aborted');
    }
    if (req._taken !== NOT_TAKEN) {
        endTaken(req);
    } else if (req._parkedLate) {
        /* as the stream made when the response finished would be by now, see finished() */
        req._parkedLate = false;
        dump(req);
    } else if (req._response._finished) {
        /* made after the response: Node's server read the request to its end then (dump()), unread */
        if (req.complete) {
            endDumped(req._readableState);
            /* (a parked body flowed by, see dropParked()) */
            if (req._parkedLength !== 0) req._readableState.flowing = req._readableState.dataEmitted = true;
        } else {
            req.resume();
        }
    } else if (req.complete && !req._bodyStarted) {
        /* the body ended before anyone read it */
        req.push(null);
    }
    if (reader !== null) reader.read(req, reader.body.length);
}

/* Undoes _takeBody() for somebody else who looks at the request before the body would have come: both get it from a stream */
function giveBack(req, parked) {
    req._reader = null;
    req._taken = NOT_TAKEN;
    req._bodyStarted = false;
    req._received = 0;
    req._parkedTaken = false;
    req._parkedBody = parked;
    if (parked === null) req.complete = false;
}

/* What uWS calls has the AsyncLocalStorage of no request: there what the stream of a request emits has that of who
 * reads it, or ended the response */
function inScope(req, fn, ...args) {
    return req._scope === null ? fn(...args) : req._scope.runInAsyncScope(fn, undefined, ...args);
}

/* The state of a stream that ended and closed with no one listening */
function endDumped(state) {
    state.ended = true;
    state.endEmitted = true;
    state.destroyed = true;
    state.closed = true;
    state.closeEmitted = true;
}

/* A body is taken whole by _takeBody, else it is read as a stream */
const NOT_TAKEN = 0;
/* taken, and the reader is not done with it yet: as a stream that is emitting "end" */
const TAKEN = 1;
/* taken, and the reader is done with it: as a stream that ended and was destroyed and closed */
const TAKEN_DONE = 2;
/* the same until its "close", which comes in a tick of its own */
const TAKEN_CLOSING = 3;
/* destroyed, and not closed yet: for a tick more where _destroy() takes one */
const TAKEN_DESTROYED = 4;

/* _streaming is true with a stream, false without, and this for a request that only looks like one, see _awaitBody() */
const UNMADE = 'unmade';

/* The state of a stream that body-parser read to its end, for a request whose body it took whole */
function endTaken(req) {
    const state = req._readableState;
    /* what its "data" listener left; one that was awaited began to flow long ago, see isPlain() */
    state.flowing = true;
    /* (a resume() that the application put there is for the end of the response to call, see dump(): here only if that was before) */
    if (req._consuming || !req._response._finished || (!req._bodyStarted && !req._parkedTaken)) resume.call(req);
    else req.resume();
    /* (a chunked one may be empty) */
    state.dataEmitted = req._bodyStarted;
    /* its end is still to come, see deliverTaken() */
    if (req._reader !== null && !req.aborted) return;
    /* the body came by onData, so the stream was read once before it ended; a parked one was there before, and of one of
     * length 0 nothing is read */
    if (!req._parkedTaken && (req._bodyStarted || req._consuming)) state.sync = false;
    state.ended = true;
    state.endEmitted = true;
    if (req._taken !== TAKEN) {
        state.destroyed = true;
        state.closed = req._taken !== TAKEN_DESTROYED;
        state.closeEmitted = req._taken === TAKEN_DONE;
    }
}

/* The listeners of a stream that body-parser read: the ones Readable makes room for (close, error, data,
 * end, readable) and its "aborted" after them, all removed. With them in place, listeners added later are
 * listed in the order they would have been */
const readableEvents = Reflect.ownKeys(new Readable()._events ?? {});
const kShapeMode = Object.getOwnPropertySymbols(new Readable()).find((symbol) => symbol.description === 'shapeMode');
const takenEvents = readableEvents.join() === 'close,error,data,end,readable'
    ? () => ({ close: undefined, error: undefined, data: undefined, end: undefined, readable: undefined, aborted: undefined })
    : () => {
        const events = {};
        for (const key of readableEvents) events[key] = undefined;
        events.aborted = undefined;
        return events;
    };

/* What uWS calls when it would have given a taken body, one for each that waits for that: used again, as the function made for each
 * request would be a good part of what a small body leaves for the collector. One that is not called, since the client left,
 * goes with its request */
class Arrival {
    constructor() {
        this.req = null;
        this.body = null;
        this.reader = null;
        this.next = null;
        this.tell = () => tellArrival(this);
        this.deliver = () => deliverArrival(this);
    }
}
let arrivals = null;

/* called once the ticks and microtasks the handler left have run; "end" came in a tick after that */
function tellArrival(arrival) {
    const { req, body } = arrival;
    const { _reader: reader } = req;
    if (reader === null) {
        giveArrival(arrival);
        onBody(req, body, true);
        return;
    }
    req._reader = null;
    arrival.reader = reader;
    process.nextTick(arrival.deliver);
}

function deliverArrival(arrival) {
    const { req, reader } = arrival;
    giveArrival(arrival);
    deliverTaken(req, reader);
}

function giveArrival(arrival) {
    arrival.req = arrival.body = arrival.reader = null;
    arrival.next = arrivals;
    arrivals = arrival;
}

/* Takes the whole body for a reader that reads it to its end at once, as body-parser does, while the uWS
 * handler runs: when all of it came with the head, it is `length` long, the response is open and nothing
 * has read the request or ever listened to it, returns it as a Buffer, for _giveTo(), which has to follow; else returns
 * undefined, and nothing changed. From then on the request counts as read: without a stream there are no events to emit, and
 * one made later is made as that one ended */
IncomingMessage.prototype._takeWhole = function _takeWhole(length) {
    const uwsReq = this._uwsReq;
    const res = this._response;
    if (isDerived(this)) return undefined;
    if (this._parkedBody !== null) return takeParked(this, length);
    /* (an empty one ends as a stream does, without onData; under Bun a body never comes with its head) */
    if (isBun || length === 0 || uwsReq === null || res._uwsDone || this._streaming || this.complete || this._events !== undefined) return undefined;
    const arrival = arrivals ?? new Arrival();
    let body;
    if (length < Buffer.poolSize >>> 1) {
        /* from the pool, as raw-body's Buffer.concat() allocates the body: cheaper than an ArrayBuffer of
         * its own. Of one that turns out not to be all here, a piece of the pool goes unused */
        body = uwsReq.takeBody(length, Buffer.allocUnsafe(length), arrival.tell);
    } else {
        const whole = uwsReq.takeBody(length, undefined, arrival.tell);
        if (whole !== undefined) body = Buffer.from(whole);
    }
    if (body === undefined) return undefined;
    arrivals = arrival.next;
    arrival.req = this;
    arrival.body = body;
    this.complete = true;
    countAsRead(this);
    return body;
};

function countAsRead(req) {
    req._taken = TAKEN;
    req._bodyStarted = true;
    req._events = takenEvents();
    if (kShapeMode !== undefined) req[kShapeMode] = true;
}

/* The reader of the body that _takeWhole() returned, which it has as its `body`: its deliver(body) is called where "end" would have
 * come. When somebody else looks before the body would flow, its read(req, length) is called instead, to read the stream that
 * the request is then */
IncomingMessage.prototype._giveTo = function _giveTo(reader) {
    this._reader = reader;
    if (this._parkedTaken) process.nextTick(deliverParked, this, reader);
};

/* Both, for a reader of two functions: deliver(body, a, b) and read(req, length, a, b). Returns whether there was a body */
IncomingMessage.prototype._takeBody = function _takeBody(length, deliver, a, b, read) {
    const body = this._takeWhole(length);
    if (body === undefined) return false;
    this._giveTo({ body, deliver: (whole) => deliver(whole, a, b), read: (req, size) => read(req, size, a, b) });
    return true;
};

const isDestroyReplaced = (req) => req.destroy !== destroy || req._destroy !== _destroy;

/* "end" of a taken body, after which autoDestroy destroys a stream made while the reader had the body, and calls what the
 * reader put in the place of destroy() */
function deliverTaken(req, reader) {
    reader.deliver(reader.body);
    if (!req._streaming && isDestroyReplaced(req)) {
        req.destroy();
        return;
    }
    req._taken = TAKEN_DONE;
    if (!req._streaming) return;
    if (req._readableState.ended) inScope(req, () => req.destroy());
    else req.push(null);
}

/* The reader of a body that is still to come, as _awaitBody() got it, and the listeners of the request as it left them */
function Awaited(length, scope, add, deliver, onData, onEnd, onAborted, onClose, limit) {
    this.length = length;
    this.limit = limit;
    this.scope = scope;
    this.add = add;
    this.deliver = deliver;
    this.onData = onData;
    this.onEnd = onEnd;
    this.onAborted = onAborted;
    this.onClose = onClose;
    this.events = { close: onClose, error: onEnd, data: onData, end: onEnd, readable: undefined, aborted: onAborted };
    /* where uWS collects the body: what it does that with, and what takes the parts instead, see receive() */
    this.collector = null;
    this.onPart = null;
}
/* whether one of length 0 flows, see readableEmpty(): set on those alone */
Awaited.prototype.resumed = false;
Awaited.prototype.isListened = false;
Awaited.prototype.flows = true;

/* The same where the readers are listeners of the application, see listenUnmade() */
function Listened(length) {
    this.length = length;
    this.scope = null;
    this.events = null;
    /* whether one of them is for "data", which asks for the body */
    this.flows = false;
}
Listened.prototype.isListened = true;
Listened.prototype.collector = null;

const { on: onOfStream } = Object.getPrototypeOf(IncomingMessage.prototype);

/* Whether the streams had Node's own methods when this was loaded, by a word of each: a tool may have wrapped them before, and
 * is to see the calls that a request without a stream does not make */
const isUnwrapped = isBun || [['on', 'readableListening'], ['push', 'readableAddChunk'], ['read', 'howMuchToRead'], ['resume', 'kFlowing'], ['emit', 'kErrorMonitor'],
    ['destroy', '_readableState'], ['removeListener', 'updateReadableListening']]
    .every(([name, word]) => Function.prototype.toString.call(Readable.prototype[name]).includes(word));

/* What a handler that wants the body listens to: with others the stream is made */
const isBodyEvent = (name) => name === 'data' || name === 'end' || name === 'error' || name === 'close' || name === 'aborted';

/* on() of a handler for a body that may have come whole with its head: the request gets the listeners and no stream, as in
 * _awaitBody(). They are called when and where the stream would call them, and who looks at the request, the listeners too, gets
 * the stream as it would be by then. Returns false, with nothing changed, where that is not known to come to the same */
function listenUnmade(req, name, listener) {
    let awaited = req._awaited;
    if (!isUnwrapped || !isBodyEvent(name) || typeof listener !== 'function' || (awaited !== null && !awaited.isListened)) return false;
    /* (a tool that has put its own on() on the streams since is to see the listener) */
    if (Object.getPrototypeOf(IncomingMessage.prototype).on !== onOfStream) return false;
    if (awaited === null) {
        const res = req._response;
        if (req._streaming || req._uwsReq === null || !isCopyable(req._declared) || req.complete || req._events !== undefined ||
            req._taken !== NOT_TAKEN || res._ended || res._uwsDone || !isPlain(req)) return false;
        /* (which a stream belongs to from when it is made) */
        if (process.domain) return false;
        req._awaited = awaited = new Listened(req._declared.length);
        req._streaming = UNMADE;
        /* (as the constructor of the stream: _events stays the same object when the last listener goes) */
        if (kShapeMode !== undefined) req[kShapeMode] = true;
    }
    Stream.prototype.on.call(req, name, listener);
    awaited.events = req._events;
    if (name === 'data' && !awaited.flows) {
        awaited.flows = true;
        process.nextTick(resumeAwaited, req);
    }
    return true;
}

/* For a reader as that of _takeBody(), of a body that is not all here: one that listens to "data", "end" and "error" (onEnd),
 * "aborted" and "close" from now on and to the end. To make a stream of the request, which emits and is destroyed, costs a
 * good part of what all the rest of a small request does. So while nobody but this reader looks there is none: the request has
 * the listeners, add() gets the parts, and deliver() is called where "end" would have come. The first who does look gets the
 * stream as it would be by then, see startAwaited(), and from there it goes on as any other. Returns false, with nothing
 * changed, where that is not known to come to the same. With null as the length (of a chunked body) the stream is made for the
 * part that goes over limit */
IncomingMessage.prototype._awaitBody = function _awaitBody(length, scope, add, deliver, onData, onEnd, onAborted, onClose, limit) {
    if ((length === 0 && !isUnwrapped) || this._response._uwsDone || this._streaming || this.complete || this._events !== undefined || isDerived(this) || !isPlain(this)) return false;
    /* (one that is whole, and of another length, or too long already: the stream tells) */
    if (this._parkedBody !== null || (length === null && this._parkedLength > limit)) return false;
    const awaited = new Awaited(length, scope, add, deliver, onData, onEnd, onAborted, onClose, limit);
    this._awaited = awaited;
    /* what came while it was parked, see park() */
    const parts = this._parkedParts;
    if (parts !== null) {
        this._parkedParts = null;
        for (const part of parts) addPart(this, part);
    }
    this._streaming = UNMADE;
    this._events = awaited.events;
    this._eventsCount = 5;
    if (kShapeMode !== undefined) this[kShapeMode] = true;
    process.nextTick(resumeAwaited, this);
    return true;
};

const { emit, push, read, resume, destroy, removeListener, listenerCount } = Readable.prototype;
/* (the layer's own on(), see above: that of Readable for every event but a 'timeout' of a request that is no stream) */
const { on } = IncomingMessage.prototype;

/* Whether the methods that the stream of a request calls are its own: a tool may have put others in their place, on the
 * request or on a prototype, to see what is read */
const isPlain = (req) => req.on === on && req.emit === emit && req.push === push && req.read === read && req.resume === resume &&
    req.destroy === destroy && req.removeListener === removeListener && req.listenerCount === listenerCount &&
    req._read === _read && req._destroy === _destroy;

/* Whether the reader still is the only one */
function isAlone(req) {
    const awaited = req._awaited;
    const events = req._events;
    if (awaited.isListened) return events === awaited.events && isPlain(req);
    return events === awaited.events && req._eventsCount === 5 && events.data === awaited.onData && events.end === awaited.onEnd &&
        events.error === awaited.onEnd && events.aborted === awaited.onAborted && events.close === awaited.onClose && isPlain(req);
}

/* The other methods that change the listeners look at the state, which makes the stream: also of a parked body that a parser
 * took, as dump() takes the listeners of "data" off it once the response is out */
for (const name of ['prependListener', 'removeAllListeners']) {
    IncomingMessage.prototype[name] = function (...args) {
        if (this._streaming === UNMADE || (this._streaming === false && (hasParked(this) || this._reader !== null || this._parkedTaken || isDerived(this)))) {
            startReadable(this);
        }
        const result = Object.getPrototypeOf(IncomingMessage.prototype)[name].apply(this, args);
        /* a stream emits what the listener waits for: as on() of Readable, which has none of these, makes it behind the listener */
        if (name === 'prependListener' && args[0] !== 'timeout' && this._streaming === false) startReadable(this);
        return result;
    };
}

/* The tick in which a stream starts to flow, as the listener for "data" asked for: with one, as resume_() of Node does it */
function resumeAwaited(req) {
    if (req._awaited !== null && isAlone(req)) {
        if (req._awaited.length === 0 && req.complete) {
            req._awaited.resumed = true;
            process.nextTick(endInTick, req);
        } else {
            if (req._awaited.isListened) req._scope = req._awaited.scope = new AsyncResource('uWS.HttpRequest');
            req._consuming = true;
        }
        return;
    }
    const state = req._readableState;
    if (!state.reading) req.read(0);
    state.resumeScheduled = false;
    req.emit('resume');
    while (state.flowing && req.read() !== null);
    if (state.flowing && !state.reading) req.read(0);
}

const noop = () => {};

/* Makes the stream that the reader would have had all along, for who else wants one */
function startAwaited(req) {
    takeParts(req);
    const awaited = req._awaited;
    req._awaited = null;
    /* on another object: here it would call and emit what the reader has behind it */
    const stream = new Readable({ read: noop });
    const state = stream._readableState;
    if (awaited.flows) {
        state.flowing = true;
        stream.on('data', noop);
    }
    if (awaited.length === 0 && req.complete) {
        /* its end is on its way, see readableEmpty(): in the tick it is to flow in, or that after it */
        state.resumeScheduled = state.emittedReadable = !awaited.resumed;
        state.needReadable = false;
        state.ended = true;
        req._readableState = state;
        return;
    }
    if (req._consuming) {
        stream.read(0);
        state.dataEmitted = req._bodyStarted;
        req._scope = awaited.scope;
    } else {
        state.resumeScheduled = awaited.flows;
        if (!isBun) state.readingMore = true;
    }
    req._readableState = state;
    if (awaited.isListened) {
        /* a listener for "data" looks, or somebody before the tick of the "end", see endInTick() */
        if (req._bodyStarted) state.reading = false;
        if (req.complete) {
            state.needReadable = false;
            state.ended = true;
            /* until the tick after the part, which is that of the "end" here */
            state.readingMore = true;
        }
    } else if (req.complete) {
        req.push(null);
    }
}

/* The end of a body of length 0 comes when the handler returns, before the stream would flow: that would tell of it in a tick
 * from then on ("readable") and, once it flows, in another ("end"). These are the two, which do what it would for who has
 * looked since, and nothing before the "end" of the one reader */
function readableEmpty(req) {
    if (req._awaited !== null && isAlone(req)) return;
    const state = req._readableState;
    if (!state.destroyed && !state.errored) {
        req.emit('readable');
        state.emittedReadable = false;
    }
    while (state.flowing && req.read() !== null);
}

/* Whether the end of an empty body needs no stream (a tool that has put its own push() on the request since sees the end) */
function staysUnmade(req) {
    if (req._awaited.length === 0 && isAlone(req)) return true;
    startReadable(req);
    return false;
}

function endInTick(req) {
    if (req._awaited !== null && isAlone(req)) {
        endAwaited(req);
        return;
    }
    const state = req._readableState;
    state.readingMore = false;
    if (state.errored || state.closeEmitted || state.endEmitted || state.length !== 0) return;
    state.endEmitted = true;
    req.emit('end');
    req.destroy();
}

/* Has uWS give the body in parts from now on, where it collected it: the reader gets what there is */
function takeParts(req) {
    const awaited = req._awaited;
    const { collector } = awaited;
    if (collector === null) return;
    awaited.collector = null;
    const part = collector.take();
    if (part !== undefined && part.byteLength !== 0) addPart(req, Buffer.from(part));
    collector.onData(awaited.onPart);
}

function addPart(req, part) {
    req._received += part.length;
    req._bodyStarted = true;
    req._awaited.add(part);
}

/* "end" for the one reader, after which the stream of any other request is destroyed, see autoDestroy */
function endAwaited(req) {
    const awaited = req._awaited;
    if (awaited === null) return;
    if (!isAlone(req)) {
        startReadable(req);
        return;
    }
    req._awaited = null;
    req._taken = TAKEN;
    if (awaited.isListened) {
        req.emit('end');
    } else {
        const { events } = awaited;
        events.close = events.error = events.data = events.end = events.aborted = undefined;
        req._eventsCount = 0;
        awaited.deliver();
    }
    if (req._streaming !== UNMADE || !isPlain(req)) {
        req.destroy();
    } else {
        req._taken = finishesFirst(req._response) ? TAKEN_DESTROYED : TAKEN_CLOSING;
        process.nextTick(closeAwaited, req);
    }
}

function closeAwaited(req) {
    const state = req._streaming === UNMADE ? null : req._readableState;
    if (req._taken === TAKEN_DESTROYED) {
        req._taken = TAKEN_CLOSING;
        if (state !== null) state.closed = true;
        process.nextTick(closeAwaited, req);
        return;
    }
    req._taken = TAKEN_DONE;
    if (state !== null) state.closeEmitted = true;
    req.emit('close');
}

/* What is still to come of the body goes from the socket to a parser of the addon (through FormReader in
 * lib/multipart-reader.js), past the stream, which ends when that has it all. Not from a call of onBody. Returns false, and
 * nothing changed, when all of it has come, or somebody reads the stream beside the one pipe() of the parser's */
IncomingMessage.prototype._feed = function _feed(parser) {
    if (isDerived(this) || this._bodyFlow === null || this.complete || this.destroyed || this._parkedParts !== null || this.readableLength !== 0) return false;
    if (this.listenerCount('data') !== 1 || this.listenerCount('readable') !== 0) return false;
    readOn(this);
    this._parser = parser;
    return parser.read(this._bodyFlow, () => onBody(this, NO_BYTES, true), () => cutOff(this));
};

/* The rest of a body does not come. That is for aborted() to tell, unless the response is out: then only who reads the
 * request has to know */
function cutOff(req) {
    if (req._response._uwsDone && req._consuming && !req.destroyed) req.destroy(nodeError(Error, 'ECONNRESET', 'aborted'));
}

IncomingMessage.prototype._read = _read;
function _read() {
    const req = isDerived(this) ? originOf(this) : this;
    /* someone reads: Node's server leaves the rest of the body to them when the response is out */
    if (!req._consuming) {
        if (!req.complete) req._scope = new AsyncResource('uWS.HttpRequest');
        req._readableState.readingMore = false;
        req._consuming = true;
    }
    readOn(req);
}

/* uWS reads the body on, which onBody paused, unless the socket is paused: until the response is out */
function readOn(req) {
    if (req._paused) {
        req._paused = false;
        const res = req._response;
        if (res._uwsDone ? !isBun : res._socket === null || !res._socket._paused) req._bodyFlow.resume();
    }
}

/* As Node's: a request that did not end is aborted, and the connection closed */
IncomingMessage.prototype._destroy = _destroy;
function _destroy(err, callback) {
    /* (one whose body was taken has it all, though its end is still to come) */
    if (this._reader === null && (!this.readableEnded || !this.complete)) {
        this.aborted = true;
        this.emit('aborted');
        const socket = this.socket;
        if (socket === null) {
            /* what end() held back for the rest of the body goes out, as with the end of the connection */
            if (this._response._heldEnd) endHeld(this._response);
        } else if (!socket.destroyed) {
            socket.destroy(err);
        }
    }
    if (err == null && !this.aborted && !finishesFirst(this._response)) {
        callback();
    } else {
        /* as in Node, an error is only passed on to listeners there are */
        process.nextTick(() => callback(this.listenerCount('error') === 0 ? null : err));
    }
}

IncomingMessage.prototype.setTimeout = function setTimeout(msecs, callback) {
    if (callback) this.on('timeout', callback);
    this.socket.setTimeout(msecs);
    return this;
};

/* req.signal of Node 24 and later: aborted when the client goes away before the response is out */
function requestSignal() {
    const controller = new AbortController();
    const res = this._response;
    if (res._aborted) controller.abort();
    else if (!res._finished) res.once('close', () => !res._finished && controller.abort());
    ownProperty(this, 'signal', controller.signal);
    return controller.signal;
}

/* How much of a body may wait to be read where it cannot be held back: under Bun, once the response is out. A body
 * read too slowly then ends as if the client had gone */
const MAX_UNPAUSED_BODY = 16 * 1024 * 1024;

/* uWS gives the body to onBody, from when its handler returns. Also when the response is out: its req takes the
 * handler then, where its res is of no use any more. Before Node 24 it runs in what enterWith() left in the handler,
 * as the parser of Node does (AsyncResource.bind() would do that for 25 times the price) */
function receive(req, uwsReq) {
    const scope = BEFORE_NODE_24 ? new AsyncResource('uWS.HttpRequest') : null;
    const onPart = (chunk, isLast, trailers) => {
        if (scope === null) onBody(req, chunk, isLast, trailers);
        else scope.runInAsyncScope(onBody, undefined, req, chunk, isLast, trailers);
    };
    if (!isBun && receiveWhole(req, uwsReq, onPart)) return;
    req._bodyFlow = (isBun ? req._response._uws : uwsReq).onData(onPart);
    /* (Bun reads no further once the response is out) */
    if (isBun) req._bodyFlow._lost = () => cutOff(req);
}

/* Whether something other than onData() gives the body to onPart. Not under Bun, and apart from receive() for it: what that
 * compiles for every body stays small */
function receiveWhole(req, uwsReq, onPart) {
    const awaited = req._awaited;
    if (awaited === null) return (req._response._timeout === null && park(req, uwsReq, onPart)) || copyWhole(req, uwsReq, onPart);
    if (awaited.isListened) {
        if (awaited.flows && copyWhole(req, uwsReq, onPart)) return true;
        startReadable(req);
        return false;
    }
    /* uWS collects it, and runs this once for all of its parts; but for a timer, which wants to know of each */
    if (awaited.length === null || req._response._timeout !== null) return false;
    const collector = uwsReq.collectBody(awaited.length, () => {
        const body = takeWhole(collector, awaited.length);
        awaited.collector = null;
        onPart(body, true);
    });
    if (collector === undefined) return false;
    awaited.collector = req._bodyFlow = collector;
    awaited.onPart = onPart;
    return true;
}

/* The most of a body that nobody has asked for that is kept without a stream: what a stream would hold before it pauses */
const DEFAULT_HIGH_WATER_MARK = Stream.getDefaultHighWaterMark?.(false) ?? 16 * 1024;

/* A body that nobody asked for while the handler ran is kept, without a stream, up to this much: a middleware that calls next()
 * in a later turn (express-session, a database) puts body-parser before a body that came, or comes, all the same. Who asks
 * for the stream gets it as it would be by then, see unpark(); _takeBody() takes it whole and _awaitBody() what is to come.
 * Returns false, with nothing changed, where that is not known to come to the same */
function park(req, uwsReq, onPart) {
    if (req._streaming !== false || req._events !== undefined || req._taken !== NOT_TAKEN || !isPlain(req)) return false;
    req._parkedParts = [];
    if (copyWhole(req, uwsReq, (body, isLast) => parkedPart(req, onPart, body, isLast, undefined))) return true;
    req._bodyFlow = uwsReq.onData((chunk, isLast, trailers) => parkedPart(req, onPart, chunk, isLast, trailers));
    return true;
}

const isCopyable = (declared) => declared != null && declared.length !== 0 && declared.length <= DEFAULT_HIGH_WATER_MARK && !declared.type?.startsWith('multipart/');

/* For a body that came with its head, whose length the addon gave: copied once now, instead of an ArrayBuffer for the part and
 * a copy of that. onPart gets it only when uWS would give it. A form is left to _feed(), which wants the rest from uWS */
function copyWhole(req, uwsReq, onPart) {
    const declared = req._declared;
    if (!isCopyable(declared)) return false;
    const length = declared.length;
    const give = () => onPart(body, true);
    let body;
    if (length < Buffer.poolSize >>> 1) {
        body = uwsReq.takeBody(length, Buffer.allocUnsafe(length), give);
    } else {
        /* (no large Buffer for one that turns out not to be all here, see _takeBody()) */
        const whole = uwsReq.takeBody(length, undefined, give);
        if (whole !== undefined) body = Buffer.from(whole);
    }
    return body !== undefined;
}

/* Whether the body has parts that a stream made now would have had already */
const hasParked = (req) => (req._parkedParts !== null && req._parkedParts.length !== 0) || req._parkedBody !== null;

/* A part of a parked body from uWS: kept, unless there is a reader now, see onBody() */
function parkedPart(req, onPart, chunk, isLast, trailers) {
    const parts = req._parkedParts;
    if (parts === null) {
        onPart(chunk, isLast, trailers);
        return;
    }
    givenPart = chunk;
    if (req._response._timeout !== null) req._response._timeout.refresh();
    /* (a tool that put its own methods on the request since sees the parts come, as it would have) */
    if (trailers !== undefined || !isPlain(req) || req._parkedLength + chunk.byteLength > DEFAULT_HIGH_WATER_MARK || req._response._ended || req._response._uwsDone) {
        /* as if there had been no parking: a stream if parts came, else none yet */
        if (parts.length !== 0) startReadable(req);
        else req._parkedParts = null;
        onPart(chunk, isLast, trailers);
        return;
    }
    if (chunk.byteLength !== 0) {
        parts.push(chunk instanceof ArrayBuffer ? Buffer.from(new Uint8Array(chunk)) : chunk);
        req._parkedLength += chunk.byteLength;
    }
    if (isLast) {
        req._parkedParts = null;
        if (parts.length !== 0) req._parkedBody = parts.length === 1 ? parts[0] : Buffer.concat(parts, req._parkedLength);
        req.complete = true;
        readOn(req);
        if (req._response._heldEnd) endHeld(req._response);
    }
}

/* The stream of a request whose body was parked, made just now: with what came of it, as it came, and the rest by onBody */
function unpark(req) {
    const parts = req._parkedParts;
    const body = req._parkedBody;
    req._parkedParts = null;
    req._parkedBody = null;
    if (body !== null) {
        /* (as Node drops what nobody read once the response is out, see startReadable()) */
        if ((req._response._finished && !req._parkedLate) || req.aborted) return;
        outside.runInAsyncScope(pushParked, undefined, req, body, true);
        /* the tick after the part is long over, as in pushParts() */
        if (isBun) req._readableState.readingMore = false;
        return;
    }
    /* (also of a client that has left: they are in the buffer that nobody reads any more) */
    if (parts !== null && parts.length !== 0) outside.runInAsyncScope(pushParts, undefined, req, parts);
}

/* The parts as they came, each pushed when it did, and what the stream did in the tick after that (maybeReadMore() of Node) */
function pushParts(req, parts) {
    for (const part of parts) pushParked(req, part, false);
    if (!isBun) return;
    const state = req._readableState;
    while (!state.reading && !state.ended && (state.length < state.highWaterMark || (state.flowing && state.length === 0))) {
        const length = state.length;
        read.call(req, 0);
        if (length === state.length) break;
    }
    state.readingMore = false;
}

const pushOwn = (req, part) => push.call(req, part);

/* Whether the end of a stream that nobody observes has a tick for its "readable" (before Node 26). Tried when first
 * needed: few applications get there, and making the first stream of a process takes long */
let eofTick = null;
function hasEofTick() {
    if (eofTick === null) {
        const stream = new Readable({ read: noop });
        push.call(stream, null);
        eofTick = stream._readableState.emittedReadable;
    }
    return eofTick;
}

/* where uWS calls in, which is where the parts came: in no AsyncLocalStorage of a request */
const outside = new AsyncResource('uWS.HttpRequest');

/* A part pushed as onBody() pushed it when it came, before whoever looks now could have put another push() there */
function pushParked(req, part, isLast) {
    const isFirst = req._received === 0;
    req._received += part.length;
    req._bodyStarted = true;
    const takesMore = isFirst ? inScope(req, pushOwn, req, part) : push.call(req, part);
    if (isLast) {
        if (!hasEofTick()) {
            push.call(req, null);
            return;
        }
        /* its end, and at once what the tick after it did when it came: "readable" to nobody, see onEofChunk() of Node */
        const state = req._readableState;
        state.sync = false;
        push.call(req, null);
        state.sync = true;
        return;
    }
    if (!takesMore && !req.aborted && !req.complete && !req._paused && !req._response._heldEnd) {
        req._paused = true;
        req._bodyFlow.pause();
    }
}

/* _takeWhole() of a body that was parked, and came whole */
function takeParked(req, length) {
    const body = req._parkedBody;
    if (req._streaming || req._events !== undefined || req._response._uwsDone || body.length !== length || !isPlain(req)) return undefined;
    req._parkedBody = null;
    req._parkedTaken = true;
    req._received = length;
    countAsRead(req);
    return body;
}

/* "end" of a parked body taken whole: its "close" comes later, as that of a stream read to its end, see endAwaited() */
function deliverParked(req, reader) {
    if (req._reader === null) return;
    req._reader = null;
    reader.deliver(reader.body);
    if (req._streaming) {
        req._taken = TAKEN_DONE;
        inScope(req, () => req.destroy());
    } else if (isDestroyReplaced(req)) {
        req.destroy();
    } else {
        req._taken = finishesFirst(req._response) ? TAKEN_DESTROYED : TAKEN_CLOSING;
        process.nextTick(closeAwaited, req);
    }
}

/* All of a body that uWS collected, a small one into the pool as in _takeBody(). It is shorter than length where the
 * application has changed the header */
function takeWhole(collector, length) {
    if (length >= Buffer.poolSize >>> 1) return Buffer.from(collector.take());
    const body = Buffer.allocUnsafe(length);
    const taken = collector.take(body);
    return taken === length ? body : body.subarray(0, taken);
}

const pushPart = (req, part) => req.push(part);
const emitPart = (req, part) => req.emit('data', part);

/* The whole body for the listeners of listenUnmade(), and its end, as onBody() pushes them */
function giveListened(req, body) {
    req._received = body.length;
    req._bodyStarted = true;
    inScope(req, emitPart, req, body);
    const isUnmade = req._awaited !== null && isAlone(req);
    if (!isUnmade && req._awaited !== null) startReadable(req);
    req.complete = true;
    if (isUnmade) {
        process.nextTick(endInTick, req);
    } else {
        /* as push() does after the part, see maybeReadMore() of Node */
        const state = req._readableState;
        if (!state.readingMore && !state.reading) {
            state.readingMore = true;
            process.nextTick(() => {
                state.readingMore = false;
            });
        }
        if (!req.destroyed) req.push(null);
    }
    if (req._response._heldEnd) endHeld(req._response);
}

/* A body parser that refused a request still waits for its end. A resumed stream with nobody reading
 * discards each part. Avoid copying it into the read queue, checking for a new reader on every part. */
const draining = new WeakSet();

function discardPart(req) {
    if (!draining.has(req) || !req._consuming || !isPlain(req) || req._events?.data || req._events?.readable) return false;
    const state = req._readableState;
    if (!state.flowing || state.length || state.decoder || state.destroyed || state.ended) return false;
    state.dataEmitted = true;
    return true;
}

function pushBody(req, chunk, isFirst) {
    /* a view is copied into the pool of Buffer: an ArrayBuffer for every byte a client sends is dear */
    const part = chunk instanceof ArrayBuffer ? Buffer.from(new Uint8Array(chunk)) : chunk;
    /* who reads the body has its own AsyncLocalStorage in Node for what came with the head */
    return isFirst ? inScope(req, pushPart, req, part) : req.push(part);
}

/* A part of the body from uWS, and with the last one the trailer fields, if any came. An ArrayBuffer is gone when this
 * returns, so it is copied */
function onBody(req, chunk, isLast, trailers) {
    givenPart = chunk;
    const res = req._response;
    if (res._timeout !== null) res._timeout.refresh();
    if (!isBun && req._awaited !== null && req._awaited.isListened) {
        if (req._consuming && !res._ended && !res._uwsDone && !res._heldEnd && isAlone(req)) {
            giveListened(req, chunk);
            return;
        }
        startReadable(req);
    }
    if (req._awaited !== null) {
        const received = req._received + chunk.byteLength;
        const { length, limit } = req._awaited;
        /* (of an empty one the end may come before the stream would flow, under Bun) */
        const isExpected = length === null ? received <= limit && (received !== 0 || req._consuming) : isLast ? received === length : received <= length;
        if (isExpected && trailers === undefined && !res._heldEnd && isAlone(req)) {
            if (chunk.byteLength !== 0) addPart(req, chunk instanceof ArrayBuffer ? Buffer.from(new Uint8Array(chunk)) : chunk);
            if (isLast) {
                req.complete = true;
                process.nextTick(endAwaited, req);
            }
            return;
        }
        /* A chunk crossing the limit is counted, never retained by the sole reader. */
        if (length === null && received > limit && req._consuming && !res._heldEnd && trailers === undefined && isAlone(req)) {
            req._received = received;
            req._bodyStarted = true;
            req._awaited.add(null, chunk.byteLength);
            chunk = null;
        } else {
            startReadable(req);
        }
    }
    const late = res._ended || res._uwsDone;
    /* as in Node, what arrives after the response is dropped when nobody reads the body */
    if (chunk !== null && chunk.byteLength !== 0 && !(late && (req.readableFlowing === null || req.destroyed))) {
        const isFirst = req._received === 0;
        req._received += chunk.byteLength;
        req._bodyStarted = true;
        if (!discardPart(req) && !pushBody(req, chunk, isFirst) && !isLast) {
            if (isBun && res._uwsDone) {
                if (req.readableLength > MAX_UNPAUSED_BODY) req.destroy(nodeError(Error, 'ECONNRESET', 'aborted'));
            } else if (!req._paused && !res._heldEnd) {
                req._paused = true;
                req._bodyFlow.pause();
            }
        }
    }
    if (isLast) {
        req.complete = true;
        if (trailers !== undefined) {
            req.rawTrailers = trailers;
            if (req._trailers !== null) Object.assign(req._trailers, headersOf(trailers, true));
        }
        /* as in Node, the connection is read once the body is whole: else no one would see the client leave */
        readOn(req);
        if ((req._streaming || req._bodyStarted) && !req.destroyed) req.push(null);
        if (res._heldEnd) endHeld(res);
    }
}

/* A request whose headers say it has a body */
function hasBody(req) {
    if (isBun) {
        const length = bunHeaders(req).get('content-length');
        return (length !== null && length !== '0') || bunHeaders(req).has('transfer-encoding');
    }
    if (req._joinedHeaders !== null && (req._joinedHeaders.charCodeAt(1) & WITH_BODY) === 0) return false;
    if (req._declared) return req._declared.length !== 0;
    const rawHeaders = lowerHeaders(req);
    for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        if ((key === 'content-length' && rawHeaders[i + 1] !== '0') || key === 'transfer-encoding') return true;
    }
    return false;
}

/* ---- the header fields of a response ---- */

/* The names the layer looks for among them, a bit for each in _fieldNames, and one for a name that is an index of an
 * array: an object lists such a property first, and so Node writes the field */
const CONTENT_LENGTH = 1;
const TRANSFER_ENCODING = 2;
const TRAILER = 4;
const CONNECTION = 8;
const KEEP_ALIVE = 16;
const DATE = 32;
const INDEX = 64;
/* not a name: two of the fields are still in _tag, see respondTagged() */
const TAGGED = 128;
const ETAG = 256;
const CONTENT_TYPE = 512;
const LAST_MODIFIED = 1024;
/* nor this: the Content-Length is still to be made, see endCounted() */
const COUNTED = 2048;
const NAME_BITS = new Map([['content-length', CONTENT_LENGTH], ['transfer-encoding', TRANSFER_ENCODING], ['trailer', TRAILER],
    ['connection', CONNECTION], ['keep-alive', KEEP_ALIVE], ['date', DATE], ['etag', ETAG],
    ['content-type', CONTENT_TYPE], ['last-modified', LAST_MODIFIED]]);
const isIndex = (key) => String(key >>> 0) === key && key !== '4294967295';

/* As the name of a property, which V8 keeps once and in one piece: two of them are compared by their address */
const asKey = (text) => Object.keys({ [text]: 0 })[0];

/* A name, its key, how its line begins in a head, and the last text that was valid for it */
class HeaderName {
    constructor(name) {
        this.name = name;
        this.key = asKey(name.toLowerCase());
        this.start = asKey(`${name}: `);
        this.bit = NAME_BITS.get(this.key) ?? (isIndex(this.key) ? INDEX : 0);
        this.value = null;
    }
}

/* The names known to be valid: an application sets the same few on every response, which then are neither checked nor
 * lower-cased again. Bounded, for an application that makes up names */
const NAMES = new Map();
const NAMES_MAX = 256;

/* What is known of any name, for a lookup: a valid one is kept, since the same few are asked for on every request, set
 * or not (res.send() asks for ETag and Transfer-Encoding, finalhandler removes Content-Encoding, req.get() the fields
 * of a request) */
function nameOf(name) {
    let known = NAMES.get(name);
    if (known === undefined) {
        const own = ownOnBun(name);
        known = new HeaderName(own);
        /* Using a slice as a property key on V8 releases its backing string. */
        if (NAMES.size < NAMES_MAX && TOKEN.test(own)) NAMES.set(isBun ? own : asKey(own), known);
    }
    return known;
}

/* The same of a name to set, which throws if it is not valid */
function validName(name) {
    const known = NAMES.get(name);
    if (known !== undefined) return known;
    validateHeaderName(name);
    return nameOf(name);
}

const keyOf = (name) => nameOf(name).key;

/* The value of a field in a list when each response has its own, and that of a step which took a field away */
const OWN = Symbol('own');
const REMOVED = Symbol('removed');

/* What a list becomes with a value of a name, or without the name */
class Step {
    constructor(name) {
        this.name = name;
        /* the last one: a value, OWN for all of them from then on, or REMOVED */
        this.value = REMOVED;
        this.list = null;
        /* once there was a second value, the lists by their value: routes that send different ones take turns */
        this.lists = null;
    }
}

const NO_STEP = new Step(undefined);

/* see beginEra() */
let era = 0;

/* The fields of a response, a list from the last one set to the first, behind which is an empty one. A list never changes:
 * each response begins with the empty one of its application, and a field that is set or removed makes another list. As
 * nearly all responses set the same fields in the same order, each list keeps the last step from it: a response that takes
 * that step again has compared two strings where there were a check of the value and two stores, and in the end the lines
 * of the head are there already. A value of a name that has had more than a few (a date, the id of a request), or that
 * is no text (a list), is not in the list but in _ownValues of the response: so the steps behind it are the same */
class Fields {
    constructor(before = null, known = null, value, slot = 0, added = false) {
        this.before = before;
        this.known = known;
        this.value = value;
        /* For OWN, the index in _ownValues. For a fixed value, the total length of the lines it replaced or was added to. */
        this.slot = slot;
        /* one more value of the field before it, which has the same name: a line behind its line. Who asks for the field gets
         * a list of them all, which then takes their place, see valueOf() */
        this.added = added;
        /* Number of places the fields up to this one take in _ownValues. */
        this.slots = 0;
        /* the list that ends with the last field that is OWN, and the lines of those behind it in a head whose body uWS
         * frames: without Content-Length and Transfer-Encoding */
        this.own = null;
        this.lines = '';
        /* whether those that are not OWN are ASCII */
        this.isAscii = before === null || (before.isAscii && (value === OWN || isAscii(String(value))));
        this.uses = 0;
        this.step = NO_STEP;
        /* once there was another, the steps from this list by their name, and the era they are of, see beginEra() */
        this.steps = null;
        this.era = era;
        /* the lists that res.send() makes of this one for a text and for bytes, see typeBody() */
        this.typedText = null;
        this.typedBytes = null;
        if (before === null) return;
        if (value === OWN) {
            this.slots = Math.max(before.slots, slot + 1);
            this.own = this;
        } else {
            this.slots = before.slots;
            this.own = before.own;
            this.lines = known.bit & (CONTENT_LENGTH | TRANSFER_ENCODING) ? before.lines : before.lines + linesOf(known, value);
        }
    }
}

/* A field in a head: a line, or one for each value of a list */
function linesOf(known, value) {
    if (!Array.isArray(value)) return `${known.start}${value}\r\n`;
    let lines = '';
    for (let i = 0; i < value.length; i++) lines += `${known.start}${value[i]}\r\n`;
    return lines;
}

/* The list that ends with the field of a key, null when there is none */
function fieldOf(fields, key) {
    for (let at = fields; at.before !== null; at = at.before) if (at.known.key === key) return at;
    return null;
}

const valueIn = (res, field) => (field.value === OWN ? res._ownValues[field.slot] : field.value);

/* The list with what follows `at` behind another list */
function moveOnto(fields, at, onto) {
    const following = [];
    for (let each = fields; each !== at; each = each.before) following.push(each);
    let list = onto;
    while (following.length !== 0) {
        const { known, value, slot, added } = following.pop();
        list = new Fields(list, known, value, slot, added);
    }
    return list;
}

/* The response to set a field of: the one that had the first. An object made of a response (Object.create(res)) that has one
 * shares its fields, and has its own if it is the first, as with node:http */
const ownerOf = (res) => res._owner ??= res;

/* The list before a field, of which `at` is the last value */
function listBefore(at) {
    while (at.added) at = at.before;
    return at.before;
}

/* Whether a value may outlive its response, in a list or as the last valid one of its name: a cookie is for one client and
 * hardly comes twice, and what is long takes memory */
const SHARED_VALUE_MAX = 8192;
function isShared(known, value) {
    /* (0 is left out: it equals -0) */
    if (typeof value === 'number') return value !== 0 && known.key !== 'set-cookie';
    return typeof value === 'string' && known.key !== 'set-cookie' && value.length <= SHARED_VALUE_MAX;
}

/* A field takes the place of the one of its key, else it goes behind the others. With added, it is one more value of the
 * last field; the name of that step is the HeaderName, as the name itself is that of the step which sets the field */
function setField(response, known, value, added = false) {
    const res = ownerOf(response);
    const fields = res._fields;
    const name = added ? known : known.name;
    const step = stepOf(fields, name);
    let list = step === null ? null : listOf(step, value);
    if (list === null) {
        const at = added ? fields : fieldOf(fields, known.key);
        if (at !== null && !added && !at.added && at.known === known && (at.value === OWN || at.value === value)) {
            if (at.value === OWN) res._ownValues[at.slot] = value;
            return;
        }
        /* A sequence of overwrites or additions would otherwise keep every value in the steps of the list.
         * Once the old lines alone exceed 16 KiB, keep the next value on the response, and what is added to it. */
        const replaced = at === null || at.value === OWN ? 0 : at.slot + at.known.start.length + String(at.value).length + 2;
        const isOwn = !isShared(known, value) || replaced > 16384 || (added && at.value === OWN)
            || (step !== null && step.value !== REMOVED && !hasRoom(step, value)) || !hasRoomForLong(value);
        const isLast = at === null || added;
        const field = new Fields(isLast ? fields : listBefore(at), known, isOwn ? OWN : ownOnBun(value), isOwn ? fields.slots : replaced, added);
        list = isLast ? field : moveOnto(fields, at, field);
        keepStep(fields, name, field.value, list);
    }
    if (fields.step.value === OWN) {
        setOwn(res, list, known, value);
    } else {
        res._fields = list;
        res._fieldNames |= known.bit;
    }
}

/* A value that only this response has */
function setOwn(res, list, known, value) {
    const { slots } = res._fields;
    if (slots === 0) res._ownValues = [value];
    else res._ownValues[slots] = value;
    res._fields = list;
    res._fieldNames |= known.bit;
}

const ADDED_MAX = 64;

/* What res.append() and res.cookie() do with a text: the first value of a name, or one more of the last field. False where that
 * takes more: another field came between, there is a list, a name that Express or uWS treat apart, or very many values, each of
 * which would leave a step behind. isValid: value was checked */
function addValue(response, name, value, isValid) {
    const fields = response._fields;
    const added = fields.known?.name === name;
    const known = added ? fields.known : NAMES.get(name);
    if (known === undefined || known.bit !== 0 || fields.slots > ADDED_MAX || response._headerSent) return false;
    if (added) {
        const previous = valueIn(response, fields);
        if (typeof previous !== 'string' || previous === '') return false;
    } else if (fieldOf(fields, known.key) !== null) {
        return false;
    }
    if (!isValid && (fields.step.name !== (added ? known : name) || fields.step.value !== value)) validateHeaderValue(name, value);
    setField(response, known, value, added);
    return true;
}

/* The same with a list of texts, one after the other: all of them or none */
function addValues(response, name, list) {
    if (list.length < 2 || response._fields.slots + list.length > ADDED_MAX) return false;
    for (const value of list) if (typeof value !== 'string' || value === '' || INVALID_HEADER_CHAR.test(value)) return false;
    if (!addValue(response, name, list[0], true)) return false;
    for (let i = 1; i < list.length; i++) addValue(response, name, list[i], true);
    return true;
}

function removeField(response, known) {
    const fields = response._fields;
    if (stepOf(fields, known.name)?.value !== REMOVED) {
        const at = fieldOf(fields, known.key);
        if (at === null) return;
        keepStep(fields, known.name, REMOVED, moveOnto(fields, at, listBefore(at)));
    }
    const res = ownerOf(response);
    res._fields = fields.step.list;
    /* there may be another index */
    res._fieldNames &= ~known.bit | INDEX;
}

/* Routes that set different fields take turns, so a list keeps the step for each name. An application that sets them in
 * ever new orders would keep lists that nobody comes back to: after so many steps all begin anew, see beginEra() */
const MORE_STEPS_MAX = 512;
let moreSteps = 0;

/* The step of a name, which then is the last one of the list; null when there is none */
function stepOf(fields, name) {
    if (fields.step.name === name) return fields.step;
    if (fields.era !== era) {
        fields.era = era;
        fields.steps = null;
    }
    const step = fields.steps?.get(name);
    if (step === undefined) return null;
    return fields.step = step;
}

/* The values of a step that are kept: as many of one name, no longer than this, and as many of all lists. One more, and
 * those of the step are dropped: they are different ones each time, and OWN */
const VALUES_MAX = 8;
const KEPT_VALUE_MAX = 256;
const MORE_VALUES_MAX = 128;
let moreValues = 0;

const hasRoom = (step, value) => typeof value === 'string' && value.length <= KEPT_VALUE_MAX && typeof step.value === 'string'
    && (step.lists === null || step.lists.size < VALUES_MAX) && moreValues < MORE_VALUES_MAX;

/* The first value of a step may be longer, but there is a step behind each value that is kept: so many characters of such
 * for all lists */
const LONG_VALUES_MAX = 128 * 1024;
let longValues = 0;

function hasRoomForLong(value) {
    if (typeof value !== 'string' || value.length <= KEPT_VALUE_MAX) return true;
    if (longValues + value.length > LONG_VALUES_MAX) return false;
    longValues += value.length;
    return true;
}

/* The list that a value makes, null when it is not known yet */
function listOf(step, value) {
    if (step.value === OWN || step.value === value) return step.list;
    const list = step.lists?.get(value);
    if (list === undefined) return null;
    step.value = value;
    return step.list = list;
}

/* What was kept so far is dropped, by each list when it is next asked, and counted from zero. Only to stop keeping would
 * make the routes that take turns from one list build all their lists anew with each request, for good */
function beginEra(fields) {
    era++;
    moreSteps = moreValues = longValues = heads = 0;
    fields.era = era;
    fields.steps = null;
}

function keepStep(fields, name, value, list) {
    let { step } = fields;
    if (step.name !== name) {
        const isAnother = step !== NO_STEP;
        step = fields.step = new Step(name);
        if (moreSteps === MORE_STEPS_MAX) beginEra(fields);
        if ((isAnother || fields.steps !== null) && list.before === fields) {
            if (isAnother) moreSteps++;
            (fields.steps ??= new Map()).set(name, step);
        }
    } else if (value === OWN || value === REMOVED) {
        if (step.lists !== null) moreValues -= step.lists.size - 1;
        step.lists = null;
    } else if (step.value !== REMOVED) {
        moreValues++;
        (step.lists ??= new Map([[step.value, step.list]])).set(value, list);
    }
    step.value = value;
    step.list = list;
}

/* Whether the header methods of a response are those of here, for all responses too: nobody sees then what is done without them */
const hasPlainHeaders = (res) => res.getHeader === ownGetHeader && res.setHeader === ownSetHeader;

/* What res.send() does to the Content-Type for a text or for bytes, which type() does with the methods of the response: what
 * comes of a list is the same each time, so the list keeps it, as `kept`. Not where the type is a value of the response, in
 * _ownValues */
function typeBody(res, type, kept) {
    const fields = res._fields;
    if (fields[kept] !== null && !res._headerSent) {
        ownerOf(res)._fields = fields[kept];
        res._owner._fieldNames |= CONTENT_TYPE;
        return;
    }
    const before = fieldOf(fields, 'content-type');
    type(res);
    if ((before === null || before.value !== OWN) && fieldOf(res._fields, 'content-type').value !== OWN) fields[kept] = res._fields;
}

/* Puts a list in the place of the values up to `at`, which is an added one. Returns the field it is in, the last one with
 * that name */
function joinValues(res, at) {
    const values = [];
    const before = listBefore(at);
    for (let each = at; each !== before; each = each.before) values.unshift(valueIn(res, each));
    setField(res, at.known, values);
    return fieldOf(res._fields, at.known.key);
}

/* The fields of a response in the order they go out, as lists that end with each */
function listed(res) {
    const list = [];
    for (let at = fieldsOf(res); at.before !== null; at = at.before) {
        if (at.added) at = joinValues(res, at);
        list.push(at);
    }
    list.reverse();
    return res._fieldNames & INDEX ? Object.values(Object.fromEntries(list.map((field) => [field.known.key, field]))) : list;
}

/* The fields of a response, with the two that uWS made as it sent the body, see respondTagged() */
function fieldsOf(res) {
    if (res._fieldNames & COUNTED) {
        ownerOf(res)._fieldNames &= ~COUNTED;
        setField(res, nameOf('Content-Length'), String(typeof res._endChunk === 'string' ? Buffer.byteLength(res._endChunk) : res._endChunk));
    }
    if (res._fieldNames & TAGGED) {
        const owner = ownerOf(res);
        const tag = typeof owner._tag === 'number' ? etag(owner._endChunk, owner._tag !== STRONG_TAG, owner._tag === FAST_TAG) : owner._tag;
        owner._fieldNames &= ~TAGGED;
        /* the length of the body is in front in the tag, in hexadecimal */
        if (owner._fieldNames & CONTENT_LENGTH) setField(res, nameOf('Content-Length'), String(parseInt(tag.slice(tag.indexOf('"') + 1), 16)));
        setField(res, nameOf('ETag'), tag);
    }
    return res._fields;
}

function valueOf(res, key) {
    const field = fieldOf(fieldsOf(res), key);
    if (field === null) return undefined;
    return valueIn(res, field.added ? joinValues(res, field) : field);
}

/* ---- the response ---- */

/* A Stream, as Node's OutgoingMessage is, not a Writable */
function ServerResponse() {}
ServerResponse.prototype = Object.create(Stream.prototype, { constructor: { value: ServerResponse, writable: true, configurable: true } });

/* Stream's eventNames() of Node 26 goes through _events, which a request and a response get with their first listener */
const namesOfStream = Stream.prototype.eventNames;
IncomingMessage.prototype.eventNames = ServerResponse.prototype.eventNames = function eventNames() {
    return this._events === undefined ? [] : namesOfStream.call(this);
};

const STATUS_LINES = Object.create(null);

/* The status of the head: once writeHead() has made it, what is set later does not go out, as with Node */
const headCode = (res) => (res._head ?? res).statusCode;
const headMessage = (res) => (res._head ?? res).statusMessage;

function statusLine(res) {
    const code = headCode(res);
    const message = headMessage(res);
    const usual = statuses.message[code] || 'unknown';
    if (message === undefined || message === usual) return STATUS_LINES[code] ??= `${code} ${usual}`;
    const line = `${code} ${message}`;
    /* writeHead checked the message, but either may have been set since */
    if (INVALID_HEADER_CHAR.test(line)) {
        throw nodeError(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in statusMessage');
    }
    return line;
}

/* The same as uWS takes it, which writes the usual one by itself */
const givenStatus = (res) => {
    const message = headMessage(res);
    return headCode(res) === 200 && (message === undefined || message === 'OK') ? undefined : statusLine(res);
};

/* The fields of the application as the header lines of uws.respond() and uws.writeHead(), which write
 * them as Latin-1, as Node does (UTF-8 where Node does, see _utf8Head). framed: uWS frames the body, with its Content-Length or in chunks, so
 * the application's Content-Length and Transfer-Encoding stay out; with no body to frame they go as it
 * set them, as Node writes them. An application's Date goes instead of uWS's, and none goes when
 * sendDate is off; its Connection goes instead of uWS's Connection and Keep-Alive, and its Keep-Alive instead of
 * the latter. One string crosses to the addon faster than an array of names and values */
function headerLines(res, uws, framed) {
    const names = res._fieldNames;
    if (!res.sendDate || names & DATE) uws.omitDate();
    const apart = framed ? CONNECTION | KEEP_ALIVE | INDEX : CONNECTION | KEEP_ALIVE | INDEX | CONTENT_LENGTH | TRANSFER_ENCODING;
    if (!(names & apart)) return keptLines(res);
    let lines = '';
    for (const field of listed(res)) {
        const { known } = field;
        if (framed && known.bit & (CONTENT_LENGTH | TRANSFER_ENCODING)) continue;
        if (known.bit & (CONNECTION | KEEP_ALIVE)) lines += ownConnection(res, uws, known.bit);
        lines += linesOf(known, valueIn(res, field));
    }
    return lines;
}

/* The same when none of them is told to uWS apart: its lists have the lines already, but for those of its own values */
function keptLines(res) {
    let fields = res._fields;
    let lines = inOnePiece(fields);
    while (fields.own !== null) {
        const { own } = fields;
        fields = own.before;
        if (!(own.known.bit & (CONTENT_LENGTH | TRANSFER_ENCODING))) lines = linesOf(own.known, valueIn(res, own)) + lines;
        lines = inOnePiece(fields) + lines;
    }
    return lines;
}

/* The lines of a list that responses come to again and again are made one string, which V8 would put together from the
 * parts each time */
const KEPT_USES = 8;

function inOnePiece(fields) {
    if (fields.uses < KEPT_USES && ++fields.uses === KEPT_USES) fields.lines = Buffer.from(fields.lines, 'latin1').toString('latin1');
    return fields.lines;
}

/* Under Bun a list that responses come to again and again has a head for respondWithFields(), cheaper than lines, which
 * src/bun.js would have to take apart: its fields, each with the value the list has, or where that is the response's own with
 * its place in _ownValues. A count until then, and null where there is none. Bun keeps a Response or more for each, so not
 * for ever more lists */
Fields.prototype.head = 0;
const HEADS_MAX = 128;
let heads = 0;

function headOfFields(list) {
    if (heads === HEADS_MAX) return null;
    heads++;
    const fields = [];
    for (let at = list; at.before !== null; at = at.before) {
        const { known, value, slot } = at;
        if (known.bit & (CONTENT_LENGTH | TRANSFER_ENCODING)) continue;
        const isAdded = at.added || known.key === 'set-cookie';
        fields.unshift(value === OWN ? { name: known.name, value: undefined, slot, isAdded } : { name: known.name, value: String(value), slot: -1, isAdded });
    }
    return {
        fields,
        own: fields.filter(({ slot }) => slot !== -1),
        /* of src/bun.js */
        lines: undefined,
    };
}

/* That of a response, or null where its lines are needed: it closes the connection, has a field that uWS is told apart, a
 * list of values, or in UTF-8 other characters than ASCII */
function keptHead(res) {
    const fields = res._fields;
    if (typeof fields.head === 'number' && ++fields.head === KEPT_USES) fields.head = headOfFields(fields);
    const { head } = fields;
    if (head === null || typeof head === 'number' || !res.sendDate || res._fieldNames & (CONNECTION | KEEP_ALIVE | DATE | INDEX) || closesConnection(res)) return null;
    const isUtf8 = res._utf8Head === true;
    if (isUtf8 && !fields.isAscii) return null;
    for (let i = 0; i < head.own.length; i++) {
        const value = res._ownValues[head.own[i].slot];
        if (typeof value === 'number') continue;
        if (typeof value !== 'string' || (isUtf8 && !isAscii(value))) return null;
    }
    return head;
}

/* The application's Connection goes instead of uWS's Connection and Keep-Alive, its Keep-Alive instead of the latter
 * alone: then the former is the line this returns */
function ownConnection(res, uws, bit) {
    uws.omitKeepAlive();
    return bit === KEEP_ALIVE && !(res._fieldNames & CONNECTION) && !closesAsAsked(res) ? 'Connection: keep-alive\r\n' : '';
}

/* The head of a body that follows in parts, or chunked. When the response closes the connection uWS
 * closes it once the body is out, whatever ends it, and says Connection: close if the application did
 * not set Connection */
function writeHead(res, uws) {
    const [status, lines, closes] = headOf(res, uws);
    uws.writeHead(status, lines, closes);
}

function headOf(res, uws) {
    return res._utf8Head === true
        ? [utf8(statusLine(res)), utf8(headerLines(res, uws, true)), closesConnection(res)]
        : [statusLine(res), headerLines(res, uws, true), closesConnection(res)];
}

/* Node writes a head in Latin-1, one byte per character, as uws.respond() and uws.writeHead() write a
 * string; but in UTF-8 when the head goes in one write with the first part of the body and that part is
 * a string in UTF-8 (OutgoingMessage _send()): end(string) or a first write(string) with a length,
 * flushHeaders(). _utf8Head says so, decided where Node decides it. UTF-8 goes to uWS as bytes; a text in ASCII,
 * as long in UTF-8 as it is, as it is (Buffer.byteLength() counts that faster than a regex finds it) */
const isAscii = (text) => Buffer.byteLength(text, 'utf8') === text.length;
const utf8 = (text) => (isAscii(text) ? text : Buffer.from(text, 'utf8'));

/* Whether the head of a framed body is known to be ASCII without a look at its text: the usual status, and no field with a
 * value of the response alone but its Content-Length, which uWS writes */
function hasAsciiHead(res) {
    const { isAscii, own } = res._fields;
    return isAscii && (own === null || (own.known.bit === CONTENT_LENGTH && own.before.own === null))
        && headMessage(res) === statuses.message[headCode(res)];
}

/* Whether Node frames the body in chunks: as the Transfer-Encoding of the application says, or none of its
 * lengths and no length known when the head was stored (when not stored by end()), or trailers announced */
function nodeChunked(res, lengthKnown) {
    const names = res._fieldNames;
    if (names & TRANSFER_ENCODING) return CHUNKED.test(valueOf(res, 'transfer-encoding'));
    if (names & CONTENT_LENGTH) return false;
    return !lengthKnown || (names & TRAILER) !== 0;
}

/* Whether a body that end() gives whole goes in chunks, not with its length: the application said so, or it has
 * trailers, which Node sends behind chunks alone */
function endsChunked(res) {
    return (res._fieldNames & (TRANSFER_ENCODING | TRAILER)) !== 0
        || (res._trailer !== '' && nodeChunked(res, res._endChunk !== undefined));
}

/* A Trailer field with a body that has no chunks: Node refuses that head */
function checkTrailer(res) {
    const ancient = res.req !== undefined && isAncient(res.req);
    const code = res.statusCode;
    if (code !== 204 && code !== 304 && nodeChunked(res, false)
        && (res._fieldNames & TRANSFER_ENCODING || (res._hasBody() && !ancient))) return;
    throw nodeError(Error, 'ERR_HTTP_TRAILER_INVALID', 'Trailers are invalid with this transfer encoding');
}

/* Node's tests of the values of Connection and Transfer-Encoding */
const CONNECTION_CLOSE = /(?:^|\W)close(?:$|\W)/i;
const CONNECTION_KEPT = /(?:^|\W)keep-alive(?:$|\W)/i;
const CHUNKED = /(?:^|\W)chunked(?:$|\W)/i;

/* Whether the connection closes after the response, as Node decides it: the application said close in
 * Connection or, saying nothing there, set shouldKeepAlive to false, the request said close or the answer is 204 or
 * 304 with a chunked Transfer-Encoding. uWS closes a connection whose request said close, and says so, untold. Bun
 * closes it too but says so only when told: the layer tells it where it has read the request's headers already, as
 * reading them costs where nothing else does (res.write()) */
function closesConnection(res) {
    const names = res._fieldNames;
    if (names & CONNECTION) return CONNECTION_CLOSE.test(valueOf(res, 'connection'));
    if (res._keepAlive !== undefined && !res._keepAlive) return true;
    if (isBun && res.req !== undefined && (res.req._headers != null || res.req._headersSkipped)) {
        const asked = res.req._headers == null ? bunHeaders(res.req).get('connection') : res.req._headers.connection;
        if (asked != null && asked !== 'keep-alive' && CONNECTION_CLOSE.test(asked)) return true;
    }
    if (!(names & TRANSFER_ENCODING)) return false;
    const code = headCode(res);
    return (code === 204 || code === 304) && CHUNKED.test(valueOf(res, 'transfer-encoding'));
}

/* What the application set shouldKeepAlive to, as NestJS does while it shuts down */
ServerResponse.prototype._keepAlive = undefined;
/* res.locals as Express has it, an object with no prototype, made only when an application reads it: most never do, and
 * Object.create(null) is a dictionary of some 200 bytes for every request. Not an own property, so not in Object.keys(res) */
ServerResponse.prototype._locals = undefined;
Object.defineProperty(ServerResponse.prototype, 'locals', {
    configurable: true,
    enumerable: true,
    get() {
        return this._locals ??= Object.create(null);
    },
    set(value) {
        this._locals = value;
    },
});

/* The same with what the request asks for. To HTTP/1.0 Node keeps the connection only when it was asked to and the
 * application set a Content-Length */
function closesAsAsked(res) {
    if (closesConnection(res)) return true;
    if (res.req === undefined) return false;
    const asked = res.req.headers.connection;
    if (isAncient(res.req)) return asked === undefined || !CONNECTION_KEPT.test(asked) || !(res._fieldNames & CONTENT_LENGTH);
    return asked !== undefined && CONNECTION_CLOSE.test(asked);
}

/* The value of Keep-Alive, as Node makes it of the keepAliveTimeout of the server: empty for none */
const keepAlive = (server) => (server.keepAliveTimeout > 0 ? `timeout=${Math.floor(server.keepAliveTimeout / 1000)}` : '');

/* A body as uWS takes it: a string as it is in UTF-8, as bytes else */
function bodyOf(chunk, encoding) {
    if (typeof chunk !== 'string' || encoding === undefined || encoding === null || encoding === 'utf8' || encoding === 'utf-8') return chunk;
    return Buffer.from(chunk, encoding);
}

/* The same of a part of a body with a length: src/bun.js would make bytes of a text itself, and it is counted before */
const partOf = isBun ? (chunk, encoding) => (typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : chunk) : bodyOf;

/* What a cork callback is to do: it takes no arguments, so they wait here */
let corkedFn = null;
let corkedResponse = null;
let corkedChunk;
let corkedEncoding;
let corkedResult = true;

function runCorked() {
    corkedResult = corkedFn(corkedResponse, corkedChunk, corkedEncoding);
}

/* Runs fn(res, chunk, encoding) corked; the uWS handler that is running has corked already, and src/bun.js has nothing to cork */
function corked(res, fn, chunk, encoding) {
    if (isBun || current === res) return fn(res, chunk, encoding);
    corkedFn = fn;
    corkedResponse = res;
    corkedChunk = chunk;
    corkedEncoding = encoding;
    res._uws.cork(runCorked);
    corkedFn = corkedResponse = corkedChunk = corkedEncoding = null;
    return corkedResult;
}

/* The whole response at once: status, headers, body. True, as none of it has to wait, see writeKept() */
function writeEnd(res, chunk, encoding) {
    leaveTimeout(res);
    const uws = res._uws;
    const code = headCode(res);
    if (res._tagging === NOT_TAGGING && (code === 204 || code === 304 || code < 200 || res._forHead || (!chunk && headLength(res)))) {
        respond(res, uws, undefined);
    } else if (endsChunked(res)) {
        corked(res, writeChunked, chunk, encoding);
    } else {
        respond(res, uws, chunk ? bodyOf(chunk, encoding) : '');
    }
    /* only now: a response that failed half way is still closed by socket.destroy() */
    res._uwsDone = true;
    return true;
}

/* chunked, even when empty; uWS writes the Transfer-Encoding. In several writes, which go together corked */
function writeChunked(res, chunk, encoding) {
    const uws = res._uws;
    writeHead(res, uws);
    uws.beginWrite();
    endChunks(res, uws, chunk ? bodyOf(chunk, encoding) : undefined);
    return true;
}

/* Bytes of this length are not handed over as a whole, which has uWS copy what the client does not take at once: they
 * are sent from where they are, and the rest waits here until it can be sent, as with Node. Less than that goes
 * whole nearly always. Under Bun uWS keeps no copy, and tells of nothing to wait for */
const KEPT_BODY_MIN = isBun ? Infinity : 128 * 1024;
const isLarge = (chunk) => chunk?.length >= 128 * 1024;
const isKept = (chunk) => typeof chunk !== 'string' && chunk?.byteLength >= KEPT_BODY_MIN;

/* The same with a body that isKept(). False when a part of it has to wait */
function writeKept(res, chunk, encoding) {
    if (!res._hasBody() || res._fieldNames & TRANSFER_ENCODING) return writeEnd(res, chunk, encoding);
    writeHead(res, res._uws);
    res._stream = newStream(chunk.byteLength);
    return sendRaw(res, chunk);
}

/* The end of a body in chunks, and the trailers as Node's addTrailers() rendered them */
function endChunks(res, uws, body) {
    if (res._trailer === '') uws.end(body);
    else uws.endWithTrailers(body, res._trailer);
}

/* A GET that middleware made HEAD: Express's send() ends it without the body, and node:http sends the length
 * it set as set. uWS, which goes by the method that came, would write the length of no body */
function headLength(res) {
    return res.req !== undefined && res.req.method === 'HEAD' && (res._fieldNames & CONTENT_LENGTH) !== 0;
}

/* Status, headers and body in one call to uWS, which corks it. Without a body (undefined) uWS writes
 * no Content-Length, and the fields of the application go as it set them; with one, uWS writes its
 * length. The connection closes as for writeHead() */
function respond(res, uws, body) {
    if (res._tagging !== NOT_TAGGING) return respondTagged(res, uws, body);
    const head = isBun && body !== undefined ? keptHead(res) : null;
    if (head !== null) {
        uws.respondWithFields(givenStatus(res), head, res._ownValues, body);
    } else if (res._utf8Head === true && !hasAsciiHead(res)) {
        uws.respond(utf8(statusLine(res)), utf8(headerLines(res, uws, body !== undefined)), body, closesConnection(res));
    } else {
        uws.respond(givenStatus(res), headerLines(res, uws, body !== undefined), body, closesConnection(res));
    }
}

/* res.send() can leave the ETag of Express, or of fastETag, and the Content-Length to uWS, which makes them of the body
 * as it writes it, in the call that sends the response: the body is written once, whatever its length, and counted
 * nowhere else. Only for a response of uWS that goes out whole, in one respond() with a body, and that nothing sees go:
 * end(), writeHead() and setHeader() as they are, and no conditional request, whose freshness needs the tag before the
 * status is chosen, but for one that uWS can choose it for, see endAsked() */
const NOT_TAGGING = 0;
const WEAK_TAG = 1;
const STRONG_TAG = 2;
const FAST_TAG = 3;

/* True, false, or the If-None-Match that uWS compares with the tag it makes */
function sendsTagged(res) {
    const uws = res._uws;
    const req = res.req;
    const code = res.statusCode;
    if (uws === undefined || res._aborted || res._uwsDone || res._headerSent) return false;
    if (res.end !== ServerResponse.prototype.end || res.writeHead !== ownWriteHead || res._implicitHeader !== implicitHeader
        || res.setHeader !== ownSetHeader || (res._encoder !== null && !res._encoder.settings.early)) return false;
    if (code < 200 || code > 999 || code === 205) return false;
    /* (an ETag there is one of no value, '' or 0: Express's send() sets its own in the place of it) */
    if (res._fieldNames & (TRANSFER_ENCODING | TRAILER | ETAG)) return false;
    if (req === undefined) return false;
    const { method } = req;
    /* to a request that came as HEAD uWS sends the tag and the length of the body without it; one that middleware made HEAD
     * is another to uWS, and an encoder is to see no body here */
    if (res._forHead ? res._encoder !== null : method === 'HEAD') return false;
    /* req.fresh reads the request's fields for GET, HEAD or QUERY with 2xx only, false else */
    if ((method !== 'GET' && method !== 'HEAD' && method !== 'QUERY') || code > 299) return true;
    if (isBun ? !hasValidators(req) : hasNo(req, CONDITIONAL)) return true;
    const asked = tagsAsked(req);
    if (asked !== null) return asked;
    /* one whose name begins with "if-": which one, req.fresh looks once (conditionsOf) */
    if (req._lowerHeaders === null && skipHeaders(req)) return false;
    return !hasValidators(req);
}

/* The If-None-Match of a GET or QUERY when it alone decides req.fresh, null for all else, where req.fresh looks */
function tagsAsked(req) {
    if (req.method === 'HEAD') return null;
    const conditions = conditionsOf(req);
    const noneMatch = conditions?.['if-none-match'];
    if (typeof noneMatch !== 'string' || noneMatch === '') return null;
    const cacheControl = conditions['cache-control'];
    return cacheControl == null || (typeof cacheControl === 'string' && !cacheControl.includes('no-cache')) ? noneMatch : null;
}

const isBodiless = (res) => res.statusCode === 204 || res.statusCode === 304;

/* res.end(chunk, encoding) of res.send() with the tag of chunk made by uWS, if sendsTagged(res); false if not */
function endTagged(res, chunk, encoding, weak, fast, freshAsksNobody) {
    const sends = sendsTagged(res);
    if (sends !== true) return sends !== false && freshAsksNobody(res.req, res) && endAsked(res, chunk, weak || fast, fast, sends);
    /* (of no body uWS says no length to HTTP/1.0, and to HEAD Express says it). Of a request that came as HEAD no body is
     * sent, so none waits, however long */
    if (res._forHead ? chunk.length === 0 : isKept(chunk)) return false;
    if (isBodiless(res)) {
        if (res._encoder !== null || res.statusMessage !== undefined || res.removeHeader !== ServerResponse.prototype.removeHeader) return false;
        /* the tag is all they have of the body */
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Length');
    }
    if (res._encoder !== null && res._encoder.tags(chunk, weak, fast)) {
        res.end(chunk, encoding);
        return true;
    }
    res._tagging = fast ? FAST_TAG : weak ? WEAK_TAG : STRONG_TAG;
    try {
        /* send() gives a string in UTF-8 or a Buffer here: it has made one of any other view */
        if (isUntouched(res)) endWhole(res, chunk);
        else res.end(chunk, encoding);
    } finally {
        res._tagging = NOT_TAGGING;
    }
    return true;
}

/* Whether end() would go straight through to respondTagged(), and nothing sees it go. Under Bun end() also holds the
 * answer back while a body is to come, and corks one that is made after the handler */
function isUntouched(res) {
    return !res._headerSent && !res._ended && !res.destroyed && res._encoder === null
        && res.statusMessage === undefined && Number.isInteger(res.statusCode)
        && res.writeHead === ownWriteHead && res._implicitHeader === implicitHeader
        && (!isBun || (current === res && !waitsForBody(res)));
}

/* What end(text, 'utf-8') and end(buffer) come to for such a response */
function endWhole(res, body) {
    beginEnd(res, body);
    respondTagged(res, res._uws, body);
    res._uwsDone = true;
    finished(res);
}

/* What end() does before it sends the body, a text or a Buffer */
function beginEnd(res, body) {
    res._utf8Head ??= false;
    res._endChunk = typeof body === 'string' ? body : byteLengthOf.call(body);
    res.statusMessage = statuses.message[res.statusCode] || 'unknown';
    res._headerSent = true;
    res._ended = true;
    keepClient(res);
    readOn(res.req);
    leaveTimeout(res);
}

/* endWhole() for a conditional request: uWS answers 304 when the tag of the body is asked for, and the response is then as
 * res.send() leaves it for that. False if somebody would see that, or req.fresh would look at another response */
function endAsked(res, body, weak, fast, asked) {
    if (body.length === 0 || isKept(body) || isBodiless(res) || !isUntouched(res) || res._utf8Head === true || res._fieldNames & KEEP_ALIVE
        || res.req.res !== res || res.removeHeader !== ServerResponse.prototype.removeHeader) return false;
    beginEnd(res, body);
    const uws = res._uws;
    const owner = ownerOf(res);
    const sent = uws.respondWithETag(givenStatus(res), headerLines(res, uws, true), body, weak, closesConnection(res), fast, asked);
    if (typeof sent === 'string') {
        owner._tag = sent;
        owner._fieldNames |= CONTENT_LENGTH | TAGGED;
    } else {
        owner._tag = sent === 1 ? asked : sent === 2 ? `W/${asked}` : sent[0];
        res.statusCode = 304;
        res.statusMessage = statuses.message[304];
        res._endChunk = '';
        removeField(res, nameOf('Content-Type'));
        removeField(res, nameOf('Content-Length'));
        owner._fieldNames |= TAGGED;
    }
    res._uwsDone = true;
    finished(res);
    return true;
}

/* The response has the length of its body from here on, without counting it: for a req.fresh of the program that looks. What
 * does not go on with endCounted() makes the field of it with fieldsOf() */
function countLater(res, chunk) {
    if (res._fieldNames & TRANSFER_ENCODING) return;
    res._endChunk = typeof chunk === 'string' ? chunk : byteLengthOf.call(chunk);
    ownerOf(res)._fieldNames |= CONTENT_LENGTH | COUNTED;
}

/* Whether endCounted() may take the response: under Bun not one made after the handler, as those to a body that was read are */
const mayCount = (res) => !isBun || current === res;

/* res.end(chunk, encoding) of res.send() that makes no tag, for a response that is not fresh: uWS alone counts the body, a
 * text or a Buffer, where nothing sees it go, as in endTagged(). False if not. Not for HEAD, whose length goes where
 * the program's would */
function endCounted(res, chunk, encoding) {
    const code = res.statusCode;
    if (res._uws === undefined || res._aborted || res._uwsDone || res.end !== ServerResponse.prototype.end || !isUntouched(res)
        || ownerOf(res) !== res || code < 200 || code > 999 || code === 205 || isBodiless(res) || res._forHead || res.req.method === 'HEAD'
        || res._fieldNames & (TRANSFER_ENCODING | TRAILER) || !(typeof chunk === 'string' || chunk instanceof Uint8Array)
        || isKept(chunk)) return false;
    res._utf8Head ??= encoding === 'utf8' && chunk !== '';
    beginEnd(res, chunk);
    ownerOf(res)._fieldNames |= CONTENT_LENGTH | COUNTED;
    respond(res, res._uws, chunk);
    res._uwsDone = true;
    finished(res);
    return true;
}

/* A Uint8Array that res.send() is given is the application's again when send() returns, or earlier, in whatever of the
 * application runs before uWS has the bytes: Express copies it into a Buffer. Here the copy is made in memory that the next
 * one takes again, as new memory costs several times the copy. What is longer than COPIED_MAX is not worth the memory
 * kept for it, and for what is shorter than COPIED_MIN Buffer.from() needs no new memory: it has a pool */
const COPIED_MIN = 4096;
const COPIED_MAX = 1024 * 1024;
let copySpace = null;

/* (one that says another length or value, or is of a class of the application, is copied as Buffer.from() does) */
function isCopied(res, chunk) {
    if (Object.getPrototypeOf(chunk) !== Uint8Array.prototype || chunk.valueOf !== Object.prototype.valueOf || res._encoder !== null) return false;
    const length = byteLengthOf.call(chunk);
    return chunk.length === length && length >= COPIED_MIN && length <= COPIED_MAX;
}

/* Memory for a copy of so many bytes: another than the last while that is in use, see leaveCopySpace() */
function takeCopySpace(length) {
    const space = copySpace !== null && copySpace.length >= length ? copySpace : Buffer.allocUnsafeSlow(Math.max(65536, 2 ** Math.ceil(Math.log2(length))));
    copySpace = null;
    return space;
}

/* After end() of a copy in that memory: it is free again once uWS has the bytes, and with a copy of those that wait for the
 * client. In every other case somebody may still have it, and keeps it */
function leaveCopySpace(res, space) {
    const stream = res._stream;
    if (!res._uwsDone) {
        if (stream === null || stream.pending === null || stream.pending.buffer !== space.buffer) return;
        stream.pending = copyOf(stream.pending);
    }
    copySpace = space;
}

/* The tag is the last of the fields, as res.set() would have put it, behind the length: fieldsOf() puts them there for who asks */
function respondTagged(res, uws, body) {
    const kind = res._tagging;
    const weak = kind !== STRONG_TAG;
    const fast = kind === FAST_TAG;
    const owner = ownerOf(res);
    /* the response keeps a text: fieldsOf() makes the tag of it again. Bun's is there already */
    const isLate = !isBun && owner === res && typeof body === 'string' && body === res._endChunk ? true : undefined;
    res._tagging = NOT_TAGGING;
    /* before the head is made: to HTTP/1.0 the length decides whether it says keep-alive */
    if (!isBodiless(res)) owner._fieldNames |= CONTENT_LENGTH;
    const head = isBun ? keptHead(res) : null;
    const tag = head !== null ? uws.respondWithFields(givenStatus(res), head, res._ownValues, body, weak, fast)
        : res._utf8Head === true
        ? uws.respondWithETag(utf8(statusLine(res)), utf8(headerLines(res, uws, true)), body, weak, closesConnection(res), fast, isLate)
        : uws.respondWithETag(givenStatus(res), headerLines(res, uws, true), body, weak, closesConnection(res), fast, isLate);
    owner._tag = isLate ? kind : tag;
    owner._fieldNames |= TAGGED;
}

/* The length of the body as the application declared it, -1 for none. A Transfer-Encoding from the
 * application makes the body chunked, as uWS sends a body of unknown length */
function streamLength(res) {
    if ((res._fieldNames & (CONTENT_LENGTH | TRANSFER_ENCODING)) !== CONTENT_LENGTH) return -1;
    const value = valueOf(res, 'content-length');
    const length = Number(Array.isArray(value) ? value[0] : value);
    return Number.isSafeInteger(length) && length >= 0 ? length : -1;
}

/* A body written in parts: raw parts with tryEnd up to a declared length, else chunked. queue holds
 * what was written while uWS could not take more; pending the part of a raw write it did not take, or
 * FILE while uWS sends the body from one: a write() then waits behind it, and so does end() */
const FILE = Buffer.alloc(0);

/* what waits and the callbacks of a stream that has none: most never have, and many may be open */
const NONE = Object.freeze([]);
const queueOf = (stream) => (stream.queue === NONE ? (stream.queue = []) : stream.queue);
const callbacksOf = (stream) => (stream.callbacks === NONE ? (stream.callbacks = []) : stream.callbacks);

function newStream(length) {
    return { length, offset: 0, head: null, gathered: null, gatheredLength: 0, copies: null, pending: null, queue: NONE, callbacks: NONE, waiting: false, held: 0, early: 0, scope: null, ending: false, endChunk: undefined, endCallbacks: null };
}

/* Outside the handler of uWS, which corks what it writes, every write() would be a send() of its own, dearer than all else
 * here. So the parts of a body wait for each other, with the head as it was at the first, until the end of the response or
 * of the turn of the loop: what compression or express-session write goes out together, the end too. (With Node the parts
 * of one tick go together.) Not under Bun, which sends what a turn has written in one go, nor while uWS holds more than
 * it can send */
const GATHERED_MAX = 16 * 1024;
/* So many bytes, each part with the size and the line ends of its chunk, still fit with a head into the 16 kB that uWS
 * collects for one send(): each part behind those was several */
const SENT_TOGETHER = 15 * 1024;
const CHUNK_FRAME = 8;
/* they are arguments of one call, which take room on the stack */
const GATHERED_PARTS_MAX = 1024;
const isGathered = (res, chunk) => !isBun && current !== res && chunk.length < GATHERED_MAX && (res._stream === null || !res._stream.waiting);

/* A part of a body in chunks that is only put behind what uWS holds already: writeParts() corks without a call back into
 * JavaScript */
const isQueuedByUws = (stream) => !isBun && stream !== null && stream.waiting && stream.length < 0 && stream.gathered === null;

/* Bytes that wait are copied, as they are the caller's again once the callback of write() is called: one behind the other
 * into an array of many responses, which costs an eighth of a Buffer for each. It begins anew when none of them waits, and
 * when it is full another takes its place */
const COPIES_SIZE = 64 * 1024;
let copies = null;

/* Not by its `length`, which a class of the application may have made another: with too large a one, bytes of other
 * responses would go out, as with Buffer.from(). And cheaper than that */
function copyOf(chunk) {
    const copy = Buffer.allocUnsafe(byteLengthOf.call(chunk));
    copy.set(chunk);
    return copy;
}

/* Copies a part of a body in chunks, and returns where it is, as res.writeParts() takes it */
function copyPart(stream, chunk) {
    const length = byteLengthOf.call(chunk);
    if (stream.copies === null) {
        if (copies !== null && copies.waiting === 0) copies.used = 0;
        else if (copies === null || copies.used + length > COPIES_SIZE) copies = { bytes: new Uint8Array(COPIES_SIZE), used: 0, waiting: 0 };
        stream.copies = copies;
        copies.waiting++;
    }
    const { bytes, used } = stream.copies;
    if (length >= GATHERED_MAX || used + length > COPIES_SIZE) return copyOf(chunk);
    bytes.set(chunk, used);
    stream.copies.used += length;
    return used * GATHERED_MAX + length;
}

/* The responses with parts that go out with the turn of the loop, each followed by the AsyncLocalStorage of the first of
 * them: one setImmediate() for all, dearer than that */
let gathering = [];

function flushTurn() {
    const list = gathering;
    gathering = [];
    for (let i = 0; i < list.length; i += 2) {
        const res = list[i];
        if (res._stream.gathered === null || res._uwsDone) continue;
        if (res._stream.length >= 0) list[i + 1].runInAsyncScope(flushGathered, undefined, res);
        else if (!unlessEnded(res, writeGathered)) list[i + 1].runInAsyncScope(waitWritable, undefined, res);
    }
}

function gatherPart(res, chunk, encoding) {
    /* throws on an encoding there is not, before the head is made */
    const text = typeof chunk === 'string' ? bodyOf(chunk, encoding) : undefined;
    if (res._stream === null) {
        const head = headOf(res, res._uws);
        res._stream = newStream(streamLength(res));
        res._stream.head = head;
    }
    const stream = res._stream;
    if (stream.gathered === null) {
        stream.gathered = [];
        stream.gatheredLength = 0;
        if (gathering.length === 0) setImmediate(flushTurn);
        gathering.push(res, new AsyncResource('uWS.HttpResponse'));
    }
    stream.gathered.push(text ?? (stream.length < 0 ? copyPart(stream, chunk) : copyOf(chunk)));
    stream.gatheredLength += (text ?? chunk).length + CHUNK_FRAME;
    return (stream.gatheredLength < SENT_TOGETHER && stream.gathered.length < GATHERED_PARTS_MAX) || sendGathered(res);
}

function flushGathered(res) {
    if (res._stream !== null && res._stream.gathered !== null && !res._uwsDone) unlessEnded(res, sendGathered);
}

/* What send(res, false) returns, true when an object made of the response, as Object.create(res), has ended it since the
 * parts were given: every method of uWS's response throws then */
function unlessEnded(res, send) {
    try {
        return send(res, false);
    } catch (err) {
        try {
            res._uws.getWriteOffset();
        } catch {
            res._uwsDone = true;
            return true;
        }
        throw err;
    }
}

/* Parts of a body in chunks, the last of them for its end() when isLast, in one call to uWS, which corks it. Returns false
 * when uWS holds more than it can send */
function writeGathered(res, isLast) {
    const stream = res._stream;
    const { head, gathered } = stream;
    const bytes = stream.copies?.bytes;
    if (bytes !== undefined) stream.copies.waiting--;
    stream.head = stream.gathered = stream.copies = null;
    return head === null
        ? res._uws.writeParts(undefined, undefined, false, isLast, bytes, ...gathered)
        : res._uws.writeParts(head[0], head[1], head[2], isLast, bytes, ...gathered);
}

/* Returns false when uWS holds more than it can send */
function sendGathered(res) {
    if (res._stream.length >= 0) return corked(res, sendParts);
    const ok = writeGathered(res, false);
    if (!ok) waitWritable(res);
    return ok;
}

/* The same of a body with a length */
function sendParts(res) {
    const stream = res._stream;
    const { head, gathered } = stream;
    stream.head = stream.gathered = null;
    if (head !== null) res._uws.writeHead(head[0], head[1], head[2]);
    let ok = true;
    for (let i = 0; i < gathered.length && !res._uwsDone; i++) {
        if (stream.pending !== null) queueOf(stream).push(gathered[i]);
        else ok = writePart(res, gathered[i], undefined);
    }
    return ok;
}

/* Also an object made of the response whose handler is running, as Object.create(res): it ends the same response of uWS */
const isCurrent = (res) => current !== null && current._uws === res._uws;

/* Returns false when uWS holds more than it can send, until 'drain' */
function writePart(res, chunk, encoding) {
    const uws = res._uws;
    let stream = res._stream;
    if (stream === null) {
        writeHead(res, uws);
        stream = res._stream = newStream(streamLength(res));
    } else if (stream.gathered !== null) {
        sendGathered(res);
        if (stream.pending !== null) {
            queueOf(stream).push(bodyOf(chunk, encoding));
            return false;
        }
        if (res._uwsDone) return true;
    }
    if (stream.length < 0) {
        const ok = uws.write(bodyOf(chunk, encoding));
        if (!ok) waitWritable(res);
        return ok;
    }
    return sendRaw(res, partOf(chunk, encoding));
}

/* A text becomes bytes only when a part of it is left over */
function sendRaw(res, data) {
    const uws = res._uws;
    const stream = res._stream;
    let length = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (stream.offset + length > stream.length) {
        length = stream.length - stream.offset;
        data = (typeof data === 'string' ? Buffer.from(data) : data).subarray(0, length);
    }
    const start = stream.offset;
    const [ok, done] = uws.tryEnd(data, stream.length);
    if (done) {
        stream.offset = stream.length;
        res._uwsDone = true;
        if (isCurrent(res)) current._uwsDone = true;
        return true;
    }
    /* all of it when ok */
    const written = ok ? length : Math.min(uws.getWriteOffset() - start, length);
    stream.offset = start + written;
    if (written < length) stream.pending = (typeof data === 'string' ? Buffer.from(data) : data).subarray(written);
    if (!ok) waitWritable(res);
    return ok;
}

/* The end of a body in chunks of which parts wait, without trailers: all in one call */
function endGathered(res, chunk, encoding) {
    /* throws on an encoding there is not, and then the response is still open */
    res._stream.gathered.push(chunk ? bodyOf(chunk, encoding) : undefined);
    leaveTimeout(res);
    res._uwsDone = true;
    writeGathered(res, true);
}

/* Whether uWS has parts of a body in chunks that it could not send yet: the end waits for them, as the response has finished
 * only when they are out. (What waits of a body with a length is in pending) */
const isHeld = (stream) => stream.waiting && stream.length < 0;

/* The end of a body written in parts */
function endParts(res, chunk, encoding) {
    const stream = res._stream;
    if (stream.gathered !== null) {
        sendGathered(res);
        if (stream.pending !== null || isHeld(stream)) {
            stream.endChunk = chunk && bodyOf(chunk, encoding);
            return false;
        }
    }
    if (stream.length < 0) {
        /* throws on an encoding there is not, and then the response is still open */
        const body = chunk ? bodyOf(chunk, encoding) : undefined;
        /* a large one is sent as a part before the end, as uWS says of that whether it holds some of it */
        if (isLarge(chunk) && !res._uws.write(body)) {
            waitWritable(res);
            return false;
        }
        leaveTimeout(res);
        res._uwsDone = true;
        endChunks(res, res._uws, isLarge(chunk) ? undefined : body);
        return true;
    }
    if (chunk && !res._uwsDone && !sendRaw(res, partOf(chunk, encoding))) {
        return false;
    }
    if (!res._uwsDone) {
        /* less than the declared length: uWS ends it as Node does, short, and so waits for the rest, as long as Node keeps
         * a connection. A handler may not return so without an abort handler, and attachLate() attaches none to what has ended */
        res._uwsDone = true;
        if (isBun) res._uws.end();
        /* the head is not out yet if no byte of the body was: an encoding there is not, or a text that is none in its own */
        else if (stream.offset !== 0 || !res._uws.tryEnd('', stream.length)[1]) res._uws.endShort();
    }
    return true;
}

function waitWritable(res) {
    const stream = res._stream;
    if (stream.waiting) return;
    stream.waiting = true;
    /* in the AsyncLocalStorage of the write that waits, as the write of a socket of Node */
    const scope = stream.scope = new AsyncResource('uWS.HttpResponse');
    res._uws.onWritable(() => scope.runInAsyncScope(onWritable, undefined, res));
}

/* The callbacks of the parts that had to wait: when they are sent, or with the end of the response */
function callBack(res) {
    if (res._stream.callbacks.length === 0) return;
    res._stream.early = 0;
    for (const callback of res._stream.callbacks.splice(0)) process.nextTick(callback);
}

/* uWS can send again: the rest of the part it did not take, what was queued meanwhile, the end */
function onWritable(res) {
    const stream = res._stream;
    stream.waiting = false;
    /* the client takes what it is sent */
    if (res._timeout !== null) res._timeout.refresh();
    if (res._uwsDone && stream.pending === null) return true;
    if (stream.pending !== null) {
        const pending = stream.pending;
        stream.pending = null;
        if (!sendRaw(res, pending)) return false;
    }
    while (stream.queue.length !== 0) {
        const chunk = stream.queue.shift();
        /* once the body has its declared length the rest is dropped, as write() drops it */
        if (!res._uwsDone && !writePart(res, chunk, undefined)) return true;
    }
    stream.held = 0;
    /* All of the body is with uWS, which has not said that the response is done: src/bun.js takes all of a part at once,
     * says so only when it could send it, and ends the response by itself when this returns. Asked again, as an
     * application of uWS asks, so that a write() or an end() that comes after 'drain' does not touch a response that is out */
    if (!res._uwsDone && stream.length >= 0 && stream.offset === stream.length && res._uws.tryEnd('', stream.length)[1]) res._uwsDone = true;
    if (stream.ending) {
        const chunk = stream.endChunk;
        stream.endChunk = undefined;
        /* or once the rest of that has gone */
        if (!endParts(res, chunk, undefined)) return true;
        settle(res);
        finish(res);
        /* socket.end() waited for this */
        if (res._socket !== null && res._socket._ended) {
            if (isBun) res._socket.destroy();
            else res._socket._connection?.end();
        }
        return true;
    }
    /* before 'drain', whose listeners may write more */
    callBack(res);
    /* a part that was gathered is not waited for */
    if (res._needDrain) {
        const socket = res._socket;
        res._needDrain = false;
        res.emit('drain');
        /* as in Node, after the response: who pipes into the socket waits for it where writableNeedDrain says so */
        if (!isBun && socket !== null && !socket._destroyed) socket.emit('drain');
    }
    return true;
}

/* make(proto), once for each prototype. So the servers of an application have the same hidden classes for its requests, of
 * which supertest(app) makes one for each request */
function perPrototype(make) {
    const made = new WeakMap();
    return (proto) => {
        let type = made.get(proto);
        if (type === undefined) {
            type = make(proto);
            made.set(proto, type);
        }
        return type;
    };
}

/* Cold state becomes an own field on first write. Only immutable defaults
 * live on the prototypes, never a request's data or mutable containers. */
function coldFields(proto, defaults) {
    for (const [name, value] of Object.entries(defaults)) {
        Object.defineProperty(proto, name, { value, configurable: true, writable: true });
    }
}
/* (_head: the status that writeHead() made the head with) */
/* (_errored: what destroy() was called with, else null. _continued: whether uWS has sent the 100 Continue that the request
 * expects, undefined where nobody asked, or it expects none) */
coldFields(ServerResponse.prototype, { _head: null, _aborted: false, _needDrain: false, _stream: null, _socket: null, _ownValues: null, _timeout: null, _headerText: null, _encoder: null, _errored: null, _continued: undefined });
/* (whether end() was called, and destroy(), with what: null for nothing; whether 'close' was emitted) */
coldFields(Socket.prototype, { _paused: false, _ended: false, _error: undefined, _closed: false });
coldFields(IncomingMessage.prototype, { _lowerHeaders: null, _bunHeaders: null, _socket: undefined, _streaming: false, _paused: false, _rawCount: undefined, _parsed: null, _queryText: null, _queryFound: 0, _simpleQuery: null, _queryReads: undefined, _parsedOriginalUrl: undefined, _bodyStarted: false, _taken: NOT_TAKEN, _extendedQuery: null, _extendedText: null });

/* Accepted HTTP sockets carry bytes. The layer serves only the default
 * duplicate-header policy and hands request limits back to node:http. */
coldFields(Socket.prototype, { connecting: false, allowHalfOpen: true, readableObjectMode: false, writableObjectMode: false, readableEncoding: null });
/* As https.Server makes them */
if (!isBun) coldFields(TLSSocket.prototype, { allowHalfOpen: false });
if (!isBun) coldFields(IncomingMessage.prototype, { joinDuplicateHeaders: null });
coldFields(ServerResponse.prototype, { maxRequestsOnConnectionReached: false });

/* The constructor of responses with the prototype given (an application's). All fields, in one order */
const responseType = perPrototype((proto) => {
    const noFields = new Fields();
    function Response(uws, server, forHead) {
        this._events = undefined;
        this._eventsCount = 0;
        this._maxListeners = undefined;
        this.statusCode = 200;
        this.statusMessage = undefined;
        this.req = undefined;
        this.sendDate = true;
        this._uws = uws;
        this._server = server;
        /* no body for a HEAD request: node:http decides when the request comes in, req.method may change */
        this._forHead = forHead;
        this._owner = null;
        this._fields = noFields;
        this._fieldNames = 0;
        /* the ETag that uWS made of the body, or which kind it made of a text, until it is one of them */
        this._tag = null;
        /* An implicit-header hook may end another response before this one's respond(). */
        this._tagging = NOT_TAGGING;
        this._headerSent = false;
        this._ended = false;
        this._finished = false;
        this._closed = false;
        this._settled = false;
        this._uwsDone = false;
        /* The byte length for _header, or the UTF-8 string whose length is counted only on demand */
        this._endChunk = undefined;
        /* the head in UTF-8, as Node writes it then; undefined until Node would have decided */
        this._utf8Head = undefined;
    }
    Response.prototype = proto;
    return Response;
});

/* The constructor of requests with the prototype given (an application's). All fields, in one order, but body and
 * route: middleware asks whether a body parser ('body' in req) or a route ('route' in req) has set them */
const requestType = perPrototype((proto) => {
    /* Bun's IncomingMessage has an accessor of this name further up. JavaScriptCore takes a slow path for every store past one,
     * some 600 instructions; not for a property defined with the descriptor written out there. An accessor of the application's
     * own is called, by the store */
    const definesAborted = isBun && lookupGetter.call(proto, 'aborted') === undefined;
    function Request(uwsReq, res, method, url, ancient, joined = null, declared = null) {
        this._events = undefined;
        this._eventsCount = 0;
        this._maxListeners = undefined;
        this.method = method;
        this.url = url;
        this.originalUrl = undefined;
        this.baseUrl = undefined;
        this.params = undefined;
        this.next = undefined;
        this.res = res;
        this.complete = false;
        if (definesAborted) Object.defineProperty(this, 'aborted', { value: false, writable: true, enumerable: true, configurable: true });
        else this.aborted = false;
        this.upgrade = false;
        this._uwsReq = uwsReq;
        this._ancient = ancient;
        this._response = res;
        this._headers = null;
        this._headersSkipped = false;
        /* from the addon with the request, else null until keepHeaders() */
        this._joinedHeaders = joined;
        this._declared = declared;
    }
    Request.prototype = proto;
    return Request;
});

ServerResponse.prototype._hasBody = function _hasBody() {
    const code = headCode(this);
    if (code === 204 || code === 304 || (code >= 100 && code <= 199)) return false;
    return !this._forHead;
};

/* Whether a value set before is set again: it was checked then, and the last step is the one that sets it */
function isKnown(fields, name, value) {
    const step = stepOf(fields, name);
    return step !== null && step.value !== OWN && listOf(step, value) !== null;
}

/* setHeader() of a value that no list has yet, or that is OWN */
function setNew(res, name, value) {
    const { step } = res._fields;
    const known = validName(name);
    const isOwn = step.name === name && step.value === OWN;
    if (known.value !== value) {
        validateHeaderValue(name, value);
        /* one that is another each time is not looked for the next time */
        if (!isOwn && isShared(known, value)) known.value = ownOnBun(value);
    }
    if (isOwn) setOwn(ownerOf(res), step.list, known, value);
    else setField(res, known, value);
}

ServerResponse.prototype.setHeader = function setHeader(name, value) {
    if (this._headerSent) throw headersSentError('set');
    const fields = this._fields;
    const { step } = fields;
    if ((name === step.name && value === step.value) || isKnown(fields, name, value)) {
        const res = ownerOf(this);
        const { list } = fields.step;
        res._fields = list;
        res._fieldNames |= list.known.bit;
    } else {
        setNew(this, name, value);
    }
    return this;
};

const ownSetHeader = ServerResponse.prototype.setHeader;

/* setHeader() of a value that is known to be valid */
function setValid(res, name, value) {
    if (res._headerSent) throw headersSentError('set');
    setField(res, validName(name), value);
}

ServerResponse.prototype.appendHeader = function appendHeader(name, value) {
    if (this._headerSent) throw headersSentError('append');
    const fields = this._fields;
    /* a step that put a field of this name behind the list: the list has none */
    if (stepOf(fields, name)?.list?.before === fields) return this.setHeader(name, value);
    const { key } = validName(name);
    validateHeaderValue(name, value);
    const field = fieldOf(fields, key);
    if (field === null) return this.setHeader(name, value);
    const previous = valueOf(this, key);
    setField(this, field.known, (Array.isArray(previous) ? previous : [previous]).concat(value));
    return this;
};

function validateLookup(name) {
    if (typeof name !== 'string') {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "name" argument must be of type string. Received ${describe(name)}`);
    }
}

ServerResponse.prototype.getHeader = function getHeader(name) {
    validateLookup(name);
    /* send() and req.fresh ask for these on every untagged response. A tag
     * made by the addon has no field of its own until fieldsOf materializes it. */
    if (name === 'Content-Type' && !(this._fieldNames & CONTENT_TYPE)) return undefined;
    if (name === 'Last-Modified' && !(this._fieldNames & LAST_MODIFIED)) return undefined;
    if (name === 'ETag' && !(this._fieldNames & (ETAG | TAGGED))) return undefined;
    if (name === 'Transfer-Encoding' && !(this._fieldNames & TRANSFER_ENCODING)) return undefined;
    return valueOf(this, keyOf(name));
};
const ownGetHeader = ServerResponse.prototype.getHeader;

ServerResponse.prototype.hasHeader = function hasHeader(name) {
    validateLookup(name);
    return valueOf(this, keyOf(name)) !== undefined;
};

ServerResponse.prototype.removeHeader = function removeHeader(name) {
    validateLookup(name);
    if (this._headerSent) throw headersSentError('remove');
    if (this._fields.before !== null) removeField(this, nameOf(name));
};

ServerResponse.prototype.getHeaders = function getHeaders() {
    const copy = Object.create(null);
    for (const field of listed(this)) copy[field.known.key] = valueIn(this, field);
    return copy;
};

ServerResponse.prototype.getHeaderNames = function getHeaderNames() {
    return listed(this).map((field) => field.known.key);
};

ServerResponse.prototype.getRawHeaderNames = function getRawHeaderNames() {
    return listed(this).map((field) => field.known.name);
};

/* Node's setHeader asks this before it checks a value: strictly, as uWS does */
ServerResponse.prototype._isLenientHeaderValidation = function _isLenientHeaderValidation() {
    return false;
};

/* The header methods of node:http (the cookies module calls http.OutgoingMessage.prototype.setHeader
 * on a response) keep the headers under Node's symbol kOutHeaders, as { lowercased name: [name, value] }.
 * Reading that symbol on a response gives a view of its own headers: an entry is [name, value] over
 * them, so that Node's appendHeader can turn the value into a list and push onto it */
class OutHeader {
    constructor(res, key) {
        this.res = res;
        this.key = key;
    }

    get 0() {
        return fieldOf(this.res._fields, this.key).known.name;
    }

    get 1() {
        return valueOf(this.res, this.key);
    }

    set 1(value) {
        setField(this.res, fieldOf(this.res._fields, this.key).known, value);
    }
}

/* The handler of the view; its target is the response */
const outHeaders = {
    get(res, key) {
        return typeof key === 'string' && fieldOf(fieldsOf(res), key) !== null ? new OutHeader(res, key) : undefined;
    },
    set(res, key, entry) {
        setField(res, nameOf(entry[0]), entry[1]);
        return true;
    },
    deleteProperty(res, key) {
        removeField(res, nameOf(key));
        return true;
    },
    ownKeys(res) {
        return res.getHeaderNames();
    },
    getOwnPropertyDescriptor(res, key) {
        const value = outHeaders.get(res, key);
        return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true };
    },
};

/* node:http is loaded when the first server listens, not with the layer. Requests and responses then
 * inherit from its IncomingMessage and ServerResponse, and have what only some versions of Node have */
let linked = false;

/* node:http leaves its prototypes in dictionary mode, which optimized code does not look through: each store in the
 * constructors below them would be a call. V8 makes a prototype fast when an IC first walks up to it, but walks
 * from our objects stop at our prototypes, fast already; one from a new object made on node:http's does not */
function makeFast(prototype) {
    Object.create(prototype).fast = true;
}

function linkNodeHttp() {
    if (linked) return;
    linked = true;
    const http = require('http');
    /* what a handler has answered before it calls process.exit() is sent, as node:http has sent it by then */
    process.on('exit', () => givenConnection()?.close());
    Object.setPrototypeOf(IncomingMessage.prototype, http.IncomingMessage.prototype);
    Object.setPrototypeOf(ServerResponse.prototype, http.ServerResponse.prototype);
    makeFast(http.IncomingMessage.prototype);
    makeFast(http.ServerResponse.prototype);
    if ('signal' in http.IncomingMessage.prototype) {
        Object.defineProperty(IncomingMessage.prototype, 'signal', { configurable: true, get: requestSignal });
    }
    if ('writeHeader' in http.ServerResponse.prototype) ServerResponse.prototype.writeHeader = ServerResponse.prototype.writeHead;
    const kOutHeaders = Object.getOwnPropertySymbols(new http.OutgoingMessage()).find((symbol) => symbol.description === 'kOutHeaders');
    if (kOutHeaders === undefined) return;
    Object.defineProperty(ServerResponse.prototype, kOutHeaders, {
        configurable: true,
        get() {
            return new Proxy(this, outHeaders);
        },
        /* res._headers = null does this on Node 22 */
        set() {
            for (const name of this.getHeaderNames()) removeField(this, nameOf(name));
        },
    });
}

/* The fields given to writeHead(): an object, or a list of names and values, in which a name may come twice */
function setHeadFields(res, headers) {
    if (!Array.isArray(headers)) {
        for (const key of Object.keys(headers)) if (key) res.setHeader(key, headers[key]);
        return;
    }
    if (headers.length % 2 !== 0) {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'headers' is invalid.");
    }
    if (res._fields.before !== null) for (let i = 0; i < headers.length; i += 2) res.removeHeader(headers[i]);
    for (let i = 0; i < headers.length; i += 2) if (headers[i]) res.appendHeader(headers[i], headers[i + 1]);
}

ServerResponse.prototype.writeHead = function writeHead(statusCode, reason, headers) {
    /* NestJS takes it from app.response, to call it on every response: also on one of node:http, see node-http.js */
    if (this._uws === undefined) return require('http').ServerResponse.prototype.writeHead.apply(this, arguments);
    if (this._headerSent) throw headersSentError('write');
    const code = statusCode | 0;
    if (code < 100 || code > 999) {
        throw nodeError(RangeError, 'ERR_HTTP_INVALID_STATUS_CODE', `Invalid status code: ${statusCode}`);
    }
    const standard = statuses.message[code];
    if (typeof reason === 'string') {
        this.statusMessage = reason;
    } else {
        this.statusMessage ||= standard || 'unknown';
        headers ??= reason;
    }
    this.statusCode = code;
    const fields = this._fields;
    const names = this._fieldNames;
    try {
        if (headers) setHeadFields(this, headers);
        if (this.statusMessage !== standard && INVALID_HEADER_CHAR.test(this.statusMessage)) {
            throw nodeError(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in statusMessage');
        }
        if (this._fieldNames & TRAILER) checkTrailer(this);
    } catch (err) {
        /* as with Node, which keeps nothing of a head that it refuses where no field was set before */
        if (fields.before === null) {
            const res = ownerOf(this);
            res._fields = fields;
            res._fieldNames = names;
        }
        throw err;
    }
    this._head = { statusCode: code, statusMessage: this.statusMessage };
    this._headerSent = true;
    return this;
};

ServerResponse.prototype._implicitHeader = function _implicitHeader() {
    this.writeHead(this.statusCode);
};
const implicitHeader = ServerResponse.prototype._implicitHeader;

ServerResponse.prototype.flushHeaders = function flushHeaders() {
    if (!this._headerSent) this._implicitHeader();
    if (this._utf8Head === undefined) this._utf8Head = true;
    if (this._stream === null && !this._uwsDone && streamLength(this) < 0 && this._hasBody()) {
        /* a chunked body begins: uWS sends the head now */
        corked(this, beginParts);
    }
};

/* ---- interim responses (1xx), as Node 24 writes them ---- */

function writeInterim(res, status, lines) {
    res._uws.writeInterim(status, lines);
}

function interimLine(name, value) {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    return `${name}: ${value}\r\n`;
}

ServerResponse.prototype.writeInformation = function writeInformation(statusCode, headers, cb) {
    /* (Node 22 never throws here. A destroyed response sends nothing, so nor does this) */
    if (this._headerSent && !(BEFORE_NODE_24 && this.destroyed)) throw headersSentError('write');
    if (typeof statusCode !== 'number') {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "statusCode" argument must be of type number. Received ${describe(statusCode)}`);
    }
    if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 199) {
        throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "statusCode" is out of range. It must be >= 100 && <= 199. Received ${statusCode}`);
    }
    if (statusCode === 101) throw nodeError(RangeError, 'ERR_HTTP_INVALID_STATUS_CODE', `Invalid status code: ${statusCode}`);
    let lines = '';
    if (headers !== undefined && headers !== null) {
        if (Array.isArray(headers)) {
            if (headers.length !== 0 && Array.isArray(headers[0])) {
                for (let i = 0; i < headers.length; i++) lines += interimLine(headers[i][0], headers[i][1]);
            } else {
                if (headers.length % 2 !== 0) throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'headers' is invalid.");
                for (let i = 0; i < headers.length; i += 2) lines += interimLine(headers[i], headers[i + 1]);
            }
        } else if (typeof headers === 'object') {
            for (const key of Object.keys(headers)) lines += interimLine(key, headers[key]);
        } else {
            throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "headers" argument must be of type object. Received ${describe(headers)}`);
        }
    }
    if (this._aborted || this._uwsDone) return false;
    corked(this, writeInterim, `${statusCode} ${statuses.message[statusCode] || 'unknown'}`, lines);
    if (typeof cb === 'function') process.nextTick(cb);
    return true;
};

ServerResponse.prototype.writeContinue = function writeContinue(cb) {
    if (this._continued !== undefined) this._keepAlive = undefined;
    if (this._continued && !this._headerSent && !this.destroyed) {
        if (typeof cb === 'function') process.nextTick(cb);
        return;
    }
    this.writeInformation(100, null, cb);
};

ServerResponse.prototype.writeProcessing = function writeProcessing(cb) {
    this.writeInformation(102, null, cb);
};

/* Node's format of a Link value */
const LINK_VALUE = /^(?:<[^>\r\n]*>)(?:\s*;\s*[^;"\s]+(?:=(")?[^;"\s]*\1)?)*$/;

const invalidLink = (value) => nodeError(TypeError, 'ERR_INVALID_ARG_VALUE',
    `The argument 'hints' must be an array or string of format "</styles.css>; rel=preload; as=style". Received ${describe(value)}`);

function linkValue(link) {
    if (typeof link === 'string') {
        if (!LINK_VALUE.test(link)) throw invalidLink(link);
        return link;
    }
    if (!Array.isArray(link)) throw invalidLink(link);
    let value = '';
    for (let i = 0; i < link.length; i++) {
        if (link[i] === undefined || !LINK_VALUE.test(link[i])) throw invalidLink(link[i]);
        value += i === 0 ? link[i] : `, ${link[i]}`;
    }
    return value;
}

ServerResponse.prototype.writeEarlyHints = function writeEarlyHints(hints, cb) {
    if (hints === null || typeof hints !== 'object' || Array.isArray(hints)) {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "hints" argument must be of type object. Received ${describe(hints)}`);
    }
    if (hints.link === null || hints.link === undefined) return;
    const link = linkValue(hints.link);
    if (link.length === 0) return;
    if (INVALID_HEADER_CHAR.test(link)) throw nodeError(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in header content ["Link"]');
    const headers = { __proto__: null, Link: link };
    for (const key of Object.keys(hints)) if (key !== 'link') headers[key] = hints[key];
    this.writeInformation(103, headers, cb);
};

function beginParts(res) {
    const uws = res._uws;
    writeHead(res, uws);
    res._stream = newStream(-1);
    uws.beginWrite();
}

function writeAfterEnd(res, callback) {
    const err = nodeError(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end');
    process.nextTick(() => {
        if (typeof callback === 'function') callback(err);
        /* as in Node, no error event once the response is closed: the client decides when that is */
        if (!res.destroyed) res.emit('error', err);
    });
}

ServerResponse.prototype.write = function write(chunk, encoding, callback) {
    if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
    }
    validateChunk(chunk);
    if (this._ended) {
        writeAfterEnd(this, callback);
        return false;
    }
    /* as Node, which writes nothing once the connection is gone, and says so to the callback. (The callbacks of the parts that
     * wait are told of a client that left before the response is destroyed, see aborted()) */
    if (this._aborted || this.destroyed) {
        if (typeof callback === 'function') process.nextTick(callback, nodeError(Error, 'ERR_STREAM_DESTROYED', 'Cannot call write after a stream was destroyed'));
        return false;
    }
    if (!this._headerSent) this._implicitHeader();
    if (this._timeout !== null) this._timeout.refresh();
    if (this._utf8Head === undefined && this._hasBody()) {
        this._utf8Head = typeof chunk === 'string' && (!encoding || encoding === 'utf8') && (chunk.length === 0 || !nodeChunked(this, false));
    }
    if (!this._hasBody() || this._uwsDone || chunk.length === 0) {
        if (typeof callback === 'function') process.nextTick(callback);
        return true;
    }
    const stream = this._stream;
    if (stream !== null && (stream.pending !== null || stream.queue.length !== 0)) {
        /* throws on an encoding there is not in this call, not when it is its turn */
        chunk = bodyOf(chunk, encoding);
        queueOf(stream).push(chunk);
        stream.held += bytesIn(chunk, undefined);
        this._needDrain = true;
        if (typeof callback === 'function') callbacksOf(stream).push(callback);
        return false;
    }
    let ok;
    if (isGathered(this, chunk)) ok = gatherPart(this, chunk, encoding);
    else if (isQueuedByUws(stream)) ok = this._uws.writeParts(undefined, undefined, false, false, undefined, bodyOf(chunk, encoding));
    else ok = corked(this, writePart, chunk, encoding);
    if (typeof callback === 'function') {
        if (ok) process.nextTick(wrote, this, callback);
        else callbacksOf(this._stream).push(callback);
    }
    if (!ok) {
        this._needDrain = true;
        this._stream.held += bytesIn(chunk, encoding);
    }
    return ok;
};

/* A part that uWS took is on its way with one behind it in the same tick: when that one waits, both callbacks do */
function wrote(res, callback) {
    const stream = res._stream;
    if (stream.waiting && !res._uwsDone) callbacksOf(stream).splice(stream.early++, 0, callback);
    else callback();
}

/* Snapshot the size before a buffer can be detached, without invoking a user-defined length getter. */
const byteLengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;
const bytesIn = (chunk, encoding) => (typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : byteLengthOf.call(chunk));

/* Whether an end() with a body makes the head: not on a response that is destroyed. req.destroy() does not count until the
 * tick after, as with Node, where that long nothing but the socket knows of it */
const headsEnd = (res) => !res.destroyed || (res._errored === null && !res._aborted);

ServerResponse.prototype.end = function end(chunk, encoding, callback) {
    if (typeof chunk === 'function') {
        callback = chunk;
        chunk = undefined;
        encoding = undefined;
    } else if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
    }
    if (chunk) {
        if (this._ended) {
            writeAfterEnd(this, callback);
            return this;
        }
        validateChunk(chunk);
    } else if (this._ended) {
        if (typeof callback === 'function') {
            if (this.writableFinished) {
                callback(nodeError(Error, 'ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished'));
            } else {
                if (this._stream !== null && this._stream.ending) keepEndCallback(this._stream, callback);
                this.once('finish', callback);
            }
        }
        return this;
    }
    if (this._utf8Head === undefined) {
        /* the head stored now has the length of the body, one stored before has not */
        this._utf8Head = typeof chunk === 'string' && chunk.length !== 0 && (!encoding || encoding === 'utf8')
            && this._hasBody() && !nodeChunked(this, !this._headerSent);
    }
    /* as Node, which makes the head for an end() without a body even when the connection is gone */
    if (!this._headerSent && (!chunk || headsEnd(this))) {
        if (typeof chunk === 'string') {
            this._endChunk = encoding && encoding !== 'utf8' && encoding !== 'utf-8' ? Buffer.byteLength(chunk, encoding) : chunk;
        } else {
            this._endChunk = chunk ? byteLengthOf.call(chunk) : 0;
        }
        this._implicitHeader();
    }
    /* throws on an encoding there is not as Node does: at once, and with the response still open */
    if (chunk && encoding && encoding !== 'utf8' && !this.destroyed && this._hasBody()) chunk = bodyOf(chunk, encoding);
    if (typeof callback === 'function') this.once('finish', callback);
    this._ended = true;
    /* nothing goes out on a connection that was destroyed, and 'prefinish' comes, but no 'finish': its 'close' ends the
     * response, see socketClosed() */
    if (this._aborted || (this._socket !== null && this._socket._destroyed)) {
        if (this._events !== undefined && this._events.prefinish !== undefined) this.emit('prefinish');
        return this;
    }
    if (isBun && this._heldEnd === null && waitsForBody(this)) {
        this._heldEnd = [chunk, encoding, this._tagging, new AsyncResource('uWS.HttpResponse')];
        /* read or not, all of it has to come now: onBody pauses it no more */
        if (!this._uwsDone) this._uws.resume();
        return this;
    }
    keepClient(this);
    /* uWS reads on with the end of the response: onBody pauses the rest of the body again */
    if (this.req !== undefined) readOn(this.req);
    const stream = this._stream;
    if (stream === null) {
        /* writeEnd() corks what takes more than one call; respond() corks itself, and needs no cork() of its own, a call into
         * the addon and one back into JavaScript, most of what an answer that comes after the handler costs more */
        if (!this._uwsDone && !(isKept(chunk) || isBun ? corked(this, isKept(chunk) ? writeKept : writeEnd, chunk, encoding) : writeEnd(this, chunk, encoding))) return endLater(this, callback);
    } else if (stream.pending !== null || stream.queue.length !== 0 || isHeld(stream)) {
        /* the rest goes when uWS has sent what it holds */
        stream.endChunk = chunk && bodyOf(chunk, encoding);
        return endLater(this, callback);
    } else if (stream.gathered !== null && stream.length < 0 && this._trailer === '' && !this._uwsDone && !isLarge(chunk)) {
        endGathered(this, chunk, encoding);
    } else if (!this._uwsDone && !corked(this, endParts, chunk, encoding)) {
        return endLater(this, callback);
    }
    finished(this);
    return this;
};

/* The methods above as they are, for the encoder of express.compression() (lib/compression.js). On a response that has
 * one, its methods come first: so they need not be set on the response, where res.send() and res.sendFile() would take
 * them for those of somebody who wants to see the body */
const plain = { writeHead: ServerResponse.prototype.writeHead, write: ServerResponse.prototype.write, end: ServerResponse.prototype.end };

/* (_encoder is undefined on a response of node:http under Bun, where the layer's constructor never ran) */
ServerResponse.prototype.writeHead = function writeHead(statusCode, reason, headers) {
    return this._encoder == null ? plain.writeHead.call(this, statusCode, reason, headers) : this._encoder.writeHead(statusCode, reason, headers);
};
const ownWriteHead = ServerResponse.prototype.writeHead;

ServerResponse.prototype.write = function write(chunk, encoding, callback) {
    return this._encoder == null ? plain.write.call(this, chunk, encoding, callback) : this._encoder.write(chunk, encoding, callback);
};

ServerResponse.prototype.end = function end(chunk, encoding, callback) {
    return this._encoder == null ? plain.end.call(this, chunk, encoding, callback) : this._encoder.end(chunk, encoding, callback);
};
const ownEnd = ServerResponse.prototype.end;

/* end() with a part of the body still to go: onWritable() ends it. 'prefinish' is emitted now, as Node's end() emits it.
 * When the client leaves before that, there is no 'finish', but the callback of end() is told, see aborted() */
function endLater(res, callback) {
    res._stream.ending = true;
    if (typeof callback === 'function') keepEndCallback(res._stream, callback);
    /* of a file that is being sent by fileSent() */
    if (res._stream.pending !== FILE && res._events !== undefined && res._events.prefinish !== undefined) res.emit('prefinish');
    return res;
}

/* For cancelWrites() */
function keepEndCallback(stream, callback) {
    (stream.endCallbacks ??= []).push(AsyncResource.bind(callback));
}

/* Under Bun nothing more comes of a body once the response is complete. The end of the response waits for one with a
 * Content-Length of up to 1 MB, when the stream of the request is there, or may be when its handler returns: so much
 * can be kept for a reader that does not read on */
function waitsForBody(res) {
    const req = res.req;
    if (req === undefined || req.complete || req.method === 'GET' || !(req._streaming || current === res)) return false;
    const length = req._uwsReq !== null ? req._uwsReq.getHeader('content-length') : req.headers['content-length'];
    return length > 0 && length <= 1024 * 1024;
}

/* What end() held back, with what endTagged() had told it and the AsyncLocalStorage it ran in: null before, false after */
ServerResponse.prototype._heldEnd = null;

function endHeld(res) {
    const [chunk, encoding, tag, scope] = res._heldEnd;
    res._heldEnd = res._ended = false;
    res._tagging = tag;
    try {
        scope.runInAsyncScope(plain.end, res, chunk, encoding);
    } finally {
        res._tagging = NOT_TAGGING;
    }
}

/* Has uWS send the body from a file: length bytes of it from offset on. Returns false, with the response as it was,
 * where it cannot (on Windows; under Bun where Bun would not send the head as it is, see src/bun.js, with a timeout,
 * as Bun tells nothing of how far it is, or before the request body is whole, which Bun drops once it has the
 * response), where somebody would miss the stream (a middleware that patched write() or end(), a listener of 'pipe'),
 * when the body is not those bytes, and when the file does not open. sent() is called when it is out; when the
 * connection closes before, the response is aborted. isEndHeard is whether that is told to anybody: where nobody is, Bun
 * may send more, see src/bun.js */
ServerResponse.prototype._sendFile = function _sendFile(path, offset, length, sent, isEndHeard) {
    const uws = this._uws;
    if (uws.respondWithFile === undefined || process.platform === 'win32'
        || (isBun && (this._timeout !== null || (this.req !== undefined && !this.req.complete)))
        || this.write !== ServerResponse.prototype.write || this.end !== ServerResponse.prototype.end || this.listenerCount('pipe') !== 0
        || (this._encoder !== null && !this._encoder.passes())
        || this._uwsDone || !this._hasBody() || streamLength(this) !== length) return false;
    if (this.writeHead !== ServerResponse.prototype.writeHead) {
        /* on-headers calls its listeners once: for the head of the error, when the file cannot be read */
        try {
            const { accessSync, constants } = require('fs');
            accessSync(path, constants.R_OK);
        } catch {
            return false;
        }
    }
    const message = this.statusMessage;
    this._implicitHeader();
    keepClient(this);
    /* what onBody held back of the body is read on, as in end() */
    if (this.req !== undefined) readOn(this.req);
    try {
        /* asked again: a listener of on-headers may have changed it */
        if (this._hasBody() && streamLength(this) === length && uws.respondWithFile(statusLine(this), headerLines(this, uws, true), path, offset, length, closesConnection(this), (ok) => {
            if (!ok) return;
            this._uwsDone = true;
            process.nextTick(fileSent, this, sent);
        }, isEndHeard)) {
            const stream = this._stream = newStream(length);
            stream.pending = FILE;
            stream.waiting = true;
            return true;
        }
    } catch {
        /* the file does not open: the stream that is tried then says why */
    }
    /* nothing is written yet, and an error has a head of its own */
    this._headerSent = false;
    this._head = null;
    this._headerText = null;
    this.statusMessage = message;
    return false;
};

/* What end(chunk) comes to for a part of the bytes that uWS.readFile() lends to its callback, which is running. False when
 * something may see the body go, or do more with it than send it */
ServerResponse.prototype._endLent = function _endLent(offset, length) {
    const code = this.statusCode;
    if ((code !== 200 && code !== 206) || this.end !== ownEnd || !isUntouched(this) || this._uwsDone || this._aborted
        || this._stream !== null || this._utf8Head === true || ownerOf(this) !== this || !this._hasBody()
        || this._trailer !== '' || this._fieldNames & (TRANSFER_ENCODING | TRAILER)) return false;
    this._utf8Head = false;
    this._endChunk = length;
    this._implicitHeader();
    this._ended = true;
    keepClient(this);
    if (this.req !== undefined) readOn(this.req);
    leaveTimeout(this);
    this._uws.respondWithLent(givenStatus(this), headerLines(this, this._uws, true), offset, length, closesConnection(this));
    this._uwsDone = true;
    finished(this);
    return true;
};

function fileSent(res, sent) {
    res._ended = true;
    finished(res);
    sent();
}

/* Whether the response of the uWS handler that is running ended in it, when no one listened to it yet. Not the response
 * itself: V8 notes each young object that a variable of a module is set to, for the next collection */
let isDeferred = false;

/* The response is out: 'prefinish' now, as Node's end() emits it. If it ended in the uWS handler that
 * is running and no one listens, the rest when the handler returns, for what listens by then */
function finished(res) {
    settle(res);
    /* A listener can still be added after end(). release checks again when
     * the handler returns, before marking this response finished. While it runs, no body is parked or awaited
     * without a stream, or the place of one. */
    const request = res.req;
    if (current === res && res._events === undefined && request !== undefined && request._streaming === false) {
        isDeferred = true;
        return;
    }
    finishWithBodyOrEvents(res, request);
}

function finishWithBodyOrEvents(res, req) {
    /* then the response itself is out as well, see attachLate() */
    if (current !== res && isCurrent(res)) current._uwsDone = current._settled = true;
    /* nobody is told of a client that leaves after the response: who waits for the body reads it as a stream then */
    if (req !== undefined && (req._awaited !== null || (req._streaming === false && hasParked(req)))) {
        /* a whole parked body that nobody looked at, where the response finishes now and nobody is told: the stream that
         * dump() reads and drops is made only for one who looks before the second tick from now, see startReadable(); then the
         * body is dropped, and a stream made later is one that ended so */
        if (req._parkedBody !== null && req._awaited === null && res._events === undefined && current !== res) {
            req._parkedLate = true;
            process.nextTick(dropParkedLater, req);
        } else {
            startReadable(req);
        }
    }
    if (current === res && res.req._streaming) res.req._scope = new AsyncResource('uWS.HttpRequest');
    const events = res._events;
    if (events === undefined) {
        if (current === res) isDeferred = true;
        else finish(res);
        return;
    }
    if (events.prefinish !== undefined) res.emit('prefinish');
    finish(res);
}

/* (a tick later, where a look in the next tick still sees the body flow by, as with Node's server) */
const dropParkedLater = (req) => process.nextTick(dropParked, req);

function dropParked(req) {
    req._parkedLate = false;
    if (req._streaming === false) req._parkedBody = null;
}

/* 'finish', then 'close' on a later tick, as Node's server emits them, after it dropped what the
 * application did not read of the request. With no one listening, all at once */
function finish(res) {
    if (res._stream !== null) callBack(res);
    if (res._events === undefined) {
        res._finished = true;
        res._closed = turn();
        dump(res.req);
    } else {
        process.nextTick(emitFinish, res);
    }
}

/* The callback that is running, as a number other than 0. All jobs of promises are one, and on Bun, which does not tell, none */
const turn = isBun ? () => true : () => -1 - (executionAsyncId() | 0);

/* Who called end() may listen behind it in the same callback: then 'finish' and 'close' come as if one had listened before */
for (const name of ['on', 'addListener', 'prependListener']) {
    const add = EventEmitter.prototype[name];
    ServerResponse.prototype[name] = function (event, listener) {
        if ((event === 'finish' || event === 'close') && typeof this._closed === 'number' && this._closed === turn()) {
            this._finished = this._closed = false;
            process.nextTick(emitFinish, this);
        }
        return add.call(this, event, listener);
    };
}

function emitFinish(res) {
    if (res._closed) return;
    res._finished = true;
    const { req } = res;
    /* (what is in the place of resume() is called by now, as by the dump of Node's server) */
    if (req !== undefined && req._parkedTaken && req._streaming === false && req.resume !== resume) startReadable(req);
    else dump(req);
    process.nextTick(emitClose, res);
    res.emit('finish');
}

function emitClose(res) {
    if (res._closed) return;
    res._closed = true;
    res.emit('close');
}

/* The rest of the body is read and dropped, and the request ends. One that was never read has nothing
 * to drop and no one to tell, one whose body was taken was read; but for one that had come before, see park(), or was empty */
function dump(req) {
    if (req === undefined) return;
    if (req._taken !== NOT_TAKEN) dumpTaken(req);
    else if (req._streaming && !isRead(req)) req._dump();
}

/* (apart, so that dump(), which every response runs, stays small) */
function dumpTaken(req) {
    if (req._consuming || (!req._parkedTaken && req._bodyStarted)) return;
    /* (a tool that has put its own resume() on the request sees the call) */
    if (req._streaming !== true && !req._parkedTaken && !isPlain(req)) startReadable(req);
    if (req._streaming === true) req._dump();
}

/* Whether someone reads the stream of the request, or is about to, as Node's server decides it */
const isRead = (req) => req._consuming || req._readableState.resumeScheduled;

/* Node 22 finishes a response with the write that ends it: writableFinished says so before 'finish', and one that ends
 * with its request closes before it. Over TLS that write takes longer, and it is as in the later versions */
const finishesFirst = BEFORE_NODE_24 ? (res) => res._server !== null && !res._server._ssl : () => false;

/* The request no longer counts as in flight for Server.close() */
function settle(res) {
    if (res._settled) return;
    res._settled = true;
    if (res._timeout !== null) {
        clearTimeout(res._timeout);
        res._timeout = null;
    }
    if (!isBun && res._socket !== null && res._socket._response === res) res._socket._response = null;
    if (res._server !== null) res._server._requestDone();
}

/* The callbacks of what was not sent, as Node calls them when the connection closes */
function cancelWrites(stream) {
    if (stream.callbacks.length === 0 && stream.endCallbacks === null) return;
    const callbacks = [...stream.callbacks, ...stream.endCallbacks ?? []];
    stream.callbacks = NONE;
    const err = Object.assign(new Error('write ECANCELED'), { errno: -require('os').constants.errno.ECANCELED, code: 'ECANCELED', syscall: 'write' });
    for (const callback of callbacks) callback(err);
}

/* The client went away before the response was out */
function aborted(res) {
    if (res._aborted || res._closed) return;
    res._aborted = true;
    res._uwsDone = true;
    settle(res);
    const socket = res._socket;
    if (socket !== null) socket._destroyed = true;
    if (res._stream !== null && !res._finished) (res._stream.scope ?? outside).runInAsyncScope(cancelWrites, undefined, res._stream);
    const req = res.req;
    if (req !== undefined && req._response === res) {
        if (req._streaming) {
            if (!req.destroyed) req.destroy(nodeError(Error, 'ECONNRESET', 'aborted'));
        } else {
            req.aborted = true;
        }
    }
    res._closed = true;
    if (res._events !== undefined) res.emit('close');
    /* after it: Node's server listens to its sockets first, so the response closes before what the application hears of the socket */
    if (socket !== null) emitSocketClose(socket);
}

/* Whether it is res.destroy() that destroys the socket */
let byResponse = false;

/* (A connection stays open after a response that has finished, as it goes on with the next, Node's too) */
ServerResponse.prototype.destroy = function destroy(err) {
    if (this._finished) return this;
    /* (req.destroy() before it does not count, as for headsEnd()) */
    if (this._errored === null && !this._aborted && !(isBun ? this._ended : this._closed)) this._errored = err;
    byResponse = true;
    try {
        socketOf(this).destroy(err);
    } finally {
        byResponse = false;
    }
    return this;
};

ServerResponse.prototype.setTimeout = function setTimeout(msecs, callback) {
    if (callback) this.on('timeout', callback);
    socketOf(this).setTimeout(msecs);
    return this;
};

ServerResponse.prototype.cork = function cork() {};
ServerResponse.prototype.uncork = function uncork() {};

/* As Node's, which hands its socket to a trace first */
ServerResponse.prototype._finish = function _finish() {
    this.emit('prefinish');
};

/* node:http's own writing, which the layer does with uWS */
for (const name of ['_send', '_writeRaw', '_storeHeader', '_flush', '_flushOutput', 'assignSocket', 'detachSocket']) {
    ServerResponse.prototype[name] = function () {
        throw nodeError(Error, 'ERR_METHOD_NOT_IMPLEMENTED', `The ${name}() method is not implemented`);
    };
}

/* Node's, the same for every response here */
ServerResponse.prototype.writable = true;
ServerResponse.prototype.useChunkedEncodingByDefault = true;
ServerResponse.prototype.strictContentLength = false;
/* set on each response; here for an object made of express.response alone */
ServerResponse.prototype._owner = null;
ServerResponse.prototype._fields = new Fields();
ServerResponse.prototype._fieldNames = 0;
/* where Node's addTrailers() puts the lines it makes */
ServerResponse.prototype._trailer = '';

/* The head as Node renders it, once the head is out: middleware reads _header to know whether it is,
 * and some read what it says. Node's own fields follow those of the application: Date, Connection and
 * Keep-Alive, and the framing of the body, its Content-Length when the head went with end(), chunked else. To
 * HTTP/1.0 Node frames nothing */
function renderHead(res) {
    let head = `HTTP/1.1 ${statusLine(res)}\r\n`;
    for (const field of listed(res)) head += linesOf(field.known, valueIn(res, field));
    const names = res._fieldNames;
    if (res.sendDate && !(names & DATE)) head += `Date: ${new Date().toUTCString()}\r\n`;
    if (!(names & CONNECTION)) {
        const close = closesAsAsked(res);
        head += close ? 'Connection: close\r\n' : 'Connection: keep-alive\r\n';
        const value = close || names & KEEP_ALIVE || res._server === null ? '' : keepAlive(res._server);
        if (value !== '') head += `Keep-Alive: ${value}\r\n`;
    }
    const ancient = res.req !== undefined && isAncient(res.req);
    if (!ancient && !(names & (CONTENT_LENGTH | TRANSFER_ENCODING)) && res._hasBody()) {
        const chunk = res._endChunk;
        if (chunk === undefined || names & TRAILER) head += 'Transfer-Encoding: chunked\r\n';
        else head += `Content-Length: ${typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk}\r\n`;
    }
    return head + '\r\n';
}

Object.defineProperties(ServerResponse.prototype, {
    _header: { configurable: true, get() { return this._headerSent ? (this._headerText ??= renderHead(this)) : null; } },
    headersSent: { configurable: true, get() { return this._headerSent; } },
    finished: { configurable: true, get() { return this._ended; } },
    writableEnded: { configurable: true, get() { return this._ended; } },
    writableFinished: { configurable: true, get() { return this._finished || (finishesFirst(this) && this._ended && this._uwsDone); } },
    writableNeedDrain: { configurable: true, get() { return this._needDrain && !this._ended && !this.destroyed; } },
    /* the bytes of the parts that wait, each until all of it is out */
    writableLength: { configurable: true, get() { return this._stream === null || this._uwsDone ? 0 : this._stream.held + (this._stream.gathered === null ? 0 : this._stream.gatheredLength); } },
    /* Writable.toWeb() sizes its queue from this, without needing a socket to be made. */
    writableHighWaterMark: { configurable: true, get() { return this._server?.highWaterMark ?? DEFAULT_HIGH_WATER_MARK; } },
    writableObjectMode: { configurable: true, get() { return false; } },
    writableCorked: { configurable: true, get() { return 0; } },
    destroyed: { configurable: true, get() { return this._closed !== false || (this._socket !== null && this._socket.destroyed); } },
    closed: { configurable: true, get() { return this._closed !== false; } },
    errored: { configurable: true, get() { return this._errored; } },
    /* a body written in parts with no length, or one that ended in chunks all the same */
    chunkedEncoding: {
        configurable: true,
        get() {
            if (this._stream !== null) return this._stream.length < 0;
            return this._ended && this._hasBody() && endsChunked(this);
        },
        set(value) {
            ownProperty(this, 'chunkedEncoding', value);
        },
    },
    /* uWS closes the connection after the response when the request asked for it */
    shouldKeepAlive: {
        configurable: true,
        get() {
            if (this._keepAlive !== undefined) return this._keepAlive;
            const connection = this.req === undefined ? undefined : this.req.headers.connection;
            return typeof connection !== 'string' || !CONNECTION_CLOSE.test(connection);
        },
        set(value) {
            this._keepAlive = value;
        },
    },
    socket: {
        configurable: true,
        get() {
            return socketOf(this);
        },
        set(value) {
            this._socket = value;
        },
    },
    connection: {
        configurable: true,
        get() {
            return socketOf(this);
        },
        set(value) {
            this._socket = value;
        },
    },
});

/* The client of a request left before its response was out: called by uWS, with the request where it knows of tellAborted() */
IncomingMessage.prototype._uwsLeft = function clientLeft(req) {
    const res = req._response;
    /* while uWS has what it collected */
    if (req._awaited !== null) startReadable(req);
    /* that of a socket that was destroyed comes with its 'close', see socketClosed() */
    if (res._socket === null || res._socket._error === undefined) aborted(res);
};

const onAbortedOf = (req) => () => req._uwsLeft(req);

/* Called when the uWS handler returns and the response is still open: what is still needed of the
 * uWS req is copied, and uWS is told to keep the response and the body */
function attachLate(req, res, uwsReq) {
    if (res._heldEnd && !req._streaming) {
        endHeld(res);
        release(req);
        return;
    }
    if (req._ancient === undefined) isAncient(req);
    if (req._joinedHeaders === null) keepHeaders(req);
    req._uwsReq = null;
    if (res._uwsDone) return;
    const uws = res._uws;
    if (closedDuring?.deref() === res && uws.getConnection() === undefined) {
        res._uwsDone = true;
        process.nextTick(aborted, res);
        return;
    }
    if (isBun) uws.onAborted(onAbortedOf(req));
    else uws.tellAborted(req);
    if (!req.complete) {
        if (hasBody(req)) {
            receive(req, uwsReq);
        } else {
            const isUnmade = req._awaited !== null && staysUnmade(req);
            req.complete = true;
            if (isUnmade) process.nextTick(readableEmpty, req);
            else if (req._streaming) req.push(null);
        }
    }
}

/* Called when the uWS handler returns with the response sent, which it is if it ended there. uWS has the
 * request until then only: headers nobody read yet are kept now, for a listener of 'finish' (a logger) or a
 * timer that asks later */
function release(req) {
    const uwsReq = req._uwsReq;
    if (req._ancient === undefined) isAncient(req);
    if (req._joinedHeaders === null) keepHeaders(req);
    req._uwsReq = null;
    const res = isDeferred ? req._response : null;
    isDeferred = false;
    /* _serve inlines this: what most responses need is here, the rest is not called */
    if (req._streaming || (res !== null && res._events !== undefined)) {
        inScope(req, releaseRest, req, res, uwsReq);
    } else {
        /* nobody looked at the body: uWS drops it */
        req.complete = true;
        if (res !== null) {
            res._finished = true;
            res._closed = true;
        }
    }
}

const NO_BYTES = new Uint8Array(0);

/* A stream of the request gets its body when the response is out, too, as Node's does: whoever reads it gets all
 * of it, else dump() drops it. And the response that ended in the handler finishes */
function releaseRest(req, res, uwsReq) {
    if (!req._streaming) {
        req.complete = true;
    } else if (!req.complete) {
        if (uwsReq.getBody(NO_BYTES) === 0 || (isBun && !isRead(req) && !req._readableState.readableListening)) {
            req.complete = true;
            req.push(null);
        } else if (!isBun) {
            receive(req, uwsReq);
        } else {
            /* its reader gets none of it (see waitsForBody), and no 'end' that says it got all */
            process.nextTick(cutOff, req);
        }
    }
    if (res !== null) finish(res);
}

/* What the final handler answers the request with whose handler runs, once that has returned, and the context of
 * asynchronous storage that it was made in */
let held = null;
let heldScope = null;

/* The npm module writes its answer when the request is read, not before next() returns: until then the headers can be
 * set, and the handler can answer itself. So that it is, without the turn of the event loop that would take */
function answerAfterHandler(res, answer) {
    if (!isCurrent(res)) {
        process.nextTick(answer);
    } else if (held === null) {
        held = answer;
        /* AsyncResource.bind() costs eight times as much */
        heldScope = new AsyncResource('uWS.HttpResponse');
    }
}

function answerHeld() {
    const answer = held;
    const scope = heldScope;
    held = heldScope = null;
    try {
        scope.runInAsyncScope(answer);
    } catch (err) {
        /* uncaught, as there. What is behind the handler has to run */
        process.nextTick(() => {
            throw err;
        });
    }
}

/* At the begin of a handler the response and the request of uWS, at its end null */
function setCurrent(res, uwsReq) {
    if (res === null && held !== null) answerHeld();
    current = res;
    if (res !== null) givenRequest = uwsReq;
}

/* The connection of the request whose handler is running, or what it left, undefined when none is */
function givenConnection() {
    try {
        return givenRequest?.getConnection();
    } catch {
        /* uWS has taken the request back */
        return undefined;
    }
}

/* Calls close, which closes connections of a server. When it may be the handler of one that wants it, then as soon as
 * that is over: a connection that closes before loses the answer it was given */
function closeWhenSent(close) {
    const isAnswered = current !== null ? current._uwsDone : givenConnection() !== undefined || givenPart?.detached === false || (!isBun && isTellingOfBody());
    if (isAnswered) setImmediate(close);
    else close();
}

/* Destroys the connection whose handler is running, if it is one of the server: the answers to the requests before in the
 * same read are sent with that */
function destroyCurrent(server) {
    if (current !== null && current._server === server) socketOf(current).destroy();
}

function noteClose() {
    /* This may be the last connection to close. Do not keep its request alive. */
    closedDuring = current === null ? null : new WeakRef(current);
}

module.exports = {
    validateHeaderName,
    validateHeaderValue,
    addressOf,
    peerOf,
    peerCertificate,
    IncomingMessage,
    ServerResponse,
    keyOf,
    CONDITIONAL,
    WITH_BODY,
    skipHeaders,
    trustsSocket,
    hasNo,
    declaredBody,
    Declared,
    draining,
    isPlain,
    conditionsOf,
    requestType,
    responseType,
    attachLate,
    release,
    readOn,
    setCurrent,
    answerAfterHandler,
    closeWhenSent,
    destroyCurrent,
    setIdleTimeout,
    seconds,
    keepAlive,
    socketOn,
    socketToUpgrade,
    rawHeadersOf,
    assignConnection,
    Socket,
    noteClose,
    linkNodeHttp,
    endTagged,
    sendsTagged,
    countLater,
    mayCount,
    endCounted,
    fieldsOf,
    isCopied,
    takeCopySpace,
    leaveCopySpace,
    hasPlainHeaders,
    typeBody,
    addValue,
    addValues,
    setValid,
    requestField,
    bunField,
    plain,
    hasValidators,
    isNew,
    kShapeMode,
};
