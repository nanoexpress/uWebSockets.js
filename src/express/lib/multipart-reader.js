/* Reads a form: gives a body to the parser in the pieces it comes in, not faster than the files of the form are taken,
 * and has the content of those files for whoever takes it: a path, one Buffer, or a stream. What takes the parts is the
 * handler of multipart-parser.js, with two calls more: complete() when the form has been read, and fail(error, true) when
 * the body stopped coming. */
'use strict';

const { Readable, Writable } = require('node:stream');
const fs = require('node:fs');
const { MultipartParser, boundaryOf, addPiece, MALFORMED_HEADER } = require('./multipart-parser');
const { NativeParser, NativeWriter, NativeCollector, isNative } = require('./multipart-native');

/* How much of a file is kept in memory before the body is held back: while nobody takes it, and for the disk */
const MAX_HELD = 64 * 1024;
const MAX_QUEUED = 1024 * 1024;

/* How much may wait in memory of files that came whole, all those of a form together: for the disk, for who reads them, or
 * for the application to say who that is. Each counts for its bytes, and for no less than what it takes besides: one for the
 * disk a job of the thread pool and a descriptor, another one its objects */
const MAX_WAITING = 1024 * 1024;
const COST_ON_DISK = 16 * 1024;
const COST = 1024;

/* After so many files of a form others have their turn of the event loop */
const FILES_PER_TURN = 100;

/* What a storage engine reads a file with: file.stream */
class FileStream extends Readable {
    constructor(content, highWaterMark) {
        super({ highWaterMark: highWaterMark || undefined });
        this.truncated = false;
        this.content = content;
        this.sink = null;
        /* who reads it has failed. It gets what it takes, and is not waited for */
        this.isLeft = false;
        this.once('end', () => {
            content.done();
            /* after the other listeners of "end" */
            process.nextTick(() => content.countRead());
        });
    }

    _read() {
        this.content.release();
    }

    /* (Also called after "end") */
    _destroy(error, callback) {
        if (!this.readableEnded) this.content.leave();
        callback(error);
    }

    write(piece, isCut) {
        if (this.destroyed || (this.isLeft && this.readableLength >= this.readableHighWaterMark)) return;
        if (!this.push(piece) && !isCut && !this.isLeft) this.content.hold();
    }

    limit() {
        this.emit('limit');
        this.truncated = true;
    }

    end() {
        if (this.destroyed || this.isLeft) this.content.countRead();
        else this.content.wait(this.readableLength);
        if (!this.destroyed) this.push(null);
    }

    fail(error) {
        this.destroy(error);
    }

    leave() {
        this.isLeft = true;
        this.content.leave();
    }
}

/* Writes a file, as far as it came by one write at a time, and calls back when the descriptor is closed. After an error
 * the file is removed, unless it could not be opened */
class FileWriter {
    constructor(content, path, flush, callback) {
        this.content = content;
        this.path = path;
        this.flush = flush;
        this.callback = callback;
        this.sink = null;
        this.fd = -1;
        this.queue = [];
        this.queued = 0;
        this.written = 0;
        this.hasEnded = false;
        this.isOver = false;
        this.error = null;
        this.whenRemoved = null;
        this.isBusy = true;
        this.next = this.next.bind(this);
        fs.open(path, 'w', (error, fd) => {
            if (error) return this.finish(error, null);
            this.fd = fd;
            this.next(null, 0);
        });
    }

    write(piece) {
        if (this.error !== null) return;
        this.queue.push(piece);
        this.queued += piece.length;
        if (this.queued >= MAX_QUEUED) this.content.hold();
        if (!this.isBusy) this.next(null, 0);
    }

    end() {
        this.hasEnded = true;
        this.content.countRead();
        if (this.isOver) return;
        this.content.wait(this.queued);
        if (!this.isBusy) this.next(null, 0);
    }

    fail(error) {
        if (this.error === null) this.error = error;
        if (!this.isBusy) this.next(null, 0);
    }

    /* The last step is done, with `count` bytes of the queue written */
    next(error, count) {
        this.isBusy = true;
        if (error && this.error === null) this.error = error;
        this.written += count;
        this.queued -= count;
        const { queue } = this;
        while (count > 0 && count >= queue[0].length) count -= queue.shift().length;
        if (count > 0) queue[0] = queue[0].subarray(count);
        if (this.queued < MAX_QUEUED) this.content.release();
        if (this.error !== null) this.close();
        else if (queue.length === 1) fs.write(this.fd, queue[0], this.next);
        else if (queue.length > 1) fs.writev(this.fd, queue, this.next);
        else if (!this.hasEnded) this.isBusy = false;
        else if (this.flush) fs.fsync(this.fd, (error) => this.close(error));
        else this.close();
    }

    close(error) {
        fs.close(this.fd, (closeError) => {
            this.error ??= error ?? closeError;
            if (this.error === null) this.finish(null, null);
            else fs.unlink(this.path, (unlinkError) => this.finish(this.error, unlinkError));
        });
    }

    finish(error, unlinkError) {
        this.isOver = true;
        this.error = error;
        this.queue = [];
        this.content.done();
        this.callback(error, this.written);
        if (this.whenRemoved !== null) this.whenRemoved(unlinkError);
    }

    /* Removes the file, and calls back when that is done. Not after the callback */
    abandon(callback) {
        this.whenRemoved = callback;
        this.fail(new Error('The file is being removed'));
    }
}

/* Keeps a file in memory */
class FileCollector {
    constructor(content, callback) {
        this.content = content;
        this.callback = callback;
        this.sink = null;
        this.pieces = [];
    }

    write(piece) {
        addPiece(this.pieces, piece);
    }

    end() {
        this.content.countRead();
        /* (a copy where the pieces are parts of larger ones) */
        const { pieces } = this;
        const [piece] = pieces;
        let file;
        if (pieces.length !== 1) file = Buffer.concat(pieces);
        else file = this.content.form.isParsed && piece.length === piece.buffer.byteLength ? piece : Buffer.from(piece);
        process.nextTick(this.callback, file);
    }

    fail() {
        this.pieces = [];
    }
}

/* Where a file goes that nobody wants */
class Discard {
    constructor(content) {
        this.content = content;
        this.sink = undefined;
    }

    write() {}

    end() {
        this.content.countRead();
    }

    fail() {}
}

const Parser = isNative ? NativeParser : MultipartParser;
const Writer = isNative ? NativeWriter : FileWriter;

/* The content of a file. Its pieces are kept until it is known who takes them */
class Content {
    constructor(form) {
        this.form = form;
        this.taker = null;
        this.pieces = [];
        this.size = 0;
        /* for how much of MAX_WAITING it counts */
        this.waiting = 0;
        this.hasEnded = false;
        this.failure = null;
        this.isRead = false;
        this.onlimit = null;
        this.onfail = null;
    }

    /* ---- for the parser ---- */

    write(piece, isCut) {
        if (this.taker !== null) return this.taker.write(piece, isCut);
        addPiece(this.pieces, piece);
        this.size += piece.length;
        if (this.size >= this.form.maxHeld && !isCut) this.hold();
    }

    limit() {
        if (this.onlimit !== null) this.onlimit();
        if (this.isStreamed) this.taker.limit();
    }

    end() {
        this.hasEnded = true;
        if (this.taker === null) this.wait(this.size);
        else this.taker.end();
    }

    fail(error) {
        this.failure = error;
        this.pieces = [];
        if (this.taker !== null) this.taker.fail(error);
        /* in the next tick, as the "error" of a stream, which is what tells of it where there is one */
        if (!this.isStreamed && this.onfail !== null) process.nextTick(this.onfail, error);
    }

    /* ---- for who takes it ---- */

    take(taker) {
        const { form, pieces } = this;
        const { isHeld } = form;
        this.taker = taker;
        this.pieces = [];
        this.stopWaiting();
        /* What was kept goes first: the body goes on when this call is over, if it is not too much for the taker, too. (As
         * with a stream, it does so before the taker tells that it has all) */
        if (isHeld) process.nextTick(goOn, form);
        for (const piece of pieces) taker.write(piece, false);
        if (this.hasEnded) taker.end();
        else if (isNative) form.parser.connect();
        return taker;
    }

    /* Writes it to a new file, or over what is at the path; calls back with the error or null, and the size. What is
     * returned stops that: abandon(callback) */
    toFile(path, flush, callback) {
        return this.take(new Writer(this, path, flush, callback));
    }

    /* Calls back with all of it as a Buffer */
    toBuffer(callback) {
        this.take(isNative && !this.form.isWhole ? new NativeCollector(this, callback) : new FileCollector(this, callback));
    }

    /* Nobody takes it, unless somebody does within this tick (as after resume() of a stream) */
    drop() {
        process.nextTick(() => {
            if (this.taker === null) this.take(new Discard(this));
        });
    }

    /* Nobody can take it any more */
    get isGone() {
        return this.failure !== null || this.taker !== null;
    }

    get isStreamed() {
        return this.taker instanceof FileStream;
    }

    get isWritten() {
        return this.taker instanceof Writer;
    }

    /* A stream of it, made when first asked for, if nothing else took it */
    get stream() {
        if (this.taker === null) {
            const stream = new FileStream(this, this.form.fileHighWaterMark);
            stream.on('error', (error) => {
                if (this.onfail !== null) this.onfail(error);
            });
            this.take(stream);
            if (this.failure !== null) stream.destroy(this.failure);
        }
        return this.isStreamed ? this.taker : undefined;
    }

    /* ---- for the taker ---- */

    /* Too much of it waits */
    hold() {
        this.form.pause(this);
    }

    release() {
        this.form.resume(this);
    }

    /* All of it has come, and the taker is not done with it: `size` bytes wait, until done() */
    wait(size) {
        this.waiting = Math.max(size, this.isWritten ? COST_ON_DISK : COST);
        this.form.addWaiting(this.waiting);
    }

    stopWaiting() {
        if (this.form.holder === this) this.form.holder = null;
        this.form.addWaiting(-this.waiting);
        this.waiting = 0;
    }

    done() {
        this.stopWaiting();
        this.form.goOn();
    }

    /* Nobody reads the rest. (The form goes on when this call is over, which may come from who read it) */
    leave() {
        this.stopWaiting();
        process.nextTick(() => {
            if (this.hasEnded) this.countRead();
            this.form.goOn();
        });
    }

    /* It was read to its end, or nobody wants the rest. Counts once */
    countRead() {
        if (!this.isRead) this.form.contentRead();
        this.isRead = true;
    }
}

const goOn = (form) => form.goOn();

/* The body as a stream to write to, for pipe() and for options.streamHandler of express.multipart() */
class FormStream extends Writable {
    constructor(form, highWaterMark) {
        super({ highWaterMark: highWaterMark || undefined });
        this.form = form;
        form.stream = this;
        /* the request that is piped in, if the parser can have the rest of its body from the socket; the size of the last
         * piece */
        this.request = null;
        this.lastLength = 0;
        this.on('error', (error) => form.handler.fail(error));
        this.on('close', () => form.handler.complete());
    }

    _write(piece, encoding, callback) {
        this.lastLength = piece.length;
        this.form.write(piece, callback, false);
        /* (not from within this call, which may come from uWS) */
        if (this.request !== null) setImmediate(feed, this);
    }

    /* What came is malformed. As with busboy, what is left of the piece still counts, and pipe() gives no other to a stream
     * that fails: so none comes from the socket either */
    refuse(error) {
        this.request = null;
        this.form.isRefused = true;
        this.emit('error', error);
    }

    _final(callback) {
        const { form } = this;
        const end = () => form.end(callback);
        /* (the last piece from the socket may have filled a file, which the end comes behind) */
        if (form.isHeld) form.whenResumed = end;
        else end();
    }

    /* Also before its end: an application threw, see run(), or a streamHandler does it. (Without an error the body ends there,
     * which it may) */
    _destroy(error, callback) {
        const { form } = this;
        if (!error && !this.writableFinished) {
            error = form.parser.file !== null || form.parser.hasRest ? new Error('Unexpected end of file') : form.run('end');
        }
        if (error) form.stop(error);
        callback(error);
    }
}

function feed(stream) {
    const { request, form } = stream;
    /* (one that is parsed and held by a file counts, until it is called back for) */
    const parsed = form.isHeld ? stream.lastLength : 0;
    if (request === null || stream.writableLength !== parsed) return;
    if (request._feed(form)) stream.request = null;
}

class FormReader {
    /* options: those of MultipartParser and fileHighWaterMark. Throws for a Content-Type that is not one of a form */
    constructor(contentType, options) {
        this.parser = new Parser(boundaryOf(contentType), options);
        this.handler = null;
        /* what the body is written to, if it comes by a stream */
        this.stream = null;
        this.fileHighWaterMark = options.fileHighWaterMark;
        this.maxHeld = options.fileHighWaterMark || MAX_HELD;
        /* the number of files, and of those not read to their end */
        this.files = 0;
        this.unread = 0;
        /* what holds the body back: a file of which too much waits; all that waits of those that came whole; that others
         * have their turn. (The last two stop the parser within a piece) */
        this.holder = null;
        this.waiting = 0;
        this.isResting = false;
        this.whenResumed = null;
        this.whenRead = null;
        /* the body came in one piece, and was parsed where uWS had it; the parser has it from the socket, which is paused */
        this.isWhole = false;
        this.isParsed = false;
        this.isFed = false;
        this.isPaused = false;
        /* the parser is at work; is not to find anything any more; or gets no other piece, see FormStream */
        this.isParsing = false;
        this.isOver = false;
        this.isRefused = false;
        /* the bytes that had come from the socket when the request last looked, for its timeout */
        this.receivedBefore = 0;
    }

    start(handler) {
        this.handler = this.parser.handler = handler;
    }

    /* The parser does a step. What the application throws in there fails the form, as that of a stream does which throws when
     * pipe() writes to it (since Node 24: before, nobody catches that, and it ends the process) */
    run(step, a, b) {
        this.isParsing = true;
        try {
            return this.parser[step](a, b);
        } catch (error) {
            if (this.stream !== null) {
                this.stream.destroy(error);
            } else {
                this.stop(error);
                process.nextTick(() => this.handler.fail(error));
            }
            return undefined;
        } finally {
            this.isParsing = false;
        }
    }

    /* A piece of the body; isLast: there is no other. Calls back when there may be more */
    write(piece, callback, isLast) {
        this.isWhole = isLast;
        this.isParsed = Array.isArray(piece);
        this.run('write', piece, isLast);
        this.whenResumed = callback;
        this.goOn();
    }

    /* The rest of the body goes to the parser of the addon from the socket: body is the res of uWS, or what its req.onData()
     * returned. Calls done() after the last piece, or lost() when the connection closed before. False when there is nothing
     * to read */
    read(body, done, lost) {
        this.isFed = this.parser.read(body, (events, isLast) => {
            if (events === null) return lost();
            if (!this.isRefused) this.run('deliver', events, null);
            if (isLast) done();
            this.goOn();
        });
        if (this.isFed && this.isHeld) this.pauseSocket(true);
        return this.isFed;
    }

    get received() {
        return this.parser.received;
    }

    get isHeld() {
        return this.holder !== null || this.isStopped;
    }

    /* Within a piece, or it may have been */
    get isStopped() {
        return this.parser.isStopped || this.parser.hasRest;
    }

    /* Too much of a file waits: no more of the body is read until resume(). One file does that at a time, as in busboy: the
     * first in a piece */
    pause(content) {
        if (this.holder !== null || this.isOver) return;
        this.holder = content;
        if (this.isFed) this.pauseSocket(true);
    }

    resume(content) {
        if (this.holder === content) this.holder = null;
        this.goOn();
    }

    addWaiting(size) {
        this.waiting += size;
        this.stopOrNot();
    }

    stopOrNot() {
        this.parser.isStopped = !this.isOver && (this.isResting || this.waiting >= MAX_WAITING);
        if (this.isFed && this.parser.isStopped) this.pauseSocket(true);
    }

    pauseSocket(isPaused) {
        if (this.isPaused !== isPaused) this.parser.pause(isPaused);
        this.isPaused = isPaused;
    }

    /* Goes on with the body, unless something still holds it back: first with what is left of the piece */
    goOn() {
        if (this.isParsing || this.parser.isStopped) return;
        if (this.parser.hasRest) this.run('resume');
        if (this.isHeld) return;
        if (this.isFed) this.pauseSocket(false);
        const callback = this.whenResumed;
        this.whenResumed = null;
        if (callback !== null) callback();
    }

    /* That was all of the body. Calls back when its files have been read, with null or the error of what came behind the
     * end of the form, or at once with that of a form without an end */
    end(callback) {
        if (this.isStopped) {
            const end = () => this.end(callback);
            this.whenResumed = end;
            return;
        }
        const error = this.run('end');
        if (error === undefined) return;
        const called = () => callback(error);
        if (this.unread === 0 || (error !== null && error.message !== MALFORMED_HEADER)) called();
        else this.whenRead = called;
    }

    /* There will be no more of the body */
    abort(error) {
        this.handler.fail(error, true);
        this.stop(error);
    }

    /* What is still to come is dropped, and the file that is being read fails with the error */
    stop(error) {
        this.isOver = true;
        this.holder = null;
        this.parser.destroy(error);
        this.stopOrNot();
        this.goOn();
    }

    open() {
        this.unread++;
        if (++this.files % FILES_PER_TURN === 0) this.rest();
        return new Content(this);
    }

    rest() {
        this.isResting = true;
        this.stopOrNot();
        setImmediate(() => {
            this.isResting = false;
            this.stopOrNot();
            this.goOn();
        });
    }

    contentRead() {
        if (--this.unread === 0 && this.whenRead !== null) this.whenRead();
    }
}

/* ---- what both the middleware and readForm() take ---- */

const MAX_FIELD_SIZE = 1024 * 1024;

function validateLimits(limits) {
    for (const key of Object.keys(limits)) {
        const value = limits[key];
        if (value != null && value !== Infinity && !(Number.isInteger(value) && value >= 0)) {
            throw new TypeError(`Expected limits.${key} to be a non-negative integer or Infinity`);
        }
    }
}

/* What the parser is told: a value or a file is too large, and parts are too many, from one more than is allowed */
const NO_LIMITS = { fieldSize: MAX_FIELD_SIZE + 1, fileSize: Infinity, files: Infinity, fields: Infinity, parts: Infinity };

function parserLimits(limits) {
    if (!limits) return NO_LIMITS;
    const { fieldSize, fileSize, files, fields, parts } = limits;
    return {
        fieldSize: (fieldSize ?? MAX_FIELD_SIZE) + 1,
        fileSize: (fileSize ?? Infinity) + 1,
        files: files ?? Infinity,
        fields: fields ?? Infinity,
        parts: (parts ?? Infinity) + 1,
    };
}

/* What a browser escapes in a name, and no more: a "%" of the user is not escaped */
const ESCAPED = /%(?:0A|0D|22)/gi;
const unescapeCharacter = (escaped) => (escaped === '%22' ? '"' : escaped === '%0D' || escaped === '%0d' ? '\r' : '\n');
const unescapeName = (name) => (name.includes('%') ? name.replace(ESCAPED, unescapeCharacter) : name);

/* Sets a property of what an application gave as an error, which may be a string */
const tag = (error, key, value) => Reflect.set(Object(error), key, value);

module.exports = { FormReader, FormStream, validateLimits, parserLimits, unescapeName, tag };
