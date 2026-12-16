/* uWS.readForm(): a form with files, read from the response object of the raw API as it arrives. What it adds to FormReader
 * is who gets the parts, and that there is one call at the end, when nothing is open and, after an error, nothing is left
 * on the disk. See docs/index.d.ts. */
'use strict';

const { AsyncResource } = require('node:async_hooks');
const fs = require('node:fs');
const { isNative, isAborted } = require('./multipart-native');
const { FormReader, parserLimits, validateLimits, unescapeName, tag } = require('./multipart-reader');

const MESSAGES = {
    LIMIT_PART_COUNT: 'Too many parts',
    LIMIT_FILE_COUNT: 'Too many files',
    LIMIT_FIELD_COUNT: 'Too many fields',
    LIMIT_FILE_SIZE: 'File too large',
    LIMIT_FIELD_VALUE: 'Field value too long',
};

function coded(code, message, field) {
    const error = new Error(message);
    error.code = code;
    if (field !== undefined) error.field = field;
    return error;
}

const NO_BYTES = Buffer.alloc(0);

/* What an application threw or rejected with. (Without anything it would be no error) */
const errorOf = (error) => error ?? new Error('The form was refused without an error');

/* Hands the pieces of a file to a function, the next one when the promise it returned for the last is fulfilled. Calls
 * back when the function is done with all of them, or with an error when it will not be called again */
class PieceTaker {
    constructor(content, take, callback) {
        this.content = content;
        this.take = take;
        this.callback = callback;
        this.sink = null;
        this.queue = [];
        this.queued = 0;
        this.size = 0;
        this.isBusy = false;
        this.error = null;
    }

    write(piece) {
        if (this.error !== null) return;
        this.queue.push(piece);
        this.queued += piece.length;
        this.next();
        if (this.isBusy) this.content.hold();
    }

    end() {
        this.content.countRead();
        if (this.error !== null) return;
        this.queue.push(null);
        this.next();
        if (this.isBusy) this.content.wait(this.queued);
    }

    /* It failed, or the file did */
    fail(error) {
        if (this.error !== null) return;
        this.error = error;
        this.queue = [];
        if (!this.isBusy) this.finish();
    }

    finish() {
        this.content.done();
        this.callback(this.error, this.size);
    }

    next() {
        while (!this.isBusy && this.queue.length > 0) {
            const piece = this.queue.shift();
            let result;
            try {
                result = this.take(piece ?? NO_BYTES, piece === null);
            } catch (error) {
                return this.fail(errorOf(error));
            }
            if (piece !== null) {
                this.size += piece.length;
                this.queued -= piece.length;
            }
            if (typeof result?.then !== 'function') {
                if (piece === null) this.finish();
                continue;
            }
            this.isBusy = true;
            Promise.resolve(result).then(() => {
                this.isBusy = false;
                if (this.error !== null || piece === null) return this.finish();
                this.next();
                if (!this.isBusy) this.content.release();
            }, (error) => {
                this.isBusy = false;
                this.error ??= errorOf(error);
                this.finish();
            });
        }
    }
}

/* The handler of the parser */
class Form {
    constructor({ limits, field, file }, callback) {
        this.onField = field;
        this.onFile = file;
        this.callback = callback;
        this.scope = new AsyncResource('uWS.readForm');
        this.res = null;
        this.reader = null;
        this.options = { limits: parserLimits(limits), charset: 'utf8', parameterCharset: 'utf8', preservePath: false, fileHighWaterMark: undefined };
        this.files = [];
        /* how many files somebody is not done with yet */
        this.pending = 0;
        this.isRead = false;
        this.failure = null;
        this.isDone = false;
        this.isLost = false;
    }

    /* ---- what the parser calls ---- */

    open() {
        return this.reader.open();
    }

    field(name, value, truncated) {
        if (this.failure !== null) return;
        if (name === undefined || value === undefined) return this.fail(coded('MALFORMED_FORM', 'Field name missing, or unknown charset'));
        if (truncated) return this.limit('LIMIT_FIELD_VALUE', unescapeName(name));
        if (this.onField === undefined) return;
        try {
            this.onField(unescapeName(name), value);
        } catch (error) {
            this.fail(errorOf(error));
        }
    }

    file(content, name, filename, encoding, type) {
        /* (a browser sends one without a name and content where no file was chosen) */
        if (this.failure !== null || !filename || this.onFile === undefined) return content.drop();
        if (name === undefined) return this.fail(coded('MALFORMED_FORM', 'Field name missing, or unknown charset'));
        const file = { name: unescapeName(name), filename: unescapeName(filename), type, size: 0 };
        const onlimit = () => {
            this.limit('LIMIT_FILE_SIZE', file.name);
            /* (its last call would say that the function has all of the file) */
            if (content.taker instanceof PieceTaker) content.taker.fail(this.failure);
        };
        content.onlimit = onlimit;
        let taker;
        try {
            taker = this.onFile(file);
        } catch (error) {
            return this.fail(errorOf(error));
        }
        if (typeof taker?.then === 'function') Promise.resolve(taker).then((taker) => this.give(content, file, taker), (error) => this.fail(errorOf(error)));
        else this.give(content, file, taker);
    }

    give(content, file, taker) {
        if (this.failure !== null || taker === undefined || taker === null) return content.drop();
        const done = (error, size) => {
            file.size = size;
            this.pending--;
            if (error === null) return this.finishIfDone();
            /* (if it was one on the disk, it is removed by now) */
            this.files.splice(this.files.lastIndexOf(file), 1);
            this.fail(error);
            /* (not from within the parser) */
            process.nextTick(() => this.finishIfDone());
        };
        this.pending++;
        this.files.push(file);
        if (typeof taker === 'function') {
            content.take(new PieceTaker(content, taker, done));
            return;
        }
        file.path = taker;
        try {
            content.toFile(taker, false, done);
        } catch (error) {
            done(error, 0);
        }
    }

    limit(code, field) {
        this.fail(coded(code, MESSAGES[code], field));
    }

    error(error) {
        this.fail(coded('MALFORMED_FORM', error.message));
    }

    /* ---- the end ---- */

    /* The body has come */
    end() {
        this.reader.end((error) => {
            this.isRead = true;
            if (error !== null) this.fail(coded('MALFORMED_FORM', error.message));
            this.finishIfDone();
        });
    }

    /* Only the first error is told. The file that is being read is not complete then, and what is still to come is dropped */
    fail(error) {
        if (this.failure !== null || this.isDone) return;
        this.failure = error;
        /* (not from within the parser) */
        process.nextTick(() => {
            this.reader.stop(error);
            this.finishIfDone();
        });
    }

    /* The client may have left since the last piece came: nobody tells then, but the response is gone */
    get hasLeft() {
        this.isLost ||= isNative && isAborted(this.res);
        return this.isLost;
    }

    finishIfDone() {
        if (this.isDone || this.pending > 0) return;
        if (this.failure === null) {
            if (!this.isRead) return;
            if (!this.hasLeft) return this.finish(null, this.files);
            this.failure = aborted();
        }
        this.isDone = true;
        /* The files that came whole before the error are removed */
        const stored = this.files.filter((file) => file.path !== undefined);
        const storageErrors = [];
        const removeNext = (failure) => {
            if (failure) storageErrors.push(failure);
            if (stored.length > 0) return fs.unlink(stored.pop().path, removeNext);
            /* That the client has left is told instead of any other error, as it is what the application has to know: the
             * response is not to be used */
            const error = this.hasLeft && this.failure.code !== 'ABORTED' ? aborted(this.failure) : this.failure;
            if (storageErrors.length > 0) tag(error, 'storageErrors', storageErrors);
            this.finish(error);
        };
        removeNext(null);
    }

    finish(error, files) {
        this.isDone = true;
        this.scope.runInAsyncScope(this.callback, undefined, error, files);
    }
}

function aborted(cause) {
    const error = coded('ABORTED', 'The client left');
    if (cause !== undefined) error.cause = cause;
    return error;
}

/* Where there is no addon (Bun): the body from onData() */
function readData(res, reader, done, lost) {
    res._onAborted ??= () => {};
    res._lost = lost;
    res.onData((chunk, isLast) => {
        let isTaken = false;
        let isPaused = false;
        reader.write(Buffer.from(chunk), () => {
            isTaken = true;
            if (isPaused && !res._done) res.resume();
        }, false);
        if (isLast) {
            done();
        } else if (!isTaken && !res._done) {
            isPaused = true;
            res.pause();
        }
    });
}

function readForm(res, contentType, options, callback) {
    if (typeof callback !== 'function') throw new TypeError('readForm: callback must be a function');
    if (options.limits) validateLimits(options.limits);
    const form = new Form(options, callback);
    try {
        form.reader = new FormReader(contentType, form.options);
    } catch (error) {
        /* (read all the same: the client is watched until the response) */
        form.reader = new FormReader('multipart/form-data; boundary=none', form.options);
        form.error(error);
    }
    const { reader } = form;
    form.res = res;
    reader.start(form);
    const done = () => form.end();
    const lost = () => {
        form.isLost = true;
        form.fail(aborted());
    };
    try {
        if (isNative) reader.read(res, done, lost);
        else readData(res, reader, done, lost);
    } catch (error) {
        /* (what uWS throws for a response that is gone is no TypeError) */
        if (error instanceof TypeError) throw error;
        lost();
    }
}

module.exports = readForm;
