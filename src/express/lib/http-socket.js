'use strict';

/* What req.socket and res.socket are: the classes of express/http.js for them, which gives them its own names, and loads
 * this file when the first socket is asked for, see typesOf() there: a server whose handlers never look at one starts sooner
 * and is smaller without. (In parentheses, for V8 to compile it in one go: it is called once, at once) */
module.exports = (function (
    DEFAULT_HIGH_WATER_MARK, EventEmitter, addressOf, bunPeerOf, callbacksOf, coldFields, endHeld, flushGathered, isBun,
    isCurrent, isLoopback, nodeError, peerCertificate, peerOf, process, setIdleTimeout, socketClosed, socketTimedOut,
    currentOf, isByResponse
) {
    /* The one of the runtime, also where a program has put another in its place for require() */
    let net;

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
            if (res && currentOf() !== res) flushGathered(res);
            const uws = this._uws;
            this._destroyed = true;
            this._error = err ?? null;
            if (res && !res._uwsDone) {
                res._uwsDone = true;
                if (isCurrent(res)) currentOf()._uwsDone = true;
                /* The close() of the connection sends what waits, which are the answers to the requests before in the same read.
                 * As in Node, nothing is sent of what the handler has written just now, but by res.destroy() behind such answers.
                 * uWS has no such response where an object made of it has ended it, see flushGathered() */
                const wroteNow = isCurrent(res) && res._stream !== null;
                try {
                    if (uws === null) res._uws.close();
                    else uws.close(wroteNow, isByResponse());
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

    /* (whether end() was called, and destroy(), with what: null for nothing; whether 'close' was emitted) */
    coldFields(Socket.prototype, { _paused: false, _ended: false, _error: undefined, _closed: false });
    /* Accepted HTTP sockets carry bytes. The layer serves only the default
     * duplicate-header policy and hands request limits back to node:http. */
    coldFields(Socket.prototype, { connecting: false, allowHalfOpen: true, readableObjectMode: false, writableObjectMode: false, readableEncoding: null });
    /* As https.Server makes them */
    if (!isBun) coldFields(TLSSocket.prototype, { allowHalfOpen: false });

    return { Socket, TLSSocket };
});
