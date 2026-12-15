'use strict';

/* The 'upgrade' event of the server: a request that asks for another protocol on its connection goes to the
 * listeners as (req, socket, head), and not to the application. uWS takes the connection out of HTTP then
 * (res.upgradeRaw()), and gives every byte that comes from there on.
 *
 * The socket is a Duplex over that, and inherits the rest from net.Socket, or over TLS from tls.TLSSocket: the
 * methods of those that ask _getpeername() and _getsockname(), or only what a stream has, work on it as they are.
 * Loaded with the first request of this kind */

const { Duplex } = require('stream');
const { IncomingMessage, ServerResponse, requestType, responseType, release, formatAddress, peerCertificate } = require('./http');

/* As the 'upgrade' listeners of node:http get it: not a request of the application */
const Request = requestType(IncomingMessage.prototype);
const Response = responseType(ServerResponse.prototype);

function systemError(syscall, code) {
    const err = new Error(`${syscall} ${code}`);
    err.code = code;
    err.syscall = syscall;
    return err;
}

/* As uWS gives an address, the way Node does. A path has none */
function addressOf(text, port) {
    if (text.byteLength === 0) return {};
    const address = formatAddress(Buffer.from(text).toString('latin1'));
    return { address, family: address.indexOf(':') === -1 ? 'IPv4' : 'IPv6', port };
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
        constructor(uwsRes, server, opened) {
            /* as Node has it: a TLS connection ends in both directions at once. 'close' takes an argument, so a
             * stream cannot emit it */
            super({ allowHalfOpen: !server._ssl, emitClose: false });
            this.server = server;
            this.connecting = false;
            /* as Node has it, after the one for the handshake */
            this.timeout = server._ssl ? 0 : undefined;
            if (server._ssl) {
                this.encrypted = true;
                /* as on the socket of other requests, see http.js */
                this._certificate = uwsRes.getX509Certificate();
                this.authorized = this._certificate !== '';
                this.on('end', () => {
                    this.write = writeAfterEnd;
                });
            }
            /* the socket of uWS: from the 'upgrade' event on, until the connection is closed */
            this._raw = null;
            this._peername = null;
            this._sockname = null;
            this._idle = null;
            /* the bytes received, of those behind the request, and sent */
            this._received = 0;
            this._sent = 0;
            /* reading stopped, as the stream has enough */
            this._held = false;
            /* what uWS did not take yet of a write, and the callback of an end that waits for it */
            this._writing = null;
            this._ending = null;
            uwsRes.upgradeRaw({
                open: (raw, head) => {
                    this._raw = raw;
                    this._received = head.byteLength;
                    opened(Buffer.from(head));
                },
                data: (raw, data) => {
                    this._received += data.byteLength;
                    this._unrefTimer();
                    if (!this.push(Buffer.from(data)) && this._raw !== null) {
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

        /* read(0) has 'end' emitted when there is nothing to read, also if nobody does */
        _readEnd() {
            this.push(null);
            this.read(0);
        }

        _read() {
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
            this._sent += length;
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
            this.server._upgradeClosed();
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
            if (this._peername === null && raw !== null) this._peername = addressOf(raw.getRemoteAddressAsText(), raw.getRemotePort());
            return this._peername ?? {};
        }

        _getsockname() {
            const raw = this._raw;
            if (this._sockname === null && raw !== null) this._sockname = addressOf(raw.getLocalAddressAsText(), raw.getLocalPort());
            return this._sockname ?? {};
        }

        get pending() {
            return this._raw === null;
        }

        get bufferSize() {
            return this.writableLength;
        }

        get bytesRead() {
            return this._received;
        }

        get bytesWritten() {
            return this._sent + this.writableLength;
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

/* Emits 'upgrade' for a request that asks for one, once its handler returned: uWS has what came behind it then. Returns
 * false if shouldUpgradeCallback says that it goes to the application */
function upgrade(server, uwsRes, uwsReq, method) {
    const res = new Response(uwsRes, server, false);
    const req = new Request(uwsReq, res, method, uwsReq.getFullUrl());
    release(req);
    req.upgrade = true;
    if (!server.shouldUpgradeCallback(req)) return false;
    res._uwsDone = true;
    const Type = server._ssl
        ? TLSSocket ??= socketType(require('tls').TLSSocket)
        : Socket ??= socketType(require('net').Socket);
    const socket = new Type(uwsRes, server, (head) => {
        if (server.timeout > 0) socket.setTimeout(server.timeout);
        /* as ahead of any request (_connect() in server.js): what ends a server by its connections has this one too */
        server.emit('connection', socket);
        if (!socket.destroyed && !server.emit('upgrade', req, socket, head)) socket.destroy();
    });
    req.socket = socket;
    return true;
}

module.exports = upgrade;
