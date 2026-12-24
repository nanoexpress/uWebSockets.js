'use strict';

/* The 'upgrade' event of the server: a request that asks for another protocol on its connection goes to the
 * listeners as (req, socket, head), and not to the application; and its 'connect' event, the same for CONNECT, which asks
 * for a connection to another host. uWS takes the connection out of HTTP then (res.upgradeRaw()), and gives every byte that
 * comes from there on.
 *
 * The socket is a Duplex over that, and inherits the rest from net.Socket, or over TLS from tls.TLSSocket: the
 * methods of those that ask _getpeername() and _getsockname(), or only what a stream has, work on it as they are. It is
 * the socket the connection had, made one of these in place: who has it from 'connection' or from a request before goes on
 * with it. Loaded with the first request of this kind */

const { Duplex } = require('stream');
const {
    IncomingMessage, ServerResponse, requestType, responseType, release, readOn, socketOn, spelledHeaders, addressOf, peerCertificate, validateHeaderName, validateHeaderValue,
} = require('./http');

/* As the listeners of node:http get it: not a request of the application */
const Request = requestType(IncomingMessage.prototype);
const Response = responseType(ServerResponse.prototype);

/* Node 26 reads the body of a request that asks for an upgrade, and gives the listener what is behind it. The versions
 * before give it everything behind the headers */
const READS_BODY = Number.parseInt(process.versions.node, 10) >= 26;
const NO_BYTES = Buffer.alloc(0);
/* As uWS limits the trailers of other requests */
const MAX_TRAILERS = 16384;
/* The size of a chunk, with the extensions that uWS takes in other requests */
const CHUNK_SIZE = /^([0-9a-f]{1,8})(?:;[\w!#$%&'*+.^`|~-]+(?:=(?:"[^"\x00-\x08\x0a-\x1f]*"|[^";\x00-\x08\x0a-\x1f])*)?)*$/i;

/* Takes what came behind the headers of req by next(), hands its body to it, and is done with what is behind that. uWS has
 * checked the headers that say how long the body is. Throws at chunks that are none */
function* bodyReader(req) {
    let bytes = yield;
    function* part(length) {
        while (length > 0) {
            if (bytes.length === 0) bytes = yield;
            const taken = bytes.subarray(0, length);
            bytes = bytes.subarray(taken.length);
            length -= taken.length;
            if (taken.length !== 0 && !req.push(taken) && !req._paused) {
                req._paused = true;
                req._bodyFlow.pause();
            }
        }
    }
    function* line() {
        let end = bytes.indexOf('\r\n');
        while (end < 0 && bytes.length <= MAX_TRAILERS) {
            bytes = Buffer.concat([bytes, yield]);
            end = bytes.indexOf('\r\n');
        }
        if (end < 0 || end > MAX_TRAILERS) throw new RangeError('The line is too long');
        const text = bytes.latin1Slice(0, end);
        bytes = bytes.subarray(end + 2);
        return text;
    }
    if (req.headers['transfer-encoding'] === undefined) {
        yield* part(Number(req.headers['content-length']));
    } else {
        for (;;) {
            const [, size] = CHUNK_SIZE.exec(yield* line());
            if (Number.parseInt(size, 16) === 0) break;
            yield* part(Number.parseInt(size, 16));
            if ((yield* line()) !== '') throw new SyntaxError('The chunk is longer than its size');
        }
        const trailers = [];
        for (let field, length = 0; (field = yield* line()) !== '';) {
            length += field.length + 2;
            if (length > MAX_TRAILERS) throw new RangeError('The trailers are too long');
            const [start, name] = /^([^:]*):[ \t]*/.exec(field);
            let end = field.length;
            while (end > start.length && (field[end - 1] === ' ' || field[end - 1] === '\t')) end--;
            const value = field.slice(start.length, end);
            validateHeaderName(name);
            validateHeaderValue(name, value);
            /* who merges the trailers into the headers must not find another length there */
            if (/^(?:content-length|transfer-encoding)$/i.test(name)) throw new SyntaxError(`${name} is no trailer`);
            trailers.push(name, value);
        }
        if (trailers.length !== 0) req.rawTrailers = trailers;
    }
    req.complete = true;
    readOn(req);
    if (req._streaming) req.push(null);
    return bytes;
}

function systemError(syscall, code) {
    const err = new Error(`${syscall} ${code}`);
    err.code = code;
    err.syscall = syscall;
    return err;
}

/* As when a handle of Node is closed, in a later phase of the loop: the write under way fails, then 'close' */
function closed(socket, hadError) {
    const writing = socket._writing;
    if (writing !== null) {
        socket._writing = null;
        writing.callback(systemError('write', 'ECANCELED'));
    }
    socket.emit('close', hadError);
}

/* write() of a socket that the end of the client ended, as net.Socket has it */
function writeAfterEnd(chunk, encoding, callback) {
    if (!this.writableEnded) return Duplex.prototype.write.call(this, chunk, encoding, callback);
    const err = new Error('This socket has been ended by the other party');
    err.code = 'EPIPE';
    if (typeof encoding === 'function') callback = encoding;
    if (typeof callback === 'function') process.nextTick(callback, err);
    this.destroy(err);
    return false;
}

/* Base: net.Socket or tls.TLSSocket */
function socketType(Base) {
    class UpgradedSocket extends Duplex {
        /* Has uWS give the connection, and calls opened(head) when it has, what came behind the body of req, or without one
         * all that came behind the request. In place of a constructor: called on the socket the connection had, see http.js,
         * whose fields for the server, the addresses, the timer and the bytes go on */
        _upgrade(uwsRes, req, opened) {
            const { _connection: connection, _serving: server } = this;
            /* as when a request comes: one set before the first goes on, else that of the server is set */
            const timeout = this._idle !== null && this._response === undefined ? this.timeout : server.timeout;
            clearTimeout(this._idle);
            this._idle = null;
            this._bytesRead = connection.getBytesRead();
            this._bytesWritten = connection.getBytesWritten();
            /* as Node has it: a TLS connection ends in both directions at once. 'close' takes an argument, so a
             * stream cannot emit it */
            Duplex.call(this, { allowHalfOpen: !server._ssl, emitClose: false });
            this.connecting = false;
            if (server._ssl) {
                /* as on the socket of other requests */
                this._certificate ??= connection.getX509Certificate();
                this.authorized = this._certificate !== '';
                this.on('end', () => {
                    this.write = writeAfterEnd;
                });
            }
            /* the socket of uWS: from the event on, until the connection is closed */
            this._connection = null;
            this._raw = null;
            /* reading stopped, as the stream has enough */
            this._held = false;
            /* what uWS did not take yet of a write, and the callback of an end that waits for it */
            this._writing = null;
            this._ending = null;
            /* the request, while its body is read */
            this._incoming = null;
            this._body = null;
            if (READS_BODY && req !== null && req.method !== 'CONNECT' && (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0)) {
                req.complete = false;
                req._bodyFlow = { pause: () => this._raw?.pause(), resume: () => this._raw?.resume() };
                this._incoming = req;
                this._body = bodyReader(req);
                this._body.next();
            }
            uwsRes.upgradeRaw({
                open: (raw, head) => {
                    /* since the handler returned, in a tick of shouldUpgradeCallback */
                    if (this.destroyed) {
                        raw.close();
                        return;
                    }
                    this._raw = raw;
                    if (timeout > 0) this.setTimeout(timeout);
                    const rest = this._readBody(Buffer.from(head));
                    if (!this.destroyed) opened(rest);
                },
                data: (raw, data) => {
                    this._bytesRead += data.byteLength;
                    this._unrefTimer();
                    const rest = this._readBody(Buffer.from(data));
                    if (rest.length !== 0 && !this.push(rest) && this._raw !== null) {
                        this._held = true;
                        raw.pause();
                    }
                },
                drain: () => {
                    this._unrefTimer();
                    if (this._writing !== null) this._flush();
                    else if (this._ending !== null) this._final(this._ending);
                },
                end: () => this._readEnd(),
                close: (raw, failed) => {
                    /* it was destroyed */
                    if (this._raw === null) return;
                    this._raw = null;
                    /* both ends ended: what is not read yet can still be */
                    if (!failed) this._readEnd();
                    /* once the client has ended, only a write can fail */
                    else this.destroy(this._readableState.ended ? systemError('write', 'EPIPE') : systemError('read', 'ECONNRESET'));
                },
            });
        }

        /* What is behind the body of the request in what came, if that is read. What is no body closes the connection: the
         * listener may have answered already */
        _readBody(bytes) {
            if (this._body === null) return bytes;
            try {
                const { done, value } = this._body.next(bytes);
                if (!done) return NO_BYTES;
                this._body = this._incoming = null;
                return value;
            } catch {
                this.destroy();
                return NO_BYTES;
            }
        }

        /* read(0) has 'end' emitted when there is nothing to read, also if nobody does */
        _readEnd() {
            this.push(null);
            this.read(0);
        }

        _read() {
            /* as in Node, who reads the socket alone gets behind the body */
            this._incoming?.resume();
            if (this._held && this._raw !== null) {
                this._held = false;
                this._raw.resume();
            }
        }

        _write(chunk, encoding, callback) {
            this._writing = { chunks: [chunk], length: chunk.length, callback };
            this._flush();
        }

        _writev(writes, callback) {
            const chunks = [];
            let length = 0;
            for (const { chunk } of writes) {
                chunks.push(chunk);
                length += chunk.length;
            }
            this._writing = { chunks, length, callback };
            this._flush();
        }

        /* uWS takes what there is room for, and says when there is room for more */
        _flush() {
            this._unrefTimer();
            const { chunks, length, callback } = this._writing;
            let taken = this._raw.write(chunks.length === 1 ? chunks[0] : chunks);
            let done = 0;
            while (done < chunks.length && taken >= chunks[done].length) taken -= chunks[done++].length;
            if (done < chunks.length) {
                chunks.splice(0, done);
                chunks[0] = chunks[0].subarray(taken);
                return;
            }
            this._writing = null;
            this._bytesWritten += length;
            callback();
        }

        /* (Node hears of the end it sent in a later phase of the loop as well) */
        _final(callback) {
            this._ending = null;
            if (this._raw.end()) setImmediate(callback);
            else this._ending = callback;
        }

        _destroy(err, callback) {
            clearTimeout(this._idle);
            this._sockname = null;
            const raw = this._raw;
            if (raw !== null) {
                this._raw = null;
                raw.close();
            }
            callback(err);
            /* the server's 'close' comes before that of the last socket */
            this._serving._upgradeClosed();
            setImmediate(closed, this, Boolean(err));
        }

        /* It only emits 'timeout', as that of net.Socket */
        setTimeout(msecs, callback) {
            if (this.destroyed) return this;
            clearTimeout(this._idle);
            this._idle = null;
            this.timeout = msecs;
            if (msecs > 0) {
                if (callback) this.once('timeout', callback);
                this._idle = setTimeout(() => this.emit('timeout'), msecs).unref();
            } else if (callback) {
                this.removeListener('timeout', callback);
            }
            return this;
        }

        /* Something came or went */
        _unrefTimer() {
            if (this._idle !== null) this._idle.refresh();
        }

        _getpeername() {
            const raw = this._raw;
            if (this._peername === null && raw !== null) this._peername = addressOf(raw.getRemoteAddressAsText(true), raw.getRemotePort());
            return this._peername ?? {};
        }

        _getsockname() {
            const raw = this._raw;
            if (this._sockname === null && raw !== null) this._sockname = addressOf(raw.getLocalAddressAsText(true), raw.getLocalPort());
            return this._sockname ?? {};
        }

        get pending() {
            return this._raw === null;
        }

        get bufferSize() {
            return this.writableLength;
        }

        get bytesRead() {
            return this._bytesRead;
        }

        get bytesWritten() {
            return this._bytesWritten + this.writableLength;
        }

        setNoDelay(enable = true) {
            this._raw?.setNoDelay(Boolean(enable));
            return this;
        }

        setKeepAlive(enable, initialDelay) {
            this._raw?.setKeepAlive(Boolean(enable), ~~(initialDelay / 1000));
            return this;
        }

        /* uWS closes a connection in order only */
        resetAndDestroy() {
            return this.destroy();
        }

        /* uWS cannot leave a connection out of what keeps the process alive */
        ref() {
            return this;
        }

        unref() {
            return this;
        }
    }
    Object.setPrototypeOf(UpgradedSocket.prototype, Base.prototype);
    if (Base.prototype.getPeerCertificate !== undefined) {
        UpgradedSocket.prototype.getPeerCertificate = function getPeerCertificate() {
            return peerCertificate(this._certificate);
        };
    }
    return UpgradedSocket;
}

let Socket = null;
let TLSSocket = null;

/* Emits 'upgrade' for a request that asks for one, or 'connect' for CONNECT, once its handler returned: uWS has what came
 * behind it then. Returns false if shouldUpgradeCallback says that it goes to the application */
function upgrade(server, uwsRes, uwsReq, method) {
    const res = new Response(uwsRes, server, false);
    /* as in Node, it is not in flight on the socket */
    res._settled = true;
    const req = new Request(uwsReq, res, method, uwsReq.getFullUrl());
    release(req);
    req.upgrade = true;
    const event = method === 'CONNECT' ? 'connect' : 'upgrade';
    /* (a server of node:http has it since Node 22.21 and 24.9) */
    const { _front: front } = server;
    if (event === 'upgrade' && !(front.shouldUpgradeCallback ?? server.shouldUpgradeCallback).call(front, req)) return false;
    res._uwsDone = true;
    const connection = uwsReq.getConnection();
    /* shouldUpgradeCallback may have closed it */
    if (connection === undefined) return true;
    const socket = socketOn(connection, server);
    if (socket.destroyed) {
        connection.close();
        return true;
    }
    const Type = server._ssl
        ? TLSSocket ??= socketType(require('tls').TLSSocket)
        : Socket ??= socketType(require('net').Socket);
    Object.setPrototypeOf(socket, Type.prototype);
    socket._upgrade(uwsRes, req, (head) => {
        if (!front.emit(event, req, socket, head)) socket.destroy();
    });
    server._upgrades++;
    req.socket = socket;
    return true;
}

/* The connection goes to node:http, which reads it as any stream that a program emits 'connection' with: with a request that
 * nobody has seen yet, or without one (null) when it has just opened */
function giveToNode(server, uwsRes, uwsReq) {
    const socket = socketOn(uwsRes.getConnection(), server);
    Object.setPrototypeOf(socket, (Socket ??= socketType(require('net').Socket)).prototype);
    let head = '';
    if (uwsReq !== null) {
        head = `${uwsReq.getCaseSensitiveMethod()} ${uwsReq.getFullUrl()} HTTP/1.${uwsReq.isAncient() ? 0 : 1}\r\n`;
        const fields = spelledHeaders(uwsReq.getHeadersWithCapitals());
        for (let i = 0; i < fields.length; i += 2) head += `${fields[i]}: ${fields[i + 1]}\r\n`;
        head += '\r\n';
    }
    server._upgrades++;
    socket._upgrade(uwsRes, null, (rest) => {
        const { _front: front } = server;
        /* this one node:http reads when a connection opens, and when this one did it was not set: see fits() in take-over.js */
        const { maxHeadersCount } = front;
        front.maxHeadersCount = null;
        require('http')._connectionListener.call(front, socket);
        front.maxHeadersCount = maxHeadersCount;
        socket.push(Buffer.concat([Buffer.from(head, 'latin1'), rest]));
    });
}

module.exports = { upgrade, giveToNode };
