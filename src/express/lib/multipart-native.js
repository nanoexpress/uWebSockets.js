/* The parser of forms and the writer of files that the addon has (src/FormReader.h), with the interfaces of
 * multipart-parser.js and of FileWriter and FileCollector in multipart-reader.js, which do the same where it does not
 * load. One call parses a piece; what that found comes as one flat array of events */
'use strict';

const fs = require('node:fs');
const native = require('../../index.js')[Symbol.for('uWS.forms')];
const { encodingOf, MALFORMED_HEADER } = require('./multipart-parser');

/* As Event in FormReader.h */
const FIELD = 0;
const CUT_FIELD = 1;
const FILE_STARTS = 2;
const PIECE = 3;
const LAST_PIECE = 4;
const BYTES = 5;
const LAST_BYTES = 6;
const FILE_LIMIT = 7;
const FILE_ENDS = 8;
const FILE_FAILED = 9;
const FORM_LIMIT = 10;
const MALFORMED = 11;
const FULL = 12;
const END = 13;

/* As EndError, Limit and Encoding in MultipartParser.h */
const END_ERRORS = [null, 'Unexpected end of form', 'Unexpected end of file', MALFORMED_HEADER];
const LIMIT_CODES = ['LIMIT_PART_COUNT', 'LIMIT_FILE_COUNT', 'LIMIT_FIELD_COUNT'];
const ENCODINGS = ['latin1', 'utf8', 'utf16le', 'base64', undefined];

/* The options of MultipartParser as numbers, which a call reads faster than the properties of an object: the same array
 * for all */
const settings = new Float64Array(8);

function settingsOf({ limits, charset, parameterCharset, preservePath }) {
    settings[0] = limits.fieldSize;
    settings[1] = limits.fileSize;
    settings[2] = limits.files;
    settings[3] = limits.fields;
    settings[4] = limits.parts;
    settings[5] = ENCODINGS.indexOf(encodingOf(charset));
    settings[6] = ENCODINGS.indexOf(encodingOf(parameterCharset));
    settings[7] = preservePath ? 1 : 0;
    return settings;
}

class NativeParser {
    constructor(boundary, options) {
        this.handler = null;
        this.boundary = boundary;
        this.options = options;
        /* none for a body that came whole */
        this.parser = null;
        /* the events that are not handed over yet, from `next` on, and the piece they are from. The parser may be ahead of
         * the file being read then, and of what takes it */
        this.events = null;
        this.next = 0;
        this.piece = null;
        /* those of a body that came whole which are for end() */
        this.atEnd = null;
        this.file = null;
        /* no more events are handed over until resume() */
        this.isStopped = false;
        this.isDestroyed = false;
    }

    /* isLast: the body has no other piece. It may be what parse() returned then */
    write(piece, isLast) {
        if (isLast && this.parser === null) {
            if (Array.isArray(piece)) {
                this.next = 1;
                this.deliver(piece, piece[0]);
            } else {
                this.deliver(native.parse(piece, this.boundary, settingsOf(this.options)), piece);
            }
            return;
        }
        this.make();
        this.deliver(this.parser.write(piece), piece);
    }

    /* Reads a whole body that uWS has, for write(): the Buffer that small files are pieces of, and the events. The other files
     * are Buffers that nobody else has */
    parse(body) {
        return body._parseForm(this.boundary, settingsOf(this.options));
    }

    make() {
        this.parser ??= new native.Parser(this.boundary, settingsOf(this.options));
    }

    /* See FormReader. Calls back with the events of each piece, for deliver(), and with null when the connection closed */
    read(body, callback) {
        this.make();
        return body._readForm(this.parser, callback);
    }

    end() {
        if (this.isDestroyed) return null;
        if (this.atEnd === null) {
            this.make();
            this.atEnd = this.parser.end();
        }
        const code = this.atEnd.pop();
        const error = code === 0 ? null : new Error(END_ERRORS[code]);
        this.events = this.atEnd;
        this.handOver(error);
        return error;
    }

    destroy(error) {
        this.isDestroyed = true;
        this.events = this.piece = this.atEnd = null;
        if (this.parser !== null) this.parser.destroy();
        const { file } = this;
        this.file = null;
        if (file !== null) file.fail(error);
    }

    pause(isPaused) {
        this.parser.pause(isPaused);
    }

    get received() {
        return this.parser.getReceived();
    }

    /* Who takes the file being read is known: from now on it gets the bytes without a call in between, if it is in the
     * addon (a file that nobody wants has undefined) */
    connect() {
        if (this.parser === null || this.events !== null || this.file === null) return;
        const { taker } = this.file;
        this.parser.direct(taker === null || taker.sink === null ? null : taker.sink);
    }

    /* Hands over the events that were found in a piece, behind those that are left */
    deliver(events, piece) {
        if (events === undefined) return;
        if (this.events === null) {
            this.events = events;
            this.piece = piece;
            this.resume();
        } else {
            /* (from a socket that was read once more than it should) */
            for (const event of events) this.events.push(event);
        }
    }

    get hasRest() {
        return this.events !== null;
    }

    resume() {
        this.handOver(null);
    }

    /* error: that of the end, why a file failed. The end is not stopped */
    handOver(error) {
        const { events, piece, handler } = this;
        let i = this.next;
        while (i < events.length && !this.isDestroyed) {
            if (this.isStopped && error === null) {
                this.next = i;
                return;
            }
            switch (events[i++]) {
                case FIELD:
                    handler.field(events[i++], events[i++], false);
                    break;
                case CUT_FIELD:
                    handler.field(events[i++], events[i++], true);
                    break;
                case FILE_STARTS:
                    this.file = handler.open();
                    handler.file(this.file, events[i++], events[i++], events[i++], events[i++]);
                    break;
                case PIECE:
                    this.file.write(piece.subarray(events[i++], events[i++]), false);
                    break;
                case LAST_PIECE:
                    this.file.write(piece.subarray(events[i++], events[i++]), true);
                    break;
                case BYTES:
                    this.file.write(events[i++], false);
                    break;
                case LAST_BYTES:
                    this.file.write(events[i++], true);
                    break;
                case FILE_LIMIT:
                    this.file.limit();
                    break;
                case FILE_ENDS: {
                    const { file } = this;
                    this.file = null;
                    file.end();
                    break;
                }
                case FILE_FAILED: {
                    const { file } = this;
                    this.file = null;
                    file.fail(error ?? new Error(END_ERRORS[2]));
                    break;
                }
                case FORM_LIMIT:
                    handler.limit(LIMIT_CODES[events[i++]]);
                    break;
                case MALFORMED:
                    handler.error(new Error(MALFORMED_HEADER));
                    break;
                case FULL:
                    this.file.hold();
                    break;
                case END:
                    this.atEnd = events.slice(i);
                    i = events.length;
            }
        }
        this.events = this.piece = null;
        this.next = 0;
        this.connect();
    }
}

/* Writes a file on the thread pool, see FileWriter. One that is all there takes one job for open, write and close */
class NativeWriter {
    constructor(content, path, flush, callback) {
        /* (throws what fs.open() does for FileWriter) */
        if (path.includes('\0')) fs.openSync(path);
        this.content = content;
        this.error = null;
        this.whenRemoved = null;
        this.isOver = false;
        this.sink = new native.Sink(path, flush, (isDone, error, size, removeError) => {
            if (!isDone) return content.release();
            this.isOver = true;
            content.done();
            callback(this.error ?? error, size);
            if (this.whenRemoved !== null) this.whenRemoved(removeError);
        }, content.pieces, content.hasEnded);
        content.pieces = [];
    }

    write(piece, isCut) {
        if (this.sink.write(piece) && !isCut) this.content.hold();
    }

    end() {
        this.content.countRead();
        /* (one that came whole before this was made had all of it from the beginning) */
        if (!this.isOver) this.content.wait(this.sink.end() ?? this.content.size);
    }

    fail(error) {
        this.error ??= error;
        this.sink.abandon();
    }

    abandon(callback) {
        this.whenRemoved = callback;
        this.fail(new Error('The file is being removed'));
    }
}

/* Keeps a file in memory, see FileCollector */
class NativeCollector {
    constructor(content, callback) {
        this.content = content;
        this.callback = callback;
        this.sink = new native.Sink();
    }

    write(piece) {
        this.sink.write(piece);
    }

    end() {
        this.content.countRead();
        process.nextTick(this.callback, this.sink.end());
    }

    /* (V8 does not know how much memory that is, and would not hurry) */
    fail() {
        this.sink.abandon();
    }
}

module.exports = { NativeParser, NativeWriter, NativeCollector, isNative: native !== undefined, isAborted: native?.isAborted };
