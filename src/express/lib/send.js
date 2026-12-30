/* send 1.x, the version express@5.3.0 resolves: send(req, path, options).pipe(res) answers a request
 * with a file, with conditional and range requests, and emits error, directory, file, headers, stream
 * and end. Written against the req/res interface of node:http, so it serves node:http and the layer. */

'use strict';

const fs = require('fs');
const { extname, join, normalize, resolve, sep, toNamespacedPath } = require('path');
const Stream = require('stream');
const { ownOnBun } = require('./cached');
const { cachePolicy, durationOf, MAX_MAXAGE } = require('./cache-policy');
const createError = require('./http-errors');
const encodeUrl = require('./encodeurl');
const escapeHtml = require('./escape-html');
const etag = require('./etag');
const fresh = require('./fresh');
const mime = require('./mime-types');
const { EXTENSION_OF, precompressedOption, rankedEncodings } = require('./precompressed');
const parseRange = require('./range-parser');
const statuses = require('./statuses');
const vary = require('./vary');
const { CONDITIONAL, hasNo, hasValidators, kShapeMode, requestField, ServerResponse } = require('../http');

/* a ".." segment, between either separator */
const UP_PATH = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
/* Any path but one like /a/b.c or a/b.c, which only has to be put behind the root: normalize() and join() change nothing
 * in it, and there is nothing to decode or to refuse. Without a root it is one that resolve() changes: one like a/b.c is
 * in the working directory, and /a/ loses its last slash */
const UNUSUAL_PATH = sep === '/' ? /^(?:\.|$)|[%\\\0]|\/[/.]/ : /^/;
const UNUSUAL_ABSOLUTE = sep === '/' ? /^[^/]|\/$/ : /^/;
const BYTES_RANGE = /^ *bytes=/;

/* uWS.readFile of the addon (of src/bun.js under Bun): the stat of a file and, up to a size, its bytes, in one trip
 * to the thread pool, or none for what the kernel has in memory on Linux. Not there under Node when this file is loaded
 * from src/, where no addon is built next to index.js: there files are stated and streamed */
const readFile = (() => {
    try {
        return require('../../index.js').readFile;
    } catch {
        return undefined;
    }
})();

/* Whether it can lend the bytes until its callback returns, for respondWithLent(), without an ArrayBuffer of them: not under
 * Bun, nor on Windows, where index.js has a function in its place */
const CAN_LEND = readFile?.takeLent !== undefined;

/* Up to this many bytes a file is read with its stat and sent in one piece with the head; a larger one is sent from the
 * file by uWS, or streamed */
const WHOLE_MAX = 64 * 1024;

const isBun = process.versions.bun !== undefined;

/* Under Bun a body of up to this many bytes is held until all of it is there, and then goes out in one piece
 * (WHOLE_BODY_LIMIT of src/bun.js): so it is read in one piece too, unless it is compressed on its way, or somebody
 * else has a write(), or a 'stream' listener, that sees the parts */
const HELD_MAX = process.versions.bun === undefined ? 0 : 1024 * 1024;

/* The suffixes of the files of these encodings, for uWS.readFile, once for each list of encodings */
const formsByEncodings = new Map();
function formsOf(encodings) {
    let forms = formsByEncodings.get(encodings);
    if (forms === undefined) {
        if (formsByEncodings.size >= 256) formsByEncodings.clear();
        forms = encodings.map((encoding) => EXTENSION_OF[encoding]);
        formsByEncodings.set(encodings, forms);
    }
    return forms;
}

/* The error of a path that does not exist when falling through, where nobody gets to see it */
const NOT_FOUND = { code: 'ENOENT' };

/* fs.Stats as this engine makes them, from the numbers of uWS.readFile (dev, mode, nlink, uid, gid, rdev, blksize,
 * ino, size, blocks, atimeMs, mtimeMs, ctimeMs, birthtimeMs, then the nanoseconds of the four times within their
 * second): the prototype of fs.Stats and the own fields, set in the order the engine sets them. Node has them in
 * the order of the numbers, Node 26 the nanoseconds after them under four symbols of its own; Bun starts dev, ino,
 * mode. Constructors, as V8 gives an object of Object.create() a larger list for its fields at every third of them */
const StatsPrototype = fs.Stats.prototype;
let atimeNs, mtimeNs, ctimeNs, birthtimeNs;

function NodeStats(values) {
    this.dev = values[0];
    this.mode = values[1];
    this.nlink = values[2];
    this.uid = values[3];
    this.gid = values[4];
    this.rdev = values[5];
    this.blksize = values[6];
    this.ino = values[7];
    this.size = values[8];
    this.blocks = values[9];
    this.atimeMs = values[10];
    this.mtimeMs = values[11];
    this.ctimeMs = values[12];
    this.birthtimeMs = values[13];
    if (atimeNs !== undefined) {
        this[atimeNs] = values[14];
        this[mtimeNs] = values[15];
        this[ctimeNs] = values[16];
        this[birthtimeNs] = values[17];
    }
}
NodeStats.prototype = StatsPrototype;

function BunStats(values) {
    this.dev = values[0];
    this.ino = values[7];
    this.mode = values[1];
    this.nlink = values[2];
    this.uid = values[3];
    this.gid = values[4];
    this.rdev = values[5];
    this.size = values[8];
    this.blksize = values[6];
    this.blocks = values[9];
    this.atimeMs = values[10];
    this.mtimeMs = values[11];
    this.ctimeMs = values[12];
    this.birthtimeMs = values[13];
}
BunStats.prototype = StatsPrototype;

/* The one of them for this engine, null where stats are made otherwise: there files are stated with fs.stat and streamed */
const FileStats = (() => {
    const model = fs.statSync(__dirname);
    const fields = Object.keys(model).join();
    const symbols = Object.getOwnPropertySymbols(model);
    if (fields === 'dev,ino,mode,nlink,uid,gid,rdev,size,blksize,blocks,atimeMs,mtimeMs,ctimeMs,birthtimeMs') {
        return symbols.length === 0 ? BunStats : null;
    }
    if (fields !== 'dev,mode,nlink,uid,gid,rdev,blksize,ino,size,blocks,atimeMs,mtimeMs,ctimeMs,birthtimeMs') return null;
    if (symbols.length === 0) return NodeStats;
    const times = ['atime', 'mtime', 'ctime', 'birthtime'];
    if (symbols.length !== 4 || symbols.some((symbol, i) => !String(symbol.description).toLowerCase().includes(times[i] + 'ns'))) return null;
    [atimeNs, mtimeNs, ctimeNs, birthtimeNs] = symbols;
    return NodeStats;
})();

/* The stat of a file that nobody but the methods here gets to see: they are done with it when the callback of the lookup returns */
const ownStat = FileStats === null ? null : new FileStats(new Array(18).fill(0));

/* The time value of the Date stat.mtime is, from stat.mtimeMs, without the getter, which keeps the Date it makes on
 * the stat at a cost: Node rounds the milliseconds, Bun leaves out their fraction (a Date's time value is NaN beyond
 * 8.64e15 ms, and never -0). null where the getter is neither, which is used then */
const mtimeOf = (() => {
    const rounded = (ms) => {
        const time = Math.round(Number(ms));
        return Math.abs(time) <= 8.64e15 ? time + 0 : NaN;
    };
    const truncated = (ms) => {
        const time = Number(ms);
        return Math.abs(time) <= 8.64e15 ? Math.trunc(time) + 0 : NaN;
    };
    const samples = [0, -0, 0.5, 1.5, -0.5, -1.5, -0.4, 1000.4999, 1767225600000.5, 1797295521294.835, -8.64e15, 8.64e15, 8.64e15 + 1,
        -8.64e15 - 1, 8.64e15 - 0.5, Infinity, -Infinity, NaN];
    const getter = (ms) => {
        const stat = Object.create(StatsPrototype);
        stat.mtimeMs = ms;
        return stat.mtime.getTime();
    };
    for (const candidate of [rounded, truncated]) {
        if (samples.every((ms) => Object.is(candidate(ms), getter(ms)))) return candidate;
    }
    return null;
})();

/* Last-Modified, and the time in the ETag, of each time value seen: what toUTCString() and toString(16) make of it,
 * which cost more than the rest of the headers of a file; and the tag of the last file of that time. TIMES_MAX of them at
 * most, forgotten all at once */
const TIMES_MAX = 256;
const timeTexts = new Map();

function timeText(time) {
    let text = timeTexts.get(time);
    if (text === undefined) {
        if (timeTexts.size >= TIMES_MAX) timeTexts.clear();
        text = { utc: new Date(time).toUTCString(), hex: time.toString(16), size: -1, tag: '' };
        timeTexts.set(time, text);
    }
    return text;
}

/* The weak tag etag() gives fs.Stats of this size and time */
function tagOf(size, time) {
    const text = timeText(time);
    if (text.size !== size) {
        text.size = size;
        text.tag = 'W/"' + size.toString(16) + '-' + text.hex + '"';
    }
    return text.tag;
}

/* Cache-Control of the last max-age: a server has few of them, and sends the same text again */
let lastMaxAge = -1;
let lastCacheControl = '';

function cacheControlOf(maxAge, immutable) {
    if (maxAge !== lastMaxAge) {
        lastMaxAge = maxAge;
        lastCacheControl = 'public, max-age=' + Math.floor(maxAge / 1000);
    }
    return immutable ? lastCacheControl + ', immutable' : lastCacheControl;
}

/* Options a read stream takes from send's options, which change what it reads or sends, or that it may throw on:
 * with any of them, own or inherited, the file is streamed as the reference streams it */
function hasStreamOptions(options) {
    return 'start' in options || 'end' in options || 'encoding' in options || 'fd' in options || 'fs' in options
        || 'flags' in options || 'mode' in options || 'signal' in options || 'highWaterMark' in options
        || 'objectMode' in options || 'autoClose' in options || 'emitClose' in options || 'autoDestroy' in options
        || 'read' in options || 'construct' in options || 'destroy' in options;
}

function send(req, path, options) {
    return new SendStream(req, path, options);
}

/* Roots that resolve() leaves as they are, as it does that of express.static(), for which it takes a microsecond each
 * time (100 characters). ROOTS_MAX of them at most */
const ROOTS_MAX = 256;
const resolvedRoots = new Set();

function resolveRoot(root) {
    if (resolvedRoots.has(root)) return root;
    const resolved = resolve(root);
    if (resolvedRoots.size < ROOTS_MAX) resolvedRoots.add(ownOnBun(resolved));
    return resolved;
}

/* The options as the methods use them. Invalid ones throw here, so on each send() call */
class Settings {
    constructor(opts) {
        this.acceptRanges = opts.acceptRanges !== undefined ? Boolean(opts.acceptRanges) : true;
        this.cacheControl = opts.cacheControl !== undefined ? Boolean(opts.cacheControl) : true;
        this.etag = opts.etag !== undefined ? Boolean(opts.etag) : true;
        this.dotfiles = opts.dotfiles !== undefined ? opts.dotfiles : 'ignore';
        if (this.dotfiles !== 'ignore' && this.dotfiles !== 'allow' && this.dotfiles !== 'deny') {
            throw new TypeError('dotfiles option must be "allow", "deny", or "ignore"');
        }
        this.extensions = opts.extensions !== undefined ? listOption(opts.extensions, 'extensions option') : [];
        this.immutable = opts.immutable !== undefined ? Boolean(opts.immutable) : false;
        this.index = opts.index !== undefined ? listOption(opts.index, 'index option') : ['index.html'];
        this.lastModified = opts.lastModified !== undefined ? Boolean(opts.lastModified) : true;
        this.maxAge = maxAgeOption(opts.maxAge || opts.maxage);
        this.root = opts.root ? resolveRoot(opts.root) : null;
        this.precompressed = precompressedOption(opts.precompressed);
        this.cache = opts.cache !== undefined ? cachePolicy(opts) : null;
        if (this.cache !== null && !this.cache.stored) this.etag = this.lastModified = false;
    }
}

function listOption(value, name) {
    const list = [].concat(value || []);
    for (let i = 0; i < list.length; i++) {
        if (typeof list[i] !== 'string') throw new TypeError(name + ' must be array of strings or false');
    }
    return list;
}

function maxAgeOption(value) {
    let ms;
    if (typeof value === 'string') {
        /* what ms throws for the one string it does not take */
        if (value === '') throw new Error('val is not a non-empty string or a valid number. val=""');
        ms = durationOf(value);
    } else {
        ms = Number(value);
    }
    return isNaN(ms) ? 0 : Math.min(Math.max(0, ms), MAX_MAXAGE);
}

/* The listeners of a SendStream, in the order of express.static(). An emitter makes itself an object without a prototype for
 * them, which in V8 is a hash table of three times the size; one that has its _events already keeps them */
function Listeners() {
    this.directory = undefined;
    this.headers = undefined;
    this.error = undefined;
}
Listeners.prototype = Object.create(null);

/* Puts the object that an emitter makes itself in the place of them, before somebody else gets the stream */
function showListeners(stream) {
    const { _events: listeners } = stream;
    if (Object.getPrototypeOf(listeners) !== Listeners.prototype) return;
    stream._events = { __proto__: null };
    for (const name of Object.keys(listeners)) if (listeners[name] !== undefined) stream._events[name] = listeners[name];
}

/* What a SendStream calls as Stream: the same fields come of it, in the same order and with the same values */
function SendEvents() {
    if (!isBun) {
        this._events = new Listeners();
        this._eventsCount = 0;
    }
    Stream.call(this);
    if (!isBun && kShapeMode !== undefined) this[kShapeMode] = false;
}

const { emit } = Stream.prototype;

class SendStream extends SendEvents {
    constructor(req, path, options) {
        super();
        this.options = options || {};
        this.path = path;
        this.req = req;
        this.res = undefined;
        this.settings = new Settings(this.options);
        /* the file found: its path, its stat as uWS.readFile gives it, and its bytes when they were read with it (a
         * Buffer, or their number while uWS.readFile lends them), or why they could not be (the error of open or read) */
        this.foundPath = undefined;
        this.statValues = undefined;
        this.content = undefined;
        this.contentError = null;
        /* true from where the reference emits 'stream', also when uWS sends the file: res.sendFile() tells an aborted
         * request by it */
        this.streaming = false;
        /* next() of serve-static with its option fallthrough, until a file is found, else null: called in the place of
         * 'error' for a status below 500, for which no error is made then */
        this.fallThrough = null;
        /* the encodings to look for a compressed file with, and the one of the file that is sent; null for none */
        this.encodings = null;
        this.encoding = null;
        /* once the lookup looked for the compressed files too: the stat of the one found, null for none */
        this.formStat = undefined;
        /* Cache-Control says what the option `cache` does */
        this.policySet = false;
        /* set by res.sendFile() without a callback: the listeners it adds itself tell nobody of the end */
        this.isSilent = false;
    }

    /* Whether the application hears how the response ends: only src/bun.js asks. The listeners of a silent res.sendFile() are
     * one for 'end' here, and those of one call of on-finished */
    isEndHeard() {
        if (HELD_MAX === 0) return true;
        const own = this.isSilent ? 1 : 0;
        const res = this.res;
        const listens = (emitter, ours) => emitter != null && emitter._events !== undefined
            && emitter.eventNames().some((name) => emitter.listenerCount(name) > (ours.includes(name) ? own : 0));
        return this.listenerCount('end') > own || (res.__onFinished?.queue?.length ?? 0) > own
            || listens(res, ['end', 'finish']) || listens(res._socket, ['error', 'close']) || listens(this.req, []);
    }

    /* Emits the error when there are listeners, else answers with a page of the status */
    error(status, err) {
        if (this.fallThrough !== null && status < 500) {
            const next = this.fallThrough;
            next();
            return;
        }
        const res = this.res;
        /* the policy is of the file: a cache would keep a 416 or a 500 as long */
        if (this.policySet && !res.headersSent) res.setHeader('Cache-Control', 'no-store');
        if (this.encoding !== null && !res.headersSent) res.removeHeader('Content-Encoding');
        if (this.listenerCount('error') !== 0) {
            return this.emit('error', httpError(status, err));
        }
        const doc = htmlDocument('Error', escapeHtml(statuses.message[status] || String(status)));
        for (const name of res.getHeaderNames()) res.removeHeader(name);
        if (err && err.headers) {
            for (const name of Object.keys(err.headers)) res.setHeader(name, err.headers[name]);
        }
        res.statusCode = status;
        res.setHeader('Content-Type', 'text/html; charset=UTF-8');
        res.setHeader('Content-Length', Buffer.byteLength(doc));
        res.setHeader('Content-Security-Policy', "default-src 'none'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(doc);
    }

    hasTrailingSlash() {
        return this.path[this.path.length - 1] === '/';
    }

    pipe(res) {
        const root = this.settings.root;
        this.res = res;
        const path = this.isUnusual(root) ? this.unusualPath(root)
            : root === null ? this.path : root + (this.path[0] === '/' ? this.path : '/' + this.path);
        if (path === null) return res;
        if (this.settings.precompressed !== null) this.encodings = this.acceptedEncodings();
        if (this.settings.index.length !== 0 && this.hasTrailingSlash()) {
            this.sendIndex(path, 0, null);
        } else {
            this.sendFile(path);
        }
        return res;
    }

    isUnusual(root) {
        return root === '/' || UNUSUAL_PATH.test(this.path) || (root === null && UNUSUAL_ABSOLUTE.test(this.path));
    }

    /* The path in the file system, or null once an error is told */
    unusualPath(root) {
        let path = decode(this.path);
        if (path === -1 || path.indexOf('\0') !== -1) {
            this.error(400);
            return null;
        }

        let parts;
        if (root !== null) {
            if (path) path = normalize('.' + sep + path);
            if (UP_PATH.test(path)) {
                this.error(403);
                return null;
            }
            parts = path.split(sep);
            path = join(root, path);
        } else {
            if (UP_PATH.test(path)) {
                this.error(403);
                return null;
            }
            parts = normalize(path).split(sep);
            path = resolve(path);
        }

        if (this.settings.dotfiles !== 'allow' && containsDotFile(parts)) {
            this.error(this.settings.dotfiles === 'deny' ? 403 : 404);
            return null;
        }
        return path;
    }

    /* Which compressed files to look for, best first; null for none. Not for a part that the application chose, nor for
     * what it says is encoded already */
    acceptedEncodings() {
        const header = this.req.headers['accept-encoding'];
        if (!header || this.options.start !== undefined || this.options.end !== undefined || this.res.getHeader('Content-Encoding')) return null;
        const encodings = rankedEncodings(header, this.settings.precompressed);
        return encodings.length === 0 ? null : encodings;
    }

    /* A file is found at `path`: sends it, or in its place the first file beside it with one of this.encodings. From here
     * on errors are told when falling through too */
    found(path, stat) {
        this.fallThrough = null;
        this.emit('file', path, stat);
        if (this.encodings === null) this.send(path, stat);
        else if (this.formStat !== undefined) this.send(path, this.formStat === null ? stat : this.formStat);
        else this.sendCompressed(path, stat, 0);
    }

    sendCompressed(path, stat, i) {
        if (i === this.encodings.length) {
            this.encoding = null;
            this.send(path, stat);
            return;
        }
        this.encoding = this.encodings[i];
        this.lookup(path + EXTENSION_OF[this.encoding], (err, compressed) => {
            if (compressed !== undefined && compressed.isFile()) this.send(path, compressed);
            else this.sendCompressed(path, stat, i + 1);
        });
    }

    /* Sends the file found at `path`, or the one of this.encoding beside it, whose stat it is then; the 'file' listeners
     * may replace this method */
    send(path, stat) {
        const res = this.res;
        const req = this.req;
        const options = this.options;
        let len = stat.size;
        let offset = options.start || 0;

        if (res.headersSent) {
            this.error(500, new Error('Can\'t set headers after they are sent.'));
            return;
        }

        this.setHeader(path, stat);

        /* Content-Type is set after the conditions: a 304 would remove it again */
        const headers = hasNo(req, CONDITIONAL) ? null : req.headers;
        if (headers !== null && (headers['if-match'] || headers['if-unmodified-since'] || headers['if-none-match'] || headers['if-modified-since'])) {
            if (this.isPreconditionFailure()) {
                this.type(path);
                this.error(412);
                return;
            }
            const status = res.statusCode;
            if (((status >= 200 && status < 300) || status === 304) && this.isFresh()) {
                this.notModified();
                return;
            }
        }
        this.type(path);

        len = Math.max(0, len - offset);
        if (options.end !== undefined) {
            const bytes = options.end - offset + 1;
            if (len > bytes) len = bytes;
        }

        let range = requestField(req, 'range');
        if (this.settings.acceptRanges && range !== undefined && BYTES_RANGE.test(range)) {
            range = parseRange(len, range, { combine: true });
            if (!this.isRangeFresh()) range = -2;
            if (range === -1) {
                res.setHeader('Content-Range', 'bytes */' + len);
                this.error(416, { headers: { 'Content-Range': res.getHeader('Content-Range') } });
                return;
            }
            /* a malformed range, or several, gets the whole file */
            if (range !== -2 && range.length === 1) {
                res.statusCode = 206;
                res.setHeader('Content-Range', 'bytes ' + range[0].start + '-' + range[0].end + '/' + len);
                offset += range[0].start;
                len = range[0].end - range[0].start + 1;
            }
        }

        res.setHeader('Content-Length', len);
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        const file = this.encoding === null ? path : path + EXTENSION_OF[this.encoding];
        /* a 'stream' listener gets the read stream there is then. A 'file' listener may have send() send another path */
        if (this.listenerCount('stream') === 0 && file === this.foundPath) {
            if (this.content !== undefined) {
                this.sendContent(offset, len);
                return;
            }
            if (this.contentError !== null) {
                this.onStatError(this.contentError);
                return;
            }
            if (isRegularFile(this.statValues)) {
                if (this.statValues[8] <= WHOLE_MAX) {
                    this.readAndSend(file, offset, len);
                    return;
                }
                if (res._sendFile(file, offset, len, () => this.emit('end'), this.isEndHeard())) {
                    this.streaming = true;
                    return;
                }
            }
        }
        const readOptions = this.readOptions(offset, len);
        if (len > WHOLE_MAX && len <= HELD_MAX && res._encoder === null && res.write === ServerResponse.prototype.write
            && this.listenerCount('stream') === 0) {
            if (file === this.foundPath && res.end === ServerResponse.prototype.end && res.listenerCount('pipe') === 0 && isRegularFile(this.statValues)) {
                this.readPart(file, offset, len);
                return;
            }
            readOptions.highWaterMark ??= len;
        }
        this.stream(file, readOptions);
    }

    /* Under Bun: a part that would be held is read into the bytes that are sent, without the copies that holding it takes.
     * One that is not there whole is streamed, as far as it goes */
    readPart(path, offset, len) {
        const stream = () => this.stream(path, this.readOptions(offset, len));
        fs.open(path, 'r', (err, fd) => {
            if (err) {
                stream();
                return;
            }
            const data = Buffer.allocUnsafeSlow(len);
            fs.read(fd, data, 0, len, offset, (err, n) => fs.close(fd, () => {
                if (err || n !== len) {
                    stream();
                    return;
                }
                this.content = data;
                this.sendContent(0, len);
            }));
        });
    }

    /* The read stream gets the options too, own and inherited, as the reference passes them on */
    readOptions(offset, len) {
        const options = this.options;
        const readOptions = {};
        for (const name in options) readOptions[name] = options[name];
        readOptions.start = offset;
        readOptions.end = Math.max(offset, offset + len - 1);
        return readOptions;
    }

    /* Sends `path`, or the first of path.<extension> that is a file when `path` does not exist */
    sendFile(path) {
        this.lookup(path, null);
    }

    /* What sendFile() goes on with, without a function of its own for each file */
    lookedUp(path, err, stat) {
        const endsWithSep = path[path.length - 1] === sep;
        if (stat === undefined) {
            if (err.code === 'ENOENT' && this.settings.extensions.length !== 0 && !extname(path) && !endsWithSep) {
                this.sendWithExtension(path, 0, err);
            } else {
                this.onStatError(err);
            }
        } else if (stat.isDirectory()) {
            this.redirect(path);
        } else if (endsWithSep) {
            this.error(404);
        } else {
            this.found(path, stat);
        }
    }

    /* Tries extension `i` on; `err` is the error of the last try, null when it was a directory */
    sendWithExtension(path, i, err) {
        const extensions = this.settings.extensions;
        if (i >= extensions.length) {
            if (err !== null) this.onStatError(err);
            else this.error(404);
            return;
        }
        const file = path + '.' + extensions[i];
        this.lookup(file, (err, stat) => {
            if (stat === undefined) {
                this.sendWithExtension(path, i + 1, err);
            } else if (stat.isDirectory()) {
                this.sendWithExtension(path, i + 1, null);
            } else {
                this.found(file, stat);
            }
        });
    }

    /* Sends the first index file from `i` on that is a file; `err` as in sendWithExtension */
    sendIndex(path, i, err) {
        const index = this.settings.index;
        if (i >= index.length) {
            if (err !== null) this.onStatError(err);
            else this.error(404);
            return;
        }
        /* `path` is normalized and ends with a slash; the name of an index may have segments of its own */
        const name = index[i];
        const file = sep === '/' && name === 'index.html' && path.endsWith('/') ? path + name : join(path, name);
        this.lookup(file, (err, stat) => {
            if (stat === undefined) {
                this.sendIndex(path, i + 1, err);
            } else if (stat.isDirectory()) {
                this.sendIndex(path, i + 1, null);
            } else {
                this.found(file, stat);
            }
        });
    }

    /* Stats `path`: found(err, stat), or lookedUp() when that is null, stat undefined when the stat failed. A file that may go in one piece is read in
     * the same call, into this.content (this.contentError when it could not be opened or read),
     * but for a request that mostly sends none of it (wholeMax), and with options for the read stream that change what
     * it sends (hasStreamOptions). Only for a response of the layer (_uws, set when it is made): one of Node's own,
     * where an application is a server of Node's, is answered as the reference answers it, the file stated and
     * streamed. A path with a null byte makes fs.stat throw, as it does for the reference */
    lookup(path, found) {
        if (readFile === undefined || FileStats === null || this.res._uws === undefined || path.indexOf('\0') !== -1 || hasStreamOptions(this.options)) {
            fs.stat(path, (err, stat) => (found === null ? this.lookedUp(path, err, stat) : found(err, stat)));
            return;
        }
        /* the compressed files beside a regular file are looked for in the same call: the first there is is told in its
         * place, with the stat of the file at the path after it */
        const encodings = this.encodings !== null && this.encoding === null ? this.encodings : null;
        /* one for each lookup: to async hooks it is the resource, on which AsyncLocalStorage of Node 22 has its stores */
        const answer = (err, data, values, form, pathValues) => this.answered(path, found, encodings, err, data, values, form, pathValues);
        /* with nothing to tell but that there is no such file, it is called with nothing: while the request may fall
         * through, and for a compressed file, which is looked for, and whose error nobody gets to see */
        readFile(toNamespacedPath(path), this.wholeMax(), answer, this.fallThrough === null && this.encoding === null ? undefined : answer,
            encodings === null ? undefined : formsOf(encodings), CAN_LEND && !this.isStatSeen());
    }

    /* What the lookup of `path` found, see uWS.readFile */
    answered(path, found, encodings, err, data, values, form, pathValues) {
        if (values === undefined) {
            this.tell(path, found, err === undefined ? NOT_FOUND : err, undefined);
            return;
        }
        this.statValues = values;
        const isSeen = this.isStatSeen();
        this.content = typeof data === 'object' ? Buffer.from(data) : data;
        if (isSeen && typeof data === 'number') this.takeContent();
        this.contentError = err;
        if (form === undefined || form < 0) {
            this.foundPath = path;
            if (encodings !== null) this.formStat = null;
            this.tell(path, found, null, isSeen ? new FileStats(values) : FileStats.call(ownStat, values) ?? ownStat);
            /* not sent yet: the bytes are lent for no longer than this */
            if (typeof this.content === 'number') this.takeContent();
            return;
        }
        this.encoding = encodings[form];
        this.foundPath = path + EXTENSION_OF[this.encoding];
        this.formStat = new FileStats(values);
        this.tell(path, found, null, new FileStats(pathValues));
    }

    /* Makes a Buffer of the bytes that uWS.readFile lends */
    takeContent() {
        this.content = Buffer.from(readFile.takeLent());
    }

    tell(path, found, err, stat) {
        if (found === null) this.lookedUp(path, err, stat);
        else found(err, stat);
    }

    /* Whether somebody may get the stat, or it is needed for longer than the callback of the lookup runs */
    isStatSeen() {
        return this.encodings !== null || mtimeOf === null || this.emit !== emit || this.listenerCount('headers') !== 0 || this.listenerCount('file') !== 0;
    }

    /* What the lookup reads of a file at most: nothing for HEAD, which sends no body, nor for a request with
     * validators, which mostly is answered 304 Not Modified. Of the compressed file when one takes the place of the
     * file: the lookup reads the one it tells */
    wholeMax() {
        return this.req.method === 'HEAD' || hasValidators(this.req) ? 0 : WHOLE_MAX;
    }

    /* The file was stated without being read: read it now, and send it when it is the file the head was made of (the
     * same stat), else stream it as the reference does */
    readAndSend(path, offset, len) {
        const values = this.statValues;
        /* a close before the bytes are there is still an abort for res.sendFile */
        this.streaming = true;
        readFile(toNamespacedPath(path), WHOLE_MAX, (err, data, now) => {
            this.streaming = false;
            if (data !== undefined && sameFile(values, now)) {
                this.content = Buffer.from(data);
                this.sendContent(offset, len);
            } else {
                this.stream(path, this.readOptions(offset, len));
            }
        });
    }

    /* The bytes read, from offset on, with the head. As a read stream is destroyed when the response already
     * closed (stream() below), nothing is sent then and there is no 'end' */
    sendContent(offset, len) {
        const res = this.res;
        if (res.destroyed) {
            this.streaming = true;
            return;
        }
        if (typeof this.content === 'number') {
            const start = Math.min(offset, this.content);
            if (res._endLent(start, Math.min(len, this.content - start))) {
                this.content = undefined;
                this.emit('end');
                return;
            }
            this.takeContent();
        }
        const content = this.content;
        const isWhole = offset === 0 && len >= content.length;
        const start = Math.min(offset, content.length);
        /* nobody writes into these bytes, so src/bun.js needs no copy of them; but who sees them go might. A small one is
         * copied: that takes no time to speak of, and less memory at the peak */
        if (HELD_MAX !== 0 && len > WHOLE_MAX && res._encoder === null && res.end === ServerResponse.prototype.end) res._uws._ownsBody = true;
        res.end(isWhole ? content : content.subarray(start, Math.min(start + len, content.length)));
        this.emit('end');
    }

    /* The file as the body, read by fs.createReadStream(path, options): the one place that reads a file.
     * The read stream is destroyed when the response closes, finished or with the client gone, which
     * may have happened while the file was looked up. */
    stream(path, options) {
        const res = this.res;
        this.streaming = true;
        const file = fs.createReadStream(path, options);
        this.emit('stream', file);
        file.pipe(res);
        if (res.destroyed) file.destroy();
        else res.once('close', () => file.destroy());
        file.on('error', (err) => {
            file.destroy();
            this.onStatError(err);
        });
        file.on('end', () => this.emit('end'));
    }

    onStatError(err) {
        const code = err.code;
        this.error(code === 'ENOENT' || code === 'ENAMETOOLONG' || code === 'ENOTDIR' ? 404 : 500, err);
    }

    /* A directory was asked for: 'directory' listeners answer, else a redirect to the path with a
     * slash, or 403 when it has one */
    redirect(path) {
        const res = this.res;
        if (this.listenerCount('directory') !== 0) {
            this.emit('directory', res, path);
            return;
        }
        if (this.hasTrailingSlash()) {
            this.error(403);
            return;
        }
        const location = encodeUrl(collapseLeadingSlashes(this.path + '/'));
        const doc = htmlDocument('Redirecting', 'Redirecting to ' + escapeHtml(location));
        res.statusCode = 301;
        res.setHeader('Content-Type', 'text/html; charset=UTF-8');
        res.setHeader('Content-Length', Buffer.byteLength(doc));
        res.setHeader('Content-Security-Policy', "default-src 'none'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Location', location);
        res.end(doc);
    }

    /* Emits 'headers', then sets the headers of the file that are not set yet */
    setHeader(path, stat) {
        const res = this.res;
        const settings = this.settings;
        /* (setHeaders of express.static() is called with the stream as this) */
        if (!isBun && this._events.headers !== undefined) showListeners(this);
        this.emit('headers', res, path, stat);
        if (settings.precompressed !== null) vary(res, 'Accept-Encoding');
        if (this.encoding !== null) res.setHeader('Content-Encoding', this.encoding);
        if (settings.acceptRanges && !res.getHeader('Accept-Ranges')) {
            res.setHeader('Accept-Ranges', 'bytes');
        }
        if (settings.cacheControl && !res.getHeader('Cache-Control')) {
            if (settings.cache !== null) {
                res.setHeader('Cache-Control', settings.cache.control);
                this.policySet = true;
            } else {
                res.setHeader('Cache-Control', cacheControlOf(settings.maxAge, settings.immutable));
            }
        }
        /* the time of stat.mtime, which a 'headers' listener may have read or set: the reference's way then */
        const time = mtimeOf === null || Object.hasOwn(stat, 'mtime') ? undefined : mtimeOf(stat.mtimeMs);
        if (settings.lastModified && !res.getHeader('Last-Modified')) {
            res.setHeader('Last-Modified', time === undefined ? stat.mtime.toUTCString() : timeText(time).utc);
        }
        if (settings.etag && !res.getHeader('ETag')) {
            res.setHeader('ETag', time === undefined ? etag(stat) : tagOf(stat.size, time));
        }
    }

    type(path) {
        const res = this.res;
        if (res.getHeader('Content-Type')) return;
        res.setHeader('Content-Type', mime.contentType(extname(path)) || 'application/octet-stream');
    }

    /* If-Match and If-Unmodified-Since */
    isPreconditionFailure() {
        const req = this.req;
        const res = this.res;
        const match = req.headers['if-match'];
        if (match) {
            const tag = res.getHeader('ETag');
            return !tag || (match !== '*' && !matchesTag(match, tag));
        }
        const unmodifiedSince = parseHttpDate(req.headers['if-unmodified-since']);
        if (!isNaN(unmodifiedSince)) {
            const lastModified = parseHttpDate(res.getHeader('Last-Modified'));
            return isNaN(lastModified) || lastModified > unmodifiedSince;
        }
        return false;
    }

    isFresh() {
        return fresh(this.req.headers, {
            etag: this.res.getHeader('ETag'),
            'last-modified': this.res.getHeader('Last-Modified'),
        });
    }

    isRangeFresh() {
        const ifRange = this.req.headers['if-range'];
        if (!ifRange) return true;
        if (ifRange.indexOf('"') !== -1) {
            const tag = this.res.getHeader('ETag');
            return Boolean(tag && ifRange.indexOf(tag) !== -1);
        }
        return parseHttpDate(this.res.getHeader('Last-Modified')) <= parseHttpDate(ifRange);
    }

    notModified() {
        const res = this.res;
        res.removeHeader('Content-Encoding');
        res.removeHeader('Content-Language');
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Range');
        res.removeHeader('Content-Type');
        res.statusCode = 304;
        res.end();
    }
}

/* (the constructor alone is that of SendEvents) */
Object.setPrototypeOf(SendStream.prototype, Stream.prototype);

/* By the numbers of its stat */
function isRegularFile(values) {
    return (values[1] & fs.constants.S_IFMT) === fs.constants.S_IFREG;
}

/* The same file, unchanged, as far as two stats tell: device, inode, size, and modification and change times */
function sameFile(a, b) {
    return a[0] === b[0] && a[7] === b[7] && a[8] === b[8] && a[11] === b[11] && a[12] === b[12] && a[15] === b[15] && a[16] === b[16];
}

function httpError(status, err) {
    if (!err) return createError(status);
    return err instanceof Error ? createError(status, err, { expose: false }) : createError(status, err);
}

function htmlDocument(title, body) {
    return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>' + title +
        '</title>\n</head>\n<body>\n<pre>' + body + '</pre>\n</body>\n</html>\n';
}

function collapseLeadingSlashes(str) {
    let i = 0;
    while (i < str.length && str.charCodeAt(i) === 0x2f) i++;
    return i > 1 ? '/' + str.slice(i) : str;
}

/* a segment of more than one character that starts with a dot */
function containsDotFile(parts) {
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part.length > 1 && part.charCodeAt(0) === 0x2e) return true;
    }
    return false;
}

function decode(path) {
    try {
        return decodeURIComponent(path);
    } catch {
        return -1;
    }
}

/* Whether a token of the If-Match list equals `tag`, weak or not. Tokens are split at commas, with
 * the spaces around them dropped */
function matchesTag(list, tag) {
    let start = 0;
    let end = 0;
    for (let i = 0, length = list.length; i <= length; i++) {
        const code = i === length ? 0x2c : list.charCodeAt(i);
        if (code === 0x20) {
            if (start === end) start = end = i + 1;
        } else if (code === 0x2c) {
            if (start !== end) {
                const token = list.slice(start, end);
                if (token === tag || 'W/' + token === tag || token === 'W/' + tag) return true;
            }
            start = end = i + 1;
        } else {
            end = i + 1;
        }
    }
    return false;
}

function parseHttpDate(date) {
    const timestamp = date && Date.parse(date);
    return typeof timestamp === 'number' ? timestamp : NaN;
}

module.exports = send;
