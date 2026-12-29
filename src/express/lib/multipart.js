/* express.multipart(): forms with files (multipart/form-data), with the interface and the results of multer 2.5.0: the
 * same options, req.body, req.file and req.files, the same calls of fileFilter, destination, filename and of a storage
 * engine, the same errors, and the files already stored removed after one.
 *
 * Where it differs from multer: the two built-in storages take the bytes from the parser, without a stream (file.stream
 * is made for who reads it); the forms of which multer never hears the end are errors (see multipart-parser.js); and a
 * request whose client left before the middleware was called fails, where multer waits for ever. */
'use strict';

const { AsyncResource } = require('node:async_hooks');
const { finished, pipeline, getDefaultHighWaterMark } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const { isNative } = require('./multipart-native');
const { ownOnBun } = require('./cached');
const { FormReader, FormStream, validateLimits, parserLimits, unescapeName, tag } = require('./multipart-reader');

/* Loaded on first use: for the names of files */
let crypto;

const MESSAGES = {
    LIMIT_PART_COUNT: 'Too many parts',
    LIMIT_FILE_SIZE: 'File too large',
    LIMIT_FILE_COUNT: 'Too many files',
    LIMIT_FIELD_KEY: 'Field name too long',
    LIMIT_FIELD_VALUE: 'Field value too long',
    LIMIT_FIELD_COUNT: 'Too many fields',
    LIMIT_UNEXPECTED_FILE: 'Unexpected file field',
    MISSING_FIELD_NAME: 'Field name missing',
    LIMIT_FIELD_NESTING: 'Field name nesting too deep',
    LIMIT_FIELD_ARRAY_INDEX: 'Field name array index too large',
    STREAM_DESTROYED: 'File stream was destroyed',
    INVALID_FIELD_NAME: 'Invalid field name',
};

/* A function and not a class, so that its properties are those of multer's, in JSON too */
function MulterError(code, field, filename) {
    Error.captureStackTrace(this, this.constructor);
    this.name = this.constructor.name;
    this.message = MESSAGES[code] || `Unknown error: ${code}`;
    this.code = code;
    if (field) this.field = field;
    if (filename) this.filename = filename;
}
MulterError.prototype = Object.create(Error.prototype, { constructor: { value: MulterError, writable: true, configurable: true } });

/* ---- names ---- */

/* A Content-Type that multer parses: media-typer 0.3.0 takes it, and it is multipart. Of any other request nothing is
 * read */
const MULTIPART = /^ *multipart\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126} *(?:; *[!#$%&'*+\-.^_`|~0-9A-Za-z]+ *= *(?:"(?:[ !#-[\]-~\x80-\xff]|\\[ -~])*"|[!#$%&'*+\-.^_`|~0-9A-Za-z]+) *)*$/i;

function isMultipart(headers) {
    return (headers['transfer-encoding'] !== undefined || !isNaN(headers['content-length'])) && MULTIPART.test(headers['content-type']);
}

/* (the brackets at the end are a group of their own: those of a[b[] belong to the key "b[") */
const PATH = /^[^[]+(?:\[[^\]]+\])*(\[\])?$/;
const INDEX = /^\d+$/;

/* The string that V8 has for the name of a property. A line that adds a property to an object without a prototype keeps
 * the last name it added by identity: while every request brings a new string for the one name of a form, V8 never gets
 * to optimize the function (--trace-opt-verbose: "IC changed") */
function asKey(text) {
    const object = Object.create(null);
    object[text] = undefined;
    return Object.keys(object)[0];
}

/* A name of the form: the text without what browsers escape, and where its value goes. a[b][0][] is the key a, the
 * steps ["b", 0] (strings for properties, numbers for indices) and an array at the end that it is appended to; a name
 * that is no such path is one key as it is. depth and maxIndex are for the limits */
function parseName(rawName) {
    const text = asKey(unescapeName(rawName));
    const depth = text.split('[').length - 1;
    const path = depth === 0 ? null : PATH.exec(text);
    if (path === null) return { text, key: text, steps: [], appends: false, depth, maxIndex: -1 };
    const bracket = text.indexOf('[');
    const appends = path[1] !== undefined;
    const steps = text.slice(bracket + 1, appends ? -2 : undefined).split(/\]\[?/);
    steps.pop();
    for (let i = 0; i < steps.length; i++) steps[i] = INDEX.test(steps[i]) ? parseInt(steps[i], 10) : asKey(steps[i]);
    /* (multer looks for them in the text: in a[b[7] too, which has none) */
    const maxIndex = Math.max(-1, ...Array.from(text.matchAll(/\[(\d+)\]/g), (match) => Number(match[1])));
    return { text, key: asKey(text.slice(0, bracket)), steps, appends, depth, maxIndex };
}

/* An application has few names, which come with every form */
const MAX_NAMES = 1000;
const MAX_NAME_LENGTH = 100;
const names = new Map();

function readName(rawName) {
    let name = names.get(rawName);
    if (name === undefined) {
        const own = ownOnBun(rawName);
        name = parseName(own);
        if (own.length <= MAX_NAME_LENGTH) {
            if (names.size === MAX_NAMES) names.clear();
            names.set(own, name);
        }
    }
    return name;
}

/* How many objects and arrays the brackets of the names of a form may make: so many, or so many for each field, if that is
 * more. "[a]" makes one of about 200 bytes in a name, and a name has room for 5400 */
const MAX_NESTED = 1000;
const MAX_NESTED_PER_FIELD = 4;

/* Sets the value of a name in the body as append-field 1.0.0 does, for multer: a name that comes again makes an array,
 * brackets nest. Returns how many objects and arrays the brackets made. Throws where an array gets too long */
function appendField(body, name, value) {
    let target = body;
    let { key } = name;
    let made = 0;
    for (const step of name.steps) {
        if (target[key] === undefined) made++;
        target = descend(target, key, typeof step === 'number');
        key = step;
    }
    setValue(target, key, value, name.appends);
    return made;
}

/* Adds a property. An engine has a place ready for each index up to the last one: 12 kB for that of a[1000]. Where one is
 * far behind the others it is defined as what it is not at first, which makes the engine keep only what is there */
const FAR = 16;

function add(target, key, value) {
    if (typeof key === 'number' && key > (Array.isArray(target) ? target.length : 0) + FAR) {
        Object.defineProperty(target, key, { value, writable: false, enumerable: true, configurable: true });
        Object.defineProperty(target, key, { writable: true });
    } else {
        target[key] = value;
    }
}

function setValue(target, key, value, appends) {
    let current = target[key];
    /* a value for a name that has properties goes under '' of them */
    while (typeof current === 'object' && !Array.isArray(current)) {
        target = current;
        key = '';
        appends = false;
        current = target[key];
    }
    if (current === undefined) add(target, key, appends ? [value] : value);
    else if (typeof current === 'object') current.push(value);
    else target[key] = [current, value];
}

/* What target[key] holds for the next step: made when there is nothing, an object instead of a value or, for the name of
 * a property, of an array */
function descend(target, key, forIndex) {
    const current = target[key];
    if (current === undefined) {
        const made = forIndex ? [] : Object.create(null);
        add(target, key, made);
        return made;
    }
    if (typeof current === 'object') {
        if (forIndex || !Array.isArray(current)) return current;
        const object = Object.create(null);
        /* (by its keys: one index can make the array four billion long) */
        for (const index of Object.keys(current)) {
            if (index < current.length && current[index] !== undefined) add(object, Number(index), current[index]);
        }
        return (target[key] = object);
    }
    const object = Object.create(null);
    object[''] = current;
    return (target[key] = object);
}

/* ---- the storages ---- */

const tmpdir = (req, file, callback) => callback(null, require('node:os').tmpdir());

function randomName(req, file, callback) {
    crypto ??= require('node:crypto');
    callback(null, crypto.randomBytes(16).toString('hex'));
}

/* The files being written, by their file object, for _removeFile: what stops that and removes them */
const writing = new WeakMap();

/* Writes file.stream, for an engine that hands its files on to this one. As Content.toFile() in multipart-reader.js */
function writeStream(stream, finalPath, flush, callback) {
    const output = fs.createWriteStream(finalPath, { flush });
    let isOpened = false;
    let isAbandoned = false;
    output.once('open', () => {
        isOpened = true;
    });
    const remove = (removed) => (isOpened ? fs.unlink(finalPath, removed) : removed(null));
    pipeline(stream, output, (error) => {
        if (error && !isAbandoned) finished(output, () => remove(() => callback(error)));
        else callback(error, output.bytesWritten);
    });
    return {
        abandon(removed) {
            isAbandoned = true;
            finished(output.destroy(), () => remove(removed));
        },
    };
}

class DiskStorage {
    constructor(options) {
        const { destination, filename, flush } = options || {};
        this.getFilename = filename || randomName;
        this.flush = Boolean(flush);
        if (typeof destination === 'string') {
            fs.mkdirSync(destination, { recursive: true });
            this.getDestination = (req, file, callback) => callback(null, destination);
        } else {
            this.getDestination = destination || tmpdir;
        }
    }

    /* content is where the middleware has the bytes; another engine that calls this has them in file.stream */
    _handleFile(req, file, callback, content) {
        this.getDestination(req, file, (error, destination) => {
            if (error) return callback(error);
            this.getFilename(req, file, (error, filename) => {
                if (error) return callback(error);
                const finalPath = path.join(destination, filename);
                const direct = content !== undefined && !content.isStreamed;
                if (direct ? content.isGone : file.stream.destroyed) return callback(new MulterError('STREAM_DESTROYED'));
                file.path = finalPath;
                const done = (error, size) => {
                    writing.delete(file);
                    if (error) callback(error);
                    else callback(null, { destination, filename, path: finalPath, size });
                };
                let writer;
                try {
                    writer = direct ? content.toFile(finalPath, this.flush, done) : writeStream(file.stream, finalPath, this.flush, done);
                } catch (error) {
                    /* a path that no file can have: the name that a client sends may have a null byte in it */
                    return callback(error);
                }
                writing.set(file, writer);
            });
        });
    }

    _removeFile(req, file, callback) {
        const finalPath = file.path;
        delete file.destination;
        delete file.filename;
        delete file.path;
        const writer = writing.get(file);
        if (writer === undefined) fs.unlink(finalPath, callback);
        else writer.abandon(callback);
    }
}

class MemoryStorage {
    _handleFile(req, file, callback, content) {
        const done = (buffer) => callback(null, { buffer, size: buffer.length });
        if (content !== undefined && !content.isStreamed) return content.toBuffer(done);
        const pieces = [];
        file.stream.on('data', (piece) => pieces.push(piece));
        file.stream.on('end', () => done(Buffer.concat(pieces)));
    }

    _removeFile(req, file, callback) {
        delete file.buffer;
        callback(null);
    }
}

/* ---- the upload of one request ---- */

/* The longest form that is waited for whole, where it comes after the middleware was called: what the stream of a request
 * holds before it stops reading */
const MAX_AWAITED = getDefaultHighWaterMark(false);

/* file.stream, as a storage engine gets it: made when it is first read. (One getter for all files: with one of its own each
 * would be an object that V8 is slow with) */
const CONTENT = Symbol('content');
const STREAM = {
    configurable: true,
    get() {
        return this[CONTENT].stream;
    },
};

/* How the files of a request are handed over: not at all, in req.file, or in req.files, an array or an object of arrays
 * by field name */
const NONE = 0;
const VALUE = 1;
const ARRAY = 2;
const OBJECT = 3;

/* What multer does with a form while it is parsed: the handler of the parser. `selection` is what single(), array(),
 * fields() and none() accept, [{ name, maxCount }], null for any() */
class Upload {
    constructor(multer, strategy, selection, limits, req, scope, next) {
        this.multer = multer;
        this.storage = multer.storage;
        this.strategy = strategy;
        this.selection = selection;
        /* how many files there are of each of the selection */
        this.accepted = null;
        this.limits = limits;
        this.req = req;
        this.scope = scope;
        this.next = next;
        this.form = new FormReader(req.headers['content-type'], {
            limits: parserLimits(limits),
            charset: multer.defCharset || 'utf8',
            parameterCharset: multer.defParamCharset,
            preservePath: multer.preservePath,
            fileHighWaterMark: multer.fileHwm,
        });
        /* the number of fields, and of objects and arrays that their names made */
        this.fields = 0;
        this.nested = 0;
        /* the stream the request is piped into; null for a body that came whole, whose end is over then */
        this.input = null;
        this.isOver = false;
        this.whenOver = null;

        /* the form is parsed to its end; the error of the request is known; next() was called, or waits for the end of
         * the request; the files to remove were taken from the lists below */
        this.isRead = false;
        this.hasFailed = false;
        this.isDone = false;
        this.isCleaned = false;

        /* the storage has them; their number, and what waits for it to be 0 */
        this.storing = new Set();
        this.pending = 0;
        this.whenIdle = null;
        this.stored = [];
        this.removed = null;
    }

    /* ---- what the parser calls ---- */

    open() {
        return this.form.open();
    }

    field(rawName, value, truncated) {
        if (rawName === undefined) return this.fail(new MulterError('MISSING_FIELD_NAME'));
        /* (as more of them would make it worse, though the form has failed) */
        if (this.isTooNested) return;
        const { limits } = this;
        const name = readName(rawName);
        if (truncated) return this.fail(new MulterError('LIMIT_FIELD_VALUE', name.text));
        if (limits) {
            if (rawName.length > limits.fieldNameSize) return this.fail(new MulterError('LIMIT_FIELD_KEY'));
            if (name.depth > limits.fieldNestingDepth) return this.fail(new MulterError('LIMIT_FIELD_NESTING', name.text));
            if (name.maxIndex > limits.fieldArrayIndexLimit) return this.fail(new MulterError('LIMIT_FIELD_ARRAY_INDEX', name.text));
        }
        this.fields++;
        try {
            this.nested += appendField(this.req.body, name, value);
        } catch {
            this.fail(new MulterError('INVALID_FIELD_NAME', name.text));
        }
        if (this.isTooNested) this.fail(new MulterError('LIMIT_FIELD_NESTING', name.text));
    }

    /* Where the application has no limit of its own for that (limits.fieldNestingDepth) */
    get isTooNested() {
        return this.nested > MAX_NESTED && this.nested > this.fields * MAX_NESTED_PER_FIELD && this.limits?.fieldNestingDepth === undefined;
    }

    /* (Where nobody takes a file its content is dropped, also after an error: others are still being stored then, which
     * may be behind it) */
    file(content, rawName, rawFilename, encoding, mimetype) {
        if (rawName === undefined) {
            content.drop();
            return this.fail(new MulterError('MISSING_FIELD_NAME'));
        }
        if (!rawFilename) return content.drop();
        if (this.limits && rawName.length > this.limits.fieldNameSize) {
            content.drop();
            return this.fail(new MulterError('LIMIT_FIELD_KEY'));
        }
        const { req } = this;
        const file = { fieldname: readName(rawName).text, originalname: unescapeName(rawFilename), encoding, mimetype };
        const placeholder = this.insertPlaceholder(file.fieldname);

        /* what has to be known of the content before the filter called back */
        let isTooLarge = false;
        let isAccepted = false;
        const tooLarge = () => this.fail(new MulterError('LIMIT_FILE_SIZE', file.fieldname, originalname));
        const { originalname } = file;
        const onlimit = () => {
            isTooLarge = true;
            if (isAccepted) tooLarge();
        };
        content.onlimit = onlimit;
        /* the storage is done with it, or never will be */
        let isCounted = false;
        const settle = () => {
            if (!isCounted) return;
            isCounted = false;
            if (--this.pending === 0 && this.whenIdle !== null) {
                const { whenIdle } = this;
                this.whenIdle = null;
                whenIdle();
            }
        };
        const onfail = (error) => {
            /* (a file being written is removed first, then the storage calls back) */
            if (!content.isWritten) settle();
            this.fail(error);
        };
        content.onfail = onfail;

        this.filter(file, (error, isIncluded) => {
            /* (an application that calls back twice with the same answer) */
            if (isAccepted && !this.hasFailed && !error && isIncluded) return;
            if (this.hasFailed || error || !isIncluded || isTooLarge) {
                this.removePlaceholder(placeholder);
                content.drop();
                if (!this.hasFailed && error) this.fail(error);
                else if (!this.hasFailed && isIncluded) tooLarge();
                return;
            }
            isAccepted = true;
            isCounted = true;
            this.pending++;
            Object.defineProperty(file, CONTENT, { configurable: true, value: content });
            Object.defineProperty(file, 'stream', STREAM);
            this.storing.add(file);
            this.storage._handleFile(req, file, (error, info) => {
                this.storing.delete(file);
                /* (its stream: the storage may look at that later) */
                if (error) content.stream?.leave();
                if (isTooLarge) {
                    this.removePlaceholder(placeholder);
                    if (!error) this.stored.push({ ...file, ...info });
                    return settle();
                }
                if (error) {
                    this.removePlaceholder(placeholder);
                    settle();
                    return this.fail(error);
                }
                const result = { ...file, ...info };
                if (this.isCleaned) {
                    /* too late for the list of files to remove, unless it had a path by then */
                    const settled = () => {
                        this.removePlaceholder(placeholder);
                        settle();
                    };
                    return this.removed.has(file) ? settled() : this.storage._removeFile(req, result, settled);
                }
                if (this.strategy === VALUE) {
                    req.file = result;
                } else {
                    /* (V8 keeps an object that a property was deleted of as a table: three times the size, and slower) */
                    if (Object.keys(result)[0] !== 'fieldname') delete placeholder.fieldname;
                    Object.assign(placeholder, result);
                }
                this.stored.push(result);
                settle();
                this.finishIfComplete();
            }, content);
        });
    }

    limit(code) {
        this.fail(new MulterError(code));
    }

    error(error) {
        if (this.input === null) this.fail(error);
        else this.input.refuse(error);
    }

    /* The end of the form came, and its files were read; also called after an error */
    complete() {
        this.isRead = true;
        this.finishIfComplete();
    }

    /* ---- files ---- */

    /* Asks the application whether it takes the file, once it is one of the selection. What it does not take makes room
     * for another */
    filter(file, callback) {
        const { req, selection } = this;
        const { fileFilter } = this.multer;
        if (selection === null) return fileFilter(req, file, callback);
        let index = selection.length - 1;
        while (index >= 0 && String(selection[index].name) !== file.fieldname) index--;
        this.accepted ??= new Array(selection.length).fill(0);
        const maxCount = index < 0 ? 0 : typeof selection[index].maxCount === 'number' ? selection[index].maxCount : Infinity;
        if (!(maxCount - this.accepted[index] > 0)) {
            return callback(new MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname, file.originalname));
        }
        this.accepted[index]++;
        let isAnswered = false;
        fileFilter(req, file, (error, isIncluded) => {
            if (!isAnswered && (error || !isIncluded)) this.accepted[index]--;
            isAnswered = true;
            callback(error, isIncluded);
        });
    }

    /* The place of a file in req.files, which are in the order of the form */
    insertPlaceholder(fieldname) {
        const placeholder = { fieldname };
        const { files } = this.req;
        if (this.strategy === ARRAY) files.push(placeholder);
        else if (this.strategy === OBJECT) {
            if (files[fieldname]) files[fieldname].push(placeholder);
            else files[fieldname] = [placeholder];
        }
        return placeholder;
    }

    removePlaceholder(placeholder) {
        if (this.strategy < ARRAY) return;
        const { files } = this.req;
        const list = this.strategy === ARRAY ? files : files[placeholder.fieldname];
        if (!list) return;
        const index = list.lastIndexOf(placeholder);
        if (index !== -1) list.splice(index, 1);
        if (this.strategy === OBJECT && list.length === 0) delete files[placeholder.fieldname];
    }

    /* ---- the end ---- */

    finishIfComplete() {
        if (this.isRead && this.pending === 0 && !this.hasFailed) this.finish();
    }

    /* The first error is the one of the request. The files stored are removed, once those being stored are done; when the
     * request failed they are not waited for */
    fail(error, requestFailed) {
        if (this.hasFailed || this.isDone) return;
        this.hasFailed = true;
        const cleanUp = () => {
            this.isCleaned = true;
            const unfinished = [...this.storing].filter((file) => file.path);
            this.storing.clear();
            this.removed = new Set(unfinished);
            this.remove(this.stored.concat(unfinished), error);
        };
        if (requestFailed || this.pending === 0) cleanUp();
        else this.whenIdle = cleanUp;
    }

    /* One file after the other, letting others in between */
    remove(files, error) {
        const errors = [];
        const removeNext = (index) => {
            if (index === files.length) {
                tag(error, 'storageErrors', errors);
                return this.finish(error);
            }
            const file = files[index];
            this.storage._removeFile(this.req, file, (failure) => {
                if (failure) {
                    tag(failure, 'file', file);
                    tag(failure, 'field', file.fieldname);
                    errors.push(failure);
                }
                if (index + 1 < files.length) setImmediate(removeNext, index + 1);
                else removeNext(index + 1);
            });
        };
        removeNext(0);
    }

    /* An error is answered when the rest of the request has come: a client that is still sending would not read the
     * response */
    finish(error) {
        if (this.isDone) return;
        this.isDone = true;
        const { req, next } = this;
        /* (the rest of the piece is still parsed, as in busboy) */
        if (error) setImmediate(() => this.form.stop(error));
        if (this.input === null) {
            const answer = () => next(error);
            if (this.isOver) answer();
            else this.whenOver = answer;
            return;
        }
        req.unpipe(this.input);
        req.resume();
        if (!error || !req.readable || req.destroyed) return next(error);
        let isAnswered = false;
        const answer = () => {
            if (!isAnswered) next(error);
            isAnswered = true;
        };
        req.once('end', answer);
        req.once('error', answer);
        req.once('close', answer);
    }

    /* ---- the beginning ---- */

    /* Has the request wait for all of a body without being a stream (_awaitBody in ../http.js), to read it as one that came
     * whole. False where it does not. The listeners are those of a request that is made a stream after all, for somebody
     * else who looks at it: they get the parts and the end from that */
    awaitWhole(length) {
        let parts = [];
        let received = 0;
        const add = (part) => {
            if (parts === null) return;
            parts.push(part);
            received += part.length;
        };
        const end = () => {
            if (parts === null) return;
            const body = parts.length === 1 ? parts[0] : Buffer.concat(parts, received);
            parts = null;
            readWhole(body, this);
        };
        const stop = (error) => {
            if (parts === null) return;
            parts = null;
            this.isOver = true;
            if (!this.isDone) this.form.abort(error);
        };
        const onEnd = (error) => (error ? stop(error) : end());
        const onAborted = () => stop(new Error('Request aborted'));
        const onClose = () => stop(new Error('Request closed'));
        return this.req._awaitBody(length, this.scope, add, end, add, onEnd, onAborted, onClose);
    }

    read() {
        const { req, form } = this;
        const { streamHandler, highWaterMark } = this.multer;
        form.start(this);
        if (this.strategy === ARRAY) req.files = [];
        else if (this.strategy === OBJECT) req.files = Object.create(null);

        /* A request of the uWS layer hands over a body that came whole with its head (_takeBody in ../http.js), and waits for a
         * short one that is still to come: behind a middleware that goes on in a promise, or from a client that sends the
         * form after the head */
        if (streamHandler === undefined && typeof req._takeBody === 'function') {
            const length = Number(req.headers['content-length']);
            if (parseWhole !== undefined && typeof req._takeForm === 'function' && req._takeForm(length, parseWhole, readWhole, this, readParts)) return;
            if (req._takeBody(length, readWhole, this, undefined, readParts)) return;
            if (length <= (highWaterMark ?? MAX_AWAITED) && this.awaitWhole(length)) return;
        }
        this.readParts();
    }

    readParts() {
        const { req, form } = this;
        const { streamHandler, highWaterMark } = this.multer;
        const stopped = (error) => {
            if (!this.isDone) form.abort(error);
        };
        /* (once the response is out nobody but the connection tells of a client that leaves. A request that the application
         * made itself has none) */
        const { socket } = req;
        const closed = () => {
            if (!req.complete) req.destroy();
        };
        if (socket) socket.on('close', closed);
        req.on('error', (error) => stopped(error || new Error('Request error')));
        req.on('aborted', () => stopped(new Error('Request aborted')));
        req.on('close', () => {
            if (socket) socket.removeListener('close', closed);
            if (!req.readableEnded) stopped(new Error('Request closed'));
        });
        if (req.destroyed && !req.readableEnded) {
            this.isOver = true;
            return stopped(new Error('Request closed'));
        }
        this.input = new FormStream(form, highWaterMark);
        if (streamHandler !== undefined) return streamHandler(req, this.input);
        if (isNative && typeof req._feed === 'function') this.input.request = req;
        req.pipe(this.input);
    }
}

/* Parses a body where uWS has it. Not on Node 22, where a form took more system time that way than with a copy of the body */
const parseWhole = isNative && Number.parseInt(process.versions.node, 10) >= 24 ? (body, upload) => upload.form.parser.parse(body) : undefined;

const readParts = (req, length, upload) => upload.scope.runInAsyncScope(() => upload.readParts());

/* The ends of the form and of the request have ticks of their own, as the "end" of a stream has: what the files are asked
 * for may answer first */
function readWhole(body, upload) {
    upload.scope.runInAsyncScope(() => {
        upload.form.write(body, () => process.nextTick(endForm, upload), true);
        process.nextTick(endRequest, upload);
    });
}

function endForm(upload) {
    if (upload.isDone) return;
    upload.form.end((error) => {
        if (error === null) upload.complete();
        /* (after that of the file it is in) */
        else process.nextTick(() => upload.fail(error));
    });
}

function endRequest(upload) {
    upload.isOver = true;
    if (upload.whenOver !== null) upload.whenOver();
}

/* ---- the interface ---- */

const acceptAll = (req, file, callback) => callback(null, true);

class Multer {
    constructor(options) {
        const { storage, dest, limits, streamHandler } = options;
        this.storage = storage || (dest ? new DiskStorage({ destination: dest }) : new MemoryStorage());
        if (limits && typeof limits !== 'function') validateLimits(limits);
        this.limits = limits;
        this.preservePath = options.preservePath;
        this.defParamCharset = options.defParamCharset || 'latin1';
        this.defCharset = options.defCharset;
        this.highWaterMark = options.highWaterMark;
        this.fileHwm = options.fileHwm;
        this.fileFilter = options.fileFilter || acceptAll;
        if (streamHandler !== undefined && typeof streamHandler !== 'function') {
            throw new TypeError('Expected streamHandler to be a function');
        }
        this.streamHandler = streamHandler;
    }

    single(name) {
        return middleware(this, VALUE, [{ name, maxCount: 1 }]);
    }

    array(name, maxCount) {
        return middleware(this, ARRAY, [{ name, maxCount }]);
    }

    fields(fields) {
        return middleware(this, OBJECT, fields);
    }

    none() {
        return middleware(this, NONE, []);
    }

    any() {
        return middleware(this, ARRAY, null);
    }
}

function middleware(multer, strategy, selection) {
    return function multipart(req, res, next) {
        if (!isMultipart(req.headers)) return next(undefined);

        /* in the async context of the call, whatever the form is read in */
        const scope = new AsyncResource('multipart');
        const done = (error) => {
            scope.runInAsyncScope(next, null, error);
        };
        let { limits } = multer;
        if (typeof limits === 'function') {
            try {
                limits = limits(req);
                if (limits) validateLimits(limits);
            } catch (error) {
                return done(error);
            }
        }
        req.body = Object.create(null);
        let upload;
        try {
            upload = new Upload(multer, strategy, selection, limits, req, scope, done);
        } catch (error) {
            return done(error);
        }
        upload.read();
    };
}

/* express.multipart(options), as multer(options) */
function multipart(options = {}) {
    if (typeof options !== 'object' || options === null) throw new TypeError('Expected object for argument options');
    return new Multer(options);
}

module.exports = multipart;
module.exports.diskStorage = (options) => new DiskStorage(options);
module.exports.memoryStorage = () => new MemoryStorage();
module.exports.MulterError = MulterError;
