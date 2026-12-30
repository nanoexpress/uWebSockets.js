'use strict';

/* The methods of a response that an answer made with res.send(), res.json() and the like never calls: writeHead(), write() and
 * end() as an application calls them, the interim responses, the body from a file, and the head as Node renders it. They are
 * the code of express/http.js, which gives them its own names, and loads this file when the first of them is called, see
 * more() there: a server that never calls them starts sooner and is smaller without, most of all under Bun, which keeps more
 * of a function it has not run than V8 does. (In parentheses, for V8 to compile it in one go: it is called once, at once) */
module.exports = (function (
    AsyncResource, BEFORE_NODE_24, Buffer, CONNECTION, CONTENT_LENGTH, DATE, FILE, INVALID_HEADER_CHAR, KEEP_ALIVE, LENT,
    ServerResponse, TRAILER, TRANSFER_ENCODING, bodyOf, byteLengthOf, callbacksOf, checkTrailer, closedAfterAll, closesAsAsked,
    closesConnection, corked, describe, endGathered, endLater, endParts, fileSent, finished, gatherPart, givenStatus,
    headerLines, headersSentError, isAncient, isBun, isGathered, isHeld, isKept, isLarge, isQueuedByUws, isUntouched,
    keepAlive, keepClient, keepEndCallback, keepLists, leaveTimeout, linesOf, listed, listsNow, newStream, nodeChunked,
    nodeError, ownEnd, ownWriteHead, ownerOf, process, queueOf, readOn, sentIn, sentLines, statusLine, statuses,
    streamLength, validateChunk, validateHeaderName, validateHeaderValue, valueIn, waitsForBody, writeEnd, writeKept, writePart
) {
    const m = {};

    /* Whether a name of a list of names and values comes once more behind its place */
    function comesAgain(headers, at) {
        const name = headers[at];
        if (typeof name !== 'string') return false;
        for (let i = at + 2; i < headers.length; i += 2) {
            const other = headers[i];
            if (other === name || (typeof other === 'string' && other.length === name.length && other.toLowerCase() === name.toLowerCase())) return true;
        }
        return false;
    }

    /* The fields given to writeHead(): an object, or a list of names and values, in which a name may come twice */
    function setHeadFields(res, headers, merge) {
        if (!Array.isArray(headers)) {
            for (const key of Object.keys(headers)) if (key || !merge) res.setHeader(key, headers[key]);
            return;
        }
        if (headers.length % 2 !== 0) {
            throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'headers' is invalid.");
        }
        if (merge) for (let i = 0; i < headers.length; i += 2) res.removeHeader(headers[i]);
        let lent = 0;
        for (let i = 0; i < headers.length; i += 2) {
            let value = headers[i + 1];
            if (!merge && Array.isArray(value)) {
                /* only a merge adds the next value of a name to the caller's own list, as in Node */
                if (comesAgain(headers, i)) value = value.slice();
                else lent = LENT;
            }
            if (headers[i] || !merge) res.appendHeader(headers[i], value);
        }
        if (lent !== 0) ownerOf(res)._fieldNames |= lent;
    }

    m.writeHead = function writeHead(statusCode, reason, headers) {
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
        /* Node still merges after the last header was removed. Only a merge skips empty names. */
        const merge = this._owner !== null;
        try {
            if (headers) setHeadFields(this, headers, merge);
            if (this.statusMessage !== standard && INVALID_HEADER_CHAR.test(this.statusMessage)) {
                throw nodeError(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in statusMessage');
            }
            if (this._fieldNames & TRAILER) checkTrailer(this);
        } catch (err) {
            /* as with Node, which keeps nothing of a head that it refuses where no field was set before */
            if (!merge) {
                this._fields = fields;
                this._fieldNames = names;
                this._owner = null;
                /* where Node merges nothing it looks at the message first */
                if (INVALID_HEADER_CHAR.test(this.statusMessage)) throw nodeError(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in statusMessage');
            }
            throw err;
        }
        /* (end() sends it at once: _endChunk is set then) */
        const sent = this._ownValues !== null && (this._endChunk === undefined || this.writeHead !== ownWriteHead) ? listsNow(this) : undefined;
        this._head = sent === undefined ? { statusCode: code, statusMessage: this.statusMessage } : { statusCode: code, statusMessage: this.statusMessage, sent };
        this._headerSent = true;
        return this;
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

    m.writeInformation = function writeInformation(statusCode, headers, cb) {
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

    m.writeContinue = function writeContinue(cb) {
        if (this._awaitsContinue) this._awaitsContinue = false;
        if (this._continued && !this._headerSent && !this.destroyed) {
            if (typeof cb === 'function') process.nextTick(cb);
            return;
        }
        this.writeInformation(100, null, cb);
    };

    m.writeProcessing = function writeProcessing(cb) {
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

    m.writeEarlyHints = function writeEarlyHints(hints, cb) {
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

    function writeAfterEnd(res, callback) {
        const err = nodeError(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end');
        process.nextTick(() => {
            if (typeof callback === 'function') callback(err);
            /* as in Node, no error event once the response is closed: the client decides when that is */
            if (!res.destroyed) res.emit('error', err);
        });
    }

    m.write = function write(chunk, encoding, callback) {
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

    const bytesIn = (chunk, encoding) => (typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : byteLengthOf.call(chunk));

    /* Whether an end() with a body makes the head: not on a response that is destroyed. req.destroy() does not count until the
     * tick after, as with Node, where that long nothing but the socket knows of it */
    const headsEnd = (res) => !res.destroyed || (res._errored === null && !res._aborted);

    m.end = function end(chunk, encoding, callback) {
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
        if (this._aborted || (this._socket !== null && this._socket._destroyed && !closedAfterAll(this))) {
            if (this._events !== undefined && this._events.prefinish !== undefined) this.emit('prefinish');
            return this;
        }
        if (isBun && this._heldEnd === null && waitsForBody(this)) {
            keepLists(this);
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

    /* Has uWS send the body from a file: length bytes of it from offset on. Returns false, with the response as it was,
     * where it cannot (on Windows; under Bun where Bun would not send the head as it is, see src/bun.js, with a timeout,
     * as Bun tells nothing of how far it is, or before the request body is whole, which Bun drops once it has the
     * response), where somebody would miss the stream (a middleware that patched write() or end(), a listener of 'pipe'),
     * when the body is not those bytes, and when the file does not open. sent() is called when it is out; when the
     * connection closes before, the response is aborted. isEndHeard is whether that is told to anybody: where nobody is, Bun
     * may send more, see src/bun.js */
    m._sendFile = function _sendFile(path, offset, length, sent, isEndHeard) {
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
    m._endLent = function _endLent(offset, length) {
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

    /* The head as Node renders it, once the head is out: middleware reads _header to know whether it is,
     * and some read what it says. Node's own fields follow those of the application: Date, Connection and
     * Keep-Alive, and the framing of the body, its Content-Length when the head went with end(), chunked else. To
     * HTTP/1.0 Node frames nothing */
    function renderHead(res) {
        let head = `HTTP/1.1 ${statusLine(res)}\r\n`;
        if (typeof res._head?.sent === 'string') head += sentLines(res);
        else for (const field of listed(res)) head += linesOf(field.known, sentIn(res, field));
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

    m.renderHead = renderHead;
    return m;
});
