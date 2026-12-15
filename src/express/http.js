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
 * req and res are a Readable and a Writable for instanceof and pipe, but the state of a Readable is
 * only made when the body is read; a response does not use the Writable machinery at all */

const { Readable, Writable } = require('stream');
const EventEmitter = require('events');
const statuses = require('./lib/statuses');

const isBun = process.versions.bun !== undefined;

/* The response being handled by the uWS handler that is running: its writes are corked already */
let current = null;

/* ---- errors as node:http raises them ---- */

function nodeError(Base, code, message) {
    const err = new Base(message);
    err.code = code;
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
    if (INVALID_HEADER_CHAR.test(value)) {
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
    if (text.indexOf(':') === -1) return text;
    const groups = text.split(':').map((group) => parseInt(group, 16));
    if (groups.length !== 8) return text;
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
        return `::ffff:${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
    }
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

/* What req.socket and res.socket are: one per request, made when asked for */
class Socket extends EventEmitter {
    constructor(res) {
        super();
        this._response = res;
        this._remoteAddress = undefined;
        this._remotePort = undefined;
        /* true on TLS sockets only, as in Node; Express reads it for req.protocol */
        this.encrypted = res._server !== null && res._server._ssl ? true : undefined;
        this.readable = true;
        this.writable = true;
        this.destroyed = false;
    }

    _readAddress() {
        const res = this._response;
        if (this._remoteAddress === undefined && !res._uwsDone) {
            this._remoteAddress = formatAddress(Buffer.from(res._uws.getRemoteAddressAsText()).toString('latin1'));
            this._remotePort = res._uws.getRemotePort();
        }
    }

    get remoteAddress() {
        this._readAddress();
        return this._remoteAddress;
    }

    get remotePort() {
        this._readAddress();
        return this._remotePort;
    }

    get remoteFamily() {
        const address = this.remoteAddress;
        if (address === undefined) return undefined;
        return address.indexOf(':') === -1 ? 'IPv4' : 'IPv6';
    }

    get localPort() {
        const server = this._response._server;
        return server === null ? undefined : server._port;
    }

    address() {
        const server = this._response._server;
        return server === null ? {} : server.address();
    }

    destroy(err) {
        if (this.destroyed) return this;
        this.destroyed = true;
        this.readable = false;
        this.writable = false;
        const res = this._response;
        if (!res._uwsDone) {
            res._uwsDone = true;
            res._uws.close();
        }
        process.nextTick(socketClosed, this, err);
        return this;
    }

    setTimeout(msecs, callback) {
        if (callback) this.once('timeout', callback);
        return this;
    }

    setNoDelay() {
        return this;
    }

    setKeepAlive() {
        return this;
    }

    ref() {
        return this;
    }

    unref() {
        return this;
    }
}

function socketClosed(socket, err) {
    if (err) socket.emit('error', err);
    socket.emit('close', Boolean(err));
    aborted(socket._response);
}

function socketOf(res) {
    return res._socket ??= new Socket(res);
}

/* ---- the request ---- */

/* Node's rules for a header that comes more than once: these keep the first */
const SINGLE_HEADERS = new Set(['age', 'authorization', 'content-length', 'content-type', 'etag', 'expires', 'from', 'host',
    'if-modified-since', 'if-unmodified-since', 'last-modified', 'location', 'max-forwards', 'proxy-authorization', 'referer',
    'retry-after', 'server', 'user-agent']);

/* lowercase: false for names as uWS gives them, in lowercase already */
function headersOf(rawHeaders, lowercase) {
    const headers = {};
    for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = lowercase ? rawHeaders[i].toLowerCase() : rawHeaders[i];
        const value = rawHeaders[i + 1];
        const previous = headers[key];
        if (previous === undefined) {
            headers[key] = key === 'set-cookie' ? [value] : value;
        } else if (key === 'set-cookie') {
            previous.push(value);
        } else if (!SINGLE_HEADERS.has(key)) {
            headers[key] = previous + (key === 'cookie' ? '; ' : ', ') + value;
        }
    }
    return headers;
}

/* [key, value, ...] in the order they came, keys in lowercase */
function readRawHeaders(uwsReq) {
    return uwsReq.getHeaders();
}

/* Whether it is an HTTP/1.0 request: uWS is asked while it has the request, and once more at the end of that */
function isAncient(req) {
    return req._uwsReq === null ? req._ancient : req._uwsReq.isAncient();
}

function IncomingMessage() {}
IncomingMessage.prototype = Object.create(Readable.prototype, { constructor: { value: IncomingMessage, writable: true, configurable: true } });

const readableGetter = Object.getOwnPropertyDescriptor(Readable.prototype, 'readable');

Object.defineProperties(IncomingMessage.prototype, {
    /* The state of the Readable is made the first time a method of Readable asks for it */
    _readableState: {
        configurable: true,
        get() {
            startReadable(this);
            return this._readableState;
        },
        set(value) {
            Object.defineProperty(this, '_readableState', { value, writable: true, configurable: true });
        },
    },
    readable: {
        configurable: true,
        get() {
            return this._streaming ? readableGetter.get.call(this) : !this.complete;
        },
        set(value) {
            readableGetter.set.call(this, value);
        },
    },
    headers: {
        configurable: true,
        enumerable: true,
        get() {
            if (this._headers == null) {
                /* read from uWS here, the names are as uWS gave them; else rawHeaders was handed out */
                this._headers = this._rawHeaders === null && this._uwsReq !== null
                    ? headersOf(this._rawHeaders = readRawHeaders(this._uwsReq), false)
                    : headersOf(this.rawHeaders, true);
            }
            return this._headers;
        },
        set(value) {
            this._headers = value;
        },
    },
    rawHeaders: {
        configurable: true,
        enumerable: true,
        get() {
            if (this._rawHeaders === null) this._rawHeaders = this._uwsReq === null ? [] : readRawHeaders(this._uwsReq);
            return this._rawHeaders;
        },
        set(value) {
            this._rawHeaders = value;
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

IncomingMessage.prototype.httpVersionMajor = 1;
IncomingMessage.prototype.trailers = Object.freeze({});
IncomingMessage.prototype.rawTrailers = Object.freeze([]);

function startReadable(req) {
    req._streaming = true;
    Readable.call(req);
    if (req._taken !== NOT_TAKEN) {
        endTaken(req);
    } else if (req.complete && !req._bodyStarted) {
        /* the body ended before anyone read it */
        req.push(null);
    }
}

/* A body is taken whole by _takeBody, else it is read as a stream */
const NOT_TAKEN = 0;
/* taken, and the reader is not done with it yet: as a stream that is emitting "end" */
const TAKEN = 1;
/* taken, and the reader is done with it: as a stream that ended and was destroyed and closed */
const TAKEN_DONE = 2;

/* The state of a stream that body-parser read to its end, for a request whose body it took whole */
function endTaken(req) {
    const state = req._readableState;
    /* what its "data" listener left */
    state.flowing = true;
    req.resume();
    state.dataEmitted = true;
    /* the body came by onData, so the stream was read once before it ended */
    state.sync = false;
    state.ended = true;
    state.endEmitted = true;
    if (req._taken === TAKEN_DONE) {
        state.destroyed = true;
        state.closed = true;
        state.closeEmitted = true;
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

/* Takes the whole body for a reader that reads it to its end at once, as body-parser does, while the uWS
 * handler runs: when all of it came with the head, it is `length` long, the response is open and nothing
 * has read the request or ever listened to it, returns true and calls deliver(body, a, b) with it as a
 * Buffer where "end" would have come; else returns false, and nothing changed. From then on the request
 * counts as read: without a stream there are no events to emit, and one made later is made as that one
 * ended */
IncomingMessage.prototype._takeBody = function _takeBody(length, deliver, a, b) {
    const uwsReq = this._uwsReq;
    const res = this._response;
    /* (an empty one ends as a stream does, without onData) */
    if (length === 0 || uwsReq === null || res._uwsDone || this._streaming || this.complete || this._events !== undefined) return false;
    let body;
    if (length < Buffer.poolSize >>> 1) {
        /* from the pool, as raw-body's Buffer.concat() allocates the body: cheaper than an ArrayBuffer of
         * its own. Of one that turns out not to be all here, a piece of the pool goes unused */
        body = Buffer.allocUnsafe(length);
        if (uwsReq.getBody(body) !== length) return false;
    } else {
        const whole = uwsReq.getBody();
        if (whole === undefined || whole.byteLength !== length) return false;
        body = Buffer.from(whole);
    }
    this.complete = true;
    this._taken = TAKEN;
    this._bodyStarted = true;
    this._events = takenEvents();
    if (kShapeMode !== undefined) this[kShapeMode] = true;
    /* the body is here, onData only tells when: once the ticks and microtasks the handler left have run,
     * and "end" came in a tick after that */
    const req = this;
    res._uws.onData((chunk, isLast) => {
        if (isLast) process.nextTick(deliverTaken, req, body, deliver, a, b);
    });
    return true;
};

/* "end" of a taken body, after which autoDestroy destroys a stream made while the reader had the body.
 * Not when the response was sent before the handler returned: the body never came then (release) */
function deliverTaken(req, body, deliver, a, b) {
    if (req._taken !== TAKEN) return;
    deliver(body, a, b);
    req._taken = TAKEN_DONE;
    if (req._streaming) req.destroy();
}

IncomingMessage.prototype._read = function _read() {
    if (this._paused) {
        this._paused = false;
        const res = this._response;
        if (!res._uwsDone) res._uws.resume();
    }
};

IncomingMessage.prototype._destroy = function _destroy(err, callback) {
    if (!this.readableEnded || !this.complete) {
        this.aborted = true;
        this.emit('aborted');
    }
    /* as in Node, an error is only passed on to listeners there are */
    process.nextTick(() => callback(this.listenerCount('error') === 0 ? null : err));
};

IncomingMessage.prototype.setTimeout = function setTimeout(msecs, callback) {
    this.socket.setTimeout(msecs, callback);
    return this;
};

/* A part of the body from uWS. The ArrayBuffer is gone when this returns, so it is copied */
function onBody(req, chunk, isLast) {
    if (chunk.byteLength !== 0) {
        req._bodyStarted = true;
        if (!req.push(Buffer.from(chunk.slice(0))) && !isLast && !req._paused) {
            const res = req._response;
            if (!res._uwsDone) {
                req._paused = true;
                res._uws.pause();
            }
        }
    }
    if (isLast) {
        req.complete = true;
        if (req._streaming || req._bodyStarted) req.push(null);
    }
}

/* A request whose headers say it has a body */
function hasBody(rawHeaders) {
    for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        if ((key === 'content-length' && rawHeaders[i + 1] !== '0') || key === 'transfer-encoding') return true;
    }
    return false;
}

/* ---- the response ---- */

function ServerResponse() {}
ServerResponse.prototype = Object.create(Writable.prototype, { constructor: { value: ServerResponse, writable: true, configurable: true } });

const STATUS_LINES = Object.create(null);

function statusLine(res) {
    const code = res.statusCode;
    const message = res.statusMessage;
    if (message === undefined || message === statuses.message[code]) {
        return STATUS_LINES[code] ??= `${code} ${statuses.message[code] || 'unknown'}`;
    }
    return `${code} ${message}`;
}

/* The fields of the application as the header lines of uws.respond() and uws.writeHead(), which write
 * them as Latin-1, as Node does (UTF-8 where Node does, see _utf8Head). framed: uWS frames the body, with its Content-Length or in chunks, so
 * the application's Content-Length and Transfer-Encoding stay out; with no body to frame they go as it
 * set them, as Node writes them. An application's Date goes instead of uWS's, and none goes when
 * sendDate is off. One string crosses to the addon faster than an array of names and values */
function headerLines(res, uws, framed) {
    const headers = res._headers;
    let lines = '';
    if (headers !== null) {
        const names = res._headerNames;
        for (const key in headers) {
            if (framed && (key === 'content-length' || key === 'transfer-encoding')) continue;
            const value = headers[key];
            const name = names[key];
            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) lines += name + ': ' + String(value[i]) + '\r\n';
            } else {
                lines += name + ': ' + (typeof value === 'string' ? value : String(value)) + '\r\n';
            }
        }
    }
    if (!res.sendDate || (headers !== null && headers.date !== undefined)) uws.omitDate();
    return lines;
}

/* The head of a body that follows in parts, or chunked. When the response closes the connection uWS
 * closes it once the body is out, whatever ends it, and says Connection: close if the application did
 * not set Connection */
function writeHead(res, uws) {
    if (res._utf8Head === true) {
        uws.writeHead(utf8(statusLine(res)), utf8(headerLines(res, uws, true)), closesConnection(res));
    } else {
        uws.writeHead(statusLine(res), headerLines(res, uws, true), closesConnection(res));
    }
}

/* Node writes a head in Latin-1, one byte per character, as uws.respond() and uws.writeHead() write a
 * string; but in UTF-8 when the head goes in one write with the first part of the body and that part is
 * a string in UTF-8 (OutgoingMessage _send()): end(string) or a first write(string) with a length,
 * flushHeaders(). _utf8Head says so, decided where Node decides it. UTF-8 goes to uWS as bytes */
const NOT_ASCII = /[^\x00-\x7f]/;
const utf8 = (text) => (NOT_ASCII.test(text) ? Buffer.from(text, 'utf8') : text);

/* Whether Node frames the body in chunks: as the Transfer-Encoding of the application says, or no length
 * known when the head was stored (when not stored by end()) and none of the application */
function nodeChunked(res, lengthKnown) {
    const headers = res._headers;
    if (headers !== null) {
        const te = headers['transfer-encoding'];
        if (te !== undefined) return CHUNKED.test(te);
        if (headers['content-length'] !== undefined) return false;
    }
    return !lengthKnown;
}

/* Node's tests of the values of Connection and Transfer-Encoding */
const CONNECTION_CLOSE = /(?:^|\W)close(?:$|\W)/i;
const KEEP_ALIVE = /(?:^|\W)keep-alive(?:$|\W)/i;
const CHUNKED = /(?:^|\W)chunked(?:$|\W)/i;

/* Whether the connection closes after the response, as Node decides it: the application said close in
 * Connection or, saying nothing there, answered 204 or 304 with a chunked Transfer-Encoding */
function closesConnection(res) {
    const headers = res._headers;
    if (headers === null) return false;
    const connection = headers.connection;
    if (connection !== undefined) return CONNECTION_CLOSE.test(connection);
    const code = res.statusCode;
    return (code === 204 || code === 304) && headers['transfer-encoding'] !== undefined && CHUNKED.test(headers['transfer-encoding']);
}

/* A body as uWS takes it: a string as it is in UTF-8, as bytes else */
function bodyOf(chunk, encoding) {
    if (typeof chunk !== 'string' || encoding === undefined || encoding === null || encoding === 'utf8' || encoding === 'utf-8') return chunk;
    return Buffer.from(chunk, encoding);
}

/* What a cork callback is to do: it takes no arguments, so they wait here */
let corkedFn = null;
let corkedResponse = null;
let corkedChunk;
let corkedEncoding;
let corkedResult = true;

function runCorked() {
    corkedResult = corkedFn(corkedResponse, corkedChunk, corkedEncoding);
}

/* Runs fn(res, chunk, encoding) corked; the uWS handler that is running has corked already */
function corked(res, fn, chunk, encoding) {
    if (current === res) return fn(res, chunk, encoding);
    corkedFn = fn;
    corkedResponse = res;
    corkedChunk = chunk;
    corkedEncoding = encoding;
    res._uws.cork(runCorked);
    corkedFn = corkedResponse = corkedChunk = corkedEncoding = null;
    return corkedResult;
}

/* The whole response at once: status, headers, body */
function writeEnd(res, chunk, encoding) {
    const uws = res._uws;
    const code = res.statusCode;
    if (code === 204 || code === 304 || code < 200 || (res.req !== undefined && res.req.method === 'HEAD')) {
        respond(res, uws, undefined);
    } else if (res._headers !== null && res._headers['transfer-encoding'] !== undefined) {
        /* chunked, even when empty; uWS writes the Transfer-Encoding */
        writeHead(res, uws);
        beginChunked(uws);
        if (chunk) uws.write(bodyOf(chunk, encoding));
        uws.end();
    } else {
        respond(res, uws, chunk ? bodyOf(chunk, encoding) : '');
    }
    /* only now: a response that failed half way is still closed by socket.destroy() */
    res._uwsDone = true;
}

/* Status, headers and body in one call to uWS, which corks it. Without a body (undefined) uWS writes
 * no Content-Length, and the fields of the application go as it set them; with one, uWS writes its
 * length. The connection closes as for writeHead() */
function respond(res, uws, body) {
    if (res._utf8Head === true) {
        uws.respond(utf8(statusLine(res)), utf8(headerLines(res, uws, body !== undefined)), body, closesConnection(res));
    } else {
        uws.respond(statusLine(res), headerLines(res, uws, body !== undefined), body, closesConnection(res));
    }
}

/* The length of the body as the application declared it, -1 for none. A Transfer-Encoding from the
 * application makes the body chunked, as uWS sends a body of unknown length */
function streamLength(res) {
    const headers = res._headers;
    if (headers === null || headers['transfer-encoding'] !== undefined) return -1;
    const value = headers['content-length'];
    if (value === undefined) return -1;
    const length = Number(Array.isArray(value) ? value[0] : value);
    return Number.isSafeInteger(length) && length >= 0 ? length : -1;
}

/* A body written in parts: raw parts with tryEnd up to a declared length, else chunked. queue holds
 * what was written while uWS could not take more; pending the part of a raw write it did not take */
function newStream(length) {
    return { length, offset: 0, pending: null, queue: [], waiting: false, ending: false, endChunk: undefined, endEncoding: undefined };
}

/* Returns false when uWS holds more than it can send, until 'drain' */
function writePart(res, chunk, encoding) {
    const uws = res._uws;
    let stream = res._stream;
    if (stream === null) {
        writeHead(res, uws);
        stream = res._stream = newStream(streamLength(res));
    }
    if (stream.length < 0) {
        const ok = uws.write(bodyOf(chunk, encoding));
        if (!ok) waitWritable(res);
        return ok;
    }
    return sendRaw(res, typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : chunk);
}

function sendRaw(res, data) {
    const uws = res._uws;
    const stream = res._stream;
    if (stream.offset + data.byteLength > stream.length) data = data.subarray(0, stream.length - stream.offset);
    const start = stream.offset;
    const [ok, done] = uws.tryEnd(data, stream.length);
    if (done) {
        stream.offset = stream.length;
        res._uwsDone = true;
        return true;
    }
    const written = Math.min(uws.getWriteOffset() - start, data.byteLength);
    stream.offset = start + written;
    if (written < data.byteLength) stream.pending = data.subarray(written);
    if (!ok) waitWritable(res);
    return ok;
}

/* The end of a body written in parts */
function endParts(res, chunk, encoding) {
    const stream = res._stream;
    if (stream.length < 0) {
        res._uwsDone = true;
        res._uws.end(chunk ? bodyOf(chunk, encoding) : undefined);
        return true;
    }
    if (chunk && !res._uwsDone && !sendRaw(res, typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : chunk)) {
        return false;
    }
    if (!res._uwsDone) {
        /* less than the declared length: uWS ends it as Node does, short */
        res._uwsDone = true;
        res._uws.end();
    }
    return true;
}

function waitWritable(res) {
    const stream = res._stream;
    if (stream.waiting) return;
    stream.waiting = true;
    res._uws.onWritable(() => onWritable(res));
}

/* uWS can send again: the rest of the part it did not take, what was queued meanwhile, the end */
function onWritable(res) {
    const stream = res._stream;
    stream.waiting = false;
    if (res._uwsDone && stream.pending === null) return true;
    if (stream.pending !== null) {
        const pending = stream.pending;
        stream.pending = null;
        if (!sendRaw(res, pending)) return false;
    }
    while (stream.queue.length !== 0) {
        const [chunk, encoding] = stream.queue.shift();
        if (!writePart(res, chunk, encoding)) return true;
    }
    if (stream.ending) {
        stream.ending = false;
        if (!endParts(res, stream.endChunk, stream.endEncoding)) return true;
        finished(res);
        return true;
    }
    res._needDrain = false;
    res.emit('drain');
    return true;
}

/* The constructor of responses with the prototype given (an application's). All fields, in one order */
function responseType(proto) {
    function Response(uws, server) {
        this._events = undefined;
        this._eventsCount = 0;
        this._maxListeners = undefined;
        this.statusCode = 200;
        this.statusMessage = undefined;
        this.req = undefined;
        this.locals = undefined;
        this.sendDate = true;
        this._uws = uws;
        this._server = server;
        this._headers = null;
        this._headerNames = null;
        this._headerSent = false;
        this._ended = false;
        this._finished = false;
        this._settled = false;
        this._uwsDone = false;
        this._aborted = false;
        this._needDrain = false;
        this._stream = null;
        this._socket = null;
        this._timeout = null;
        /* the body of an end() that sent the head, or its length: _header has its Content-Length */
        this._endChunk = undefined;
        this._headerText = null;
        /* the head in UTF-8, as Node writes it then; undefined until Node would have decided */
        this._utf8Head = undefined;
    }
    Response.prototype = proto;
    return Response;
}

/* The constructor of requests with the prototype given (an application's). All fields, in one order */
function requestType(proto) {
    function Request(uwsReq, res, url) {
        this._events = undefined;
        this._eventsCount = 0;
        this._maxListeners = undefined;
        this.method = uwsReq.getCaseSensitiveMethod();
        this.url = url;
        this.originalUrl = undefined;
        this.baseUrl = undefined;
        this.params = undefined;
        this.route = undefined;
        this.next = undefined;
        this.res = res;
        this.body = undefined;
        this.complete = false;
        this.aborted = false;
        this.upgrade = false;
        this._uwsReq = uwsReq;
        this._ancient = false;
        this._response = res;
        this._headers = null;
        this._rawHeaders = null;
        this._socket = undefined;
        this._parsedUrl = undefined;
        this._parsedOriginalUrl = undefined;
        this._streaming = false;
        this._bodyStarted = false;
        this._paused = false;
        this._taken = NOT_TAKEN;
    }
    Request.prototype = proto;
    return Request;
}

ServerResponse.prototype._hasBody = function _hasBody() {
    const code = this.statusCode;
    if (code === 204 || code === 304 || (code >= 100 && code <= 199)) return false;
    return !(this.req !== undefined && this.req.method === 'HEAD');
};

/* Header names known to be valid, and their keys: an application sets the same few names on every
 * response, which then are neither checked nor lower-cased again. Bounded, for an application that
 * makes up names */
const HEADER_KEYS = new Map();
const HEADER_KEYS_MAX = 256;

function headerKey(name) {
    let key = HEADER_KEYS.get(name);
    if (key === undefined) {
        validateHeaderName(name);
        key = name.toLowerCase();
        if (HEADER_KEYS.size < HEADER_KEYS_MAX) HEADER_KEYS.set(name, key);
    }
    return key;
}

/* The key of any name, for a lookup */
const keyOf = (name) => HEADER_KEYS.get(name) ?? name.toLowerCase();

ServerResponse.prototype.setHeader = function setHeader(name, value) {
    if (this._headerSent) throw headersSentError('set');
    const key = headerKey(name);
    validateHeaderValue(name, value);
    if (this._headers === null) {
        this._headers = Object.create(null);
        this._headerNames = Object.create(null);
    }
    this._headers[key] = value;
    this._headerNames[key] = name;
    return this;
};

ServerResponse.prototype.appendHeader = function appendHeader(name, value) {
    if (this._headerSent) throw headersSentError('append');
    const key = headerKey(name);
    validateHeaderValue(name, value);
    const previous = this._headers === null ? undefined : this._headers[key];
    if (previous === undefined) return this.setHeader(name, value);
    const list = Array.isArray(previous) ? previous : [previous];
    this._headers[key] = list.concat(value);
    return this;
};

ServerResponse.prototype.getHeader = function getHeader(name) {
    if (typeof name !== 'string') {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "name" argument must be of type string. Received ${describe(name)}`);
    }
    return this._headers === null ? undefined : this._headers[keyOf(name)];
};

ServerResponse.prototype.hasHeader = function hasHeader(name) {
    if (typeof name !== 'string') {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "name" argument must be of type string. Received ${describe(name)}`);
    }
    return this._headers !== null && this._headers[keyOf(name)] !== undefined;
};

ServerResponse.prototype.removeHeader = function removeHeader(name) {
    if (typeof name !== 'string') {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "name" argument must be of type string. Received ${describe(name)}`);
    }
    if (this._headerSent) throw headersSentError('remove');
    if (this._headers === null) return;
    const key = keyOf(name);
    delete this._headers[key];
    delete this._headerNames[key];
};

ServerResponse.prototype.getHeaders = function getHeaders() {
    const copy = Object.create(null);
    if (this._headers !== null) Object.assign(copy, this._headers);
    return copy;
};

ServerResponse.prototype.getHeaderNames = function getHeaderNames() {
    return this._headers === null ? [] : Object.keys(this._headers);
};

ServerResponse.prototype.getRawHeaderNames = function getRawHeaderNames() {
    return this._headerNames === null ? [] : Object.values(this._headerNames);
};

ServerResponse.prototype.writeHead = function writeHead(statusCode, reason, headers) {
    if (this._headerSent) throw headersSentError('write');
    const code = statusCode | 0;
    if (code < 100 || code > 999) {
        throw nodeError(RangeError, 'ERR_HTTP_INVALID_STATUS_CODE', `Invalid status code: ${statusCode}`);
    }
    if (typeof reason === 'string') {
        this.statusMessage = reason;
    } else {
        this.statusMessage ||= statuses.message[code] || 'unknown';
        headers ??= reason;
    }
    this.statusCode = code;
    if (Array.isArray(headers)) {
        if (headers.length % 2 !== 0) {
            throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'headers' is invalid.");
        }
        for (let i = 0; i < headers.length; i += 2) this.removeHeader(headers[i]);
        for (let i = 0; i < headers.length; i += 2) if (headers[i]) this.appendHeader(headers[i], headers[i + 1]);
    } else if (headers) {
        for (const key of Object.keys(headers)) if (key) this.setHeader(key, headers[key]);
    }
    if (INVALID_HEADER_CHAR.test(this.statusMessage)) {
        throw nodeError(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in statusMessage');
    }
    this._headerSent = true;
    return this;
};

ServerResponse.prototype._implicitHeader = function _implicitHeader() {
    this.writeHead(this.statusCode);
};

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
    if (this._headerSent) throw headersSentError('write');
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
    beginChunked(uws);
}

/* Sends the head and begins a chunked body. src/bun.js has no beginWrite: a write, even empty, does there */
function beginChunked(uws) {
    if (isBun) uws.write('');
    else uws.beginWrite();
}

function writeAfterEnd(res, callback) {
    const err = nodeError(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end');
    process.nextTick(() => {
        if (typeof callback === 'function') callback(err);
        res.emit('error', err);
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
    if (!this._headerSent) this._implicitHeader();
    if (this._utf8Head === undefined && this._hasBody()) {
        this._utf8Head = typeof chunk === 'string' && (!encoding || encoding === 'utf8') && (chunk.length === 0 || !nodeChunked(this, false));
    }
    if (!this._hasBody() || this._uwsDone || chunk.length === 0) {
        if (typeof callback === 'function') process.nextTick(callback);
        return !this._aborted;
    }
    const stream = this._stream;
    if (stream !== null && (stream.pending !== null || stream.queue.length !== 0)) {
        stream.queue.push([chunk, encoding]);
        if (typeof callback === 'function') this.once('drain', callback);
        return false;
    }
    const ok = corked(this, writePart, chunk, encoding);
    if (typeof callback === 'function') {
        if (ok) process.nextTick(callback);
        else this.once('drain', callback);
    }
    if (!ok) this._needDrain = true;
    return ok;
};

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
            if (!this._finished) this.once('finish', callback);
            else callback(nodeError(Error, 'ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished'));
        }
        return this;
    }
    if (this._utf8Head === undefined) {
        /* the head stored now has the length of the body, one stored before has not */
        this._utf8Head = typeof chunk === 'string' && chunk.length !== 0 && (!encoding || encoding === 'utf8')
            && this._hasBody() && !nodeChunked(this, !this._headerSent);
    }
    if (!this._headerSent) {
        this._endChunk = typeof chunk === 'string' && encoding && encoding !== 'utf8' && encoding !== 'utf-8' ? Buffer.byteLength(chunk, encoding) : chunk || 0;
        this._implicitHeader();
    }
    if (typeof callback === 'function') this.once('finish', callback);
    this._ended = true;
    if (this._aborted) return this;
    const stream = this._stream;
    if (stream === null) {
        if (!this._uwsDone) corked(this, writeEnd, chunk, encoding);
    } else if (stream.pending !== null || stream.queue.length !== 0) {
        /* the rest goes when uWS has sent what it holds */
        stream.ending = true;
        stream.endChunk = chunk;
        stream.endEncoding = encoding;
        return this;
    } else if (!this._uwsDone && !corked(this, endParts, chunk, encoding)) {
        stream.ending = true;
        return this;
    }
    finished(this);
    return this;
};

/* The response is out: 'finish', then 'close' */
function finished(res) {
    settle(res);
    if (res._timeout !== null) clearTimeout(res._timeout);
    if (res._events === undefined) res._finished = true;
    else process.nextTick(emitFinish, res);
}

function emitFinish(res) {
    res._finished = true;
    res.emit('finish');
    res.emit('close');
}

/* The request no longer counts as in flight for Server.close() */
function settle(res) {
    if (res._settled) return;
    res._settled = true;
    if (res._server !== null) res._server._requestDone();
}

/* The client went away before the response was out */
function aborted(res) {
    if (res._aborted || res._finished) return;
    res._aborted = true;
    res._uwsDone = true;
    settle(res);
    const req = res.req;
    if (req !== undefined && req._response === res) {
        req.aborted = true;
        if (req._streaming && !req.destroyed) req.destroy(nodeError(Error, 'ECONNRESET', 'aborted'));
    }
    const socket = res._socket;
    if (socket !== null && !socket.destroyed) {
        socket.destroyed = true;
        socket.readable = false;
        socket.writable = false;
        socket.emit('close', true);
    }
    if (res._events !== undefined) res.emit('close');
}

ServerResponse.prototype.destroy = function destroy(err) {
    socketOf(this).destroy(err);
    return this;
};

ServerResponse.prototype.setTimeout = function setTimeout(msecs, callback) {
    if (callback) this.on('timeout', callback);
    if (this._timeout !== null) clearTimeout(this._timeout);
    this._timeout = msecs > 0 ? setTimeoutTimer(() => {
        this._timeout = null;
        if (!this.emit('timeout')) socketOf(this).destroy();
    }, msecs) : null;
    if (this._timeout !== null) this._timeout.unref?.();
    return this;
};

const setTimeoutTimer = setTimeout;

ServerResponse.prototype.cork = function cork() {};
ServerResponse.prototype.uncork = function uncork() {};
ServerResponse.prototype.setDefaultEncoding = function setDefaultEncoding() {
    return this;
};

/* The head as Node renders it, once the head is out: middleware reads _header to know whether it is,
 * and some read what it says. Node's own fields follow those of the application: Date, Connection (and
 * Keep-Alive, with Node's default timeout), and the framing of the body, its Content-Length when the head
 * went with end(), chunked else. To HTTP/1.0 Node frames nothing, and keeps the connection only when it
 * was asked to and the application set a Content-Length */
function renderHead(res) {
    let head = `HTTP/1.1 ${statusLine(res)}\r\n`;
    const headers = res._headers;
    for (const key in headers) {
        const name = res._headerNames[key];
        for (const value of [].concat(headers[key])) head += `${name}: ${value}\r\n`;
    }
    const has = (key) => headers !== null && headers[key] !== undefined;
    if (res.sendDate && !has('date')) head += `Date: ${new Date().toUTCString()}\r\n`;
    const ancient = res.req !== undefined && isAncient(res.req);
    if (!has('connection')) {
        const asked = res.req !== undefined ? res.req.headers.connection : undefined;
        const close = closesConnection(res) || (typeof asked === 'string' && CONNECTION_CLOSE.test(asked)) ||
            (ancient && !(typeof asked === 'string' && KEEP_ALIVE.test(asked) && has('content-length')));
        head += close ? 'Connection: close\r\n' : 'Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n';
    }
    if (!ancient && !has('content-length') && !has('transfer-encoding') && res._hasBody()) {
        const chunk = res._endChunk;
        if (chunk === undefined) head += 'Transfer-Encoding: chunked\r\n';
        else head += `Content-Length: ${typeof chunk === 'number' ? chunk : typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length}\r\n`;
    }
    return head + '\r\n';
}

Object.defineProperties(ServerResponse.prototype, {
    _header: { configurable: true, get() { return this._headerSent ? (this._headerText ??= renderHead(this)) : null; } },
    headersSent: { configurable: true, get() { return this._headerSent; } },
    finished: { configurable: true, get() { return this._ended; } },
    writableEnded: { configurable: true, get() { return this._ended; } },
    writableFinished: { configurable: true, get() { return this._finished; } },
    writable: { configurable: true, get() { return !this._ended && !this._aborted; } },
    writableNeedDrain: { configurable: true, get() { return this._needDrain; } },
    writableLength: { configurable: true, get() { return 0; } },
    writableHighWaterMark: { configurable: true, get() { return 16384; } },
    writableObjectMode: { configurable: true, get() { return false; } },
    writableCorked: { configurable: true, get() { return 0; } },
    destroyed: { configurable: true, get() { return this._aborted || (this._socket !== null && this._socket.destroyed); } },
    closed: { configurable: true, get() { return this._finished || this._aborted; } },
    errored: { configurable: true, get() { return null; } },
    socket: {
        configurable: true,
        get() {
            return socketOf(this);
        },
        set(value) {
            this._socket = value;
        },
    },
    connection: { configurable: true, get() { return socketOf(this); } },
});

/* Called when the uWS handler returns and the response is still open: what is still needed of the
 * uWS req is copied, and uWS is told to keep the response and the body */
function attachLate(req, res, uwsReq) {
    req._ancient = uwsReq.isAncient();
    req._uwsReq = null;
    if (req._rawHeaders === null) req._rawHeaders = readRawHeaders(uwsReq);
    if (res._uwsDone) return;
    const uws = res._uws;
    uws.onAborted(() => aborted(res));
    if (!req.complete) {
        if (hasBody(req._rawHeaders)) {
            uws.onData((chunk, isLast) => onBody(req, chunk, isLast));
        } else {
            req.complete = true;
            if (req._streaming) req.push(null);
        }
    }
}

/* Called when the uWS handler returns with the response sent */
function release(req) {
    req._ancient = req._uwsReq.isAncient();
    req._uwsReq = null;
    req.complete = true;
    /* a body taken is not delivered: a stream's would never have come, without onData for a sent response */
    if (req._taken === TAKEN) req._taken = NOT_TAKEN;
}

function setCurrent(res) {
    current = res;
}

module.exports = {
    IncomingMessage,
    ServerResponse,
    requestType,
    responseType,
    attachLate,
    release,
    setCurrent,
};
