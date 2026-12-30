/* multipart/form-data (RFC 7578) parsed in the pieces it arrives in. What comes out is what busboy 1.6.0, the parser of
 * multer, makes of the same pieces: the parts, their names and values, the limits, the errors, and what it reads into a
 * malformed body. The one difference: where a part begins inside of a file, or a file after the end of the form, busboy
 * never finishes; here that is an error. src/MultipartParser.h is the same parser for the addon: a change to one is a
 * change to both, and tests/express/multipart.js compares them.
 *
 * The parser calls a handler:
 *   field(name, value, truncated)                 a text field; name is undefined when the part has none, value when its
 *                                                 charset is unknown
 *   open()                                        returns what takes a file: write(bytes, isCut), limit() after the piece
 *                                                 that is cut as there is too much, then end(), or fail(error) when its
 *                                                 end does not come
 *   file(content, name, filename, encoding, type) a file begins; content is what open() returned for it
 *   limit(code)                                   there are too many parts, files or fields
 *   error(error)                                  a part has a malformed header; the parser goes on */
'use strict';

const { ownString } = require('./cached');

/* RFC 9110 5.6.2, and what may be in a field value and in a quoted string */
const TOKEN = new Uint8Array(256);
for (const char of "!#$%&'*+-.^_`|~0123456789") TOKEN[char.charCodeAt(0)] = 1;
for (let code = 0x41; code <= 0x5a; code++) TOKEN[code] = TOKEN[code + 0x20] = 1;
const TEXT = new Uint8Array(256).fill(1, 0x20);
TEXT[0x09] = 1;
TEXT[0x7f] = 0;

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const DASH = 0x2d;
const COLON = 0x3a;

const bytesOf = (text) => Buffer.from(text, 'latin1');

const MALFORMED_HEADER = 'Malformed part header';

/* Of the header of a part */
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_HEADER_PAIRS = 2000;

/* Of a delimiter so much is looked for at once: the time that V8 takes to find more than 250 bytes grows with their number.
 * It is all of one whose boundary has the 70 characters that RFC 2046 allows */
const MAX_WANTED = 74;

/* Adds a piece to those kept of a field or a file. The Buffer of a piece of one byte takes hundreds: of a body that comes
 * in small pieces, the last ones are put together */
const JOINED_PIECES = 128;
const MAX_JOINED = 128 * 1024;

function addPiece(pieces, piece) {
    pieces.push(piece);
    if (pieces.length % JOINED_PIECES !== 0) return;
    const last = pieces.slice(-JOINED_PIECES);
    let size = 0;
    for (const { length } of last) size += length;
    if (size < MAX_JOINED) pieces.splice(-JOINED_PIECES, JOINED_PIECES, Buffer.concat(last, size));
}

/* ---- header values ---- */

/* What is cut from the header of a part keeps all of it alive, up to 16 kB, for as long as the program keeps a name:
 * from a header longer than those of browsers, the texts are copied */
const SMALL_HEADER = 512;
const ownText = (text) => (text === undefined ? undefined : ownString(text));

const token = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]";
const TYPE = new RegExp(`${token}*`, 'y');
const MEDIA_TYPE = new RegExp(`${token}+/${token}+`, 'y');
/* ; name= */
const NAME = new RegExp(`[ \\t]*;[ \\t]*(${token}*)=`, 'y');
/* a token, or a quoted string: a backslash is dropped before a quote and a backslash only, as browsers sent file names
 * with a path unescaped */
const VALUE = new RegExp(`(${token}+)|"((?:[\\t\\x20!#-[\\]-~\\x80-\\xff]|\\\\["\\\\]|\\\\(?!["\\\\]))*)"`, 'y');
const ESCAPED = /\\(["\\])/g;
/* RFC 8187: charset'language'value, and the value is not empty */
const EXTENDED = /([!#$%&+\-^_`{}~0-9A-Za-z]*)'[^']*'(?=[^])((?:[!#$&+\-.^_`|~0-9A-Za-z]|%[0-9A-Fa-f]{2})*)/y;
const PERCENT = /%(..)/g;
const END = /[ \t]*$/y;
/* The whole header of a part as browsers write it, of which all characters are known to be allowed */
const PART = new RegExp(`^content-disposition: form-data; name="([^"\\\\]*)"(?:; filename="([^"\\\\]*)"\\r\\ncontent-type: (${token}+/${token}+))?\\r\\n\\r\\n$`, 'i');

/* The value of a Content-Disposition as most clients write it, in a header with other lines than those of PART */
const DISPOSITION = /^form-data; name="([^"\\]*)"(?:; filename="([^"\\]*)")?$/;

const matchAt = (pattern, text, at) => {
    pattern.lastIndex = at;
    return pattern.exec(text);
};

/* Calls each(name, value, charset) for the parameters of a header value from `at` on, in lower case the name, and
 * charset undefined but for an extended one (name*=). Returns false where they are malformed, or each() returned false */
function readParameters(text, at, extended, each) {
    while (matchAt(END, text, at) === null) {
        const name = matchAt(NAME, text, at);
        if (name === null) return false;
        const isExtended = extended && name[1].endsWith('*');
        const value = matchAt(isExtended ? EXTENDED : VALUE, text, NAME.lastIndex);
        if (value === null) return false;
        at += name[0].length + value[0].length;
        const key = name[1].toLowerCase();
        if (isExtended) {
            if (!each(key, value[2].replace(PERCENT, (_, hex) => String.fromCharCode(parseInt(hex, 16))), value[1])) return false;
        } else if (!each(key, value[1] ?? value[2].replace(ESCAPED, '$1'), undefined)) {
            return false;
        }
    }
    return true;
}

/* { type, parameter } of a Content-Type: the media type in lower case and the first parameter of the name given,
 * undefined without one. null when it is malformed */
function parseContentType(text, wanted) {
    const type = matchAt(MEDIA_TYPE, text, 0);
    if (type === null) return null;
    let parameter;
    const valid = readParameters(text, type[0].length, false, (name, value) => {
        if (name === wanted && parameter === undefined) parameter = value;
        return true;
    });
    return valid ? { type: type[0].toLowerCase(), parameter } : null;
}

/* ---- charsets ---- */

/* The names busboy knows; a text in another charset is undefined, unless it is empty */
const CHARSETS = new Map();
for (const [encoding, names] of [
    ['utf8', 'utf-8 utf8'],
    ['latin1', 'latin1 ascii us-ascii iso-8859-1 iso8859-1 iso88591 iso_8859-1 windows-1252 iso_8859-1:1987 cp1252 x-cp1252'],
    ['utf16le', 'utf16le utf-16le ucs2 ucs-2'],
    ['base64', 'base64'],
]) {
    for (const name of names.split(' ')) CHARSETS.set(name, encoding);
}

const encodingOf = (charset) => CHARSETS.get(charset) ?? CHARSETS.get(charset.toLowerCase());

function decode(bytes, encoding) {
    if (bytes.length === 0) return '';
    return encoding === undefined ? undefined : bytes.toString(encoding);
}

/* The same of bytes that are a Latin-1 string */
function decodeParameter(text, encoding) {
    return encoding === 'latin1' ? text : decode(bytesOf(text), encoding);
}

/* ---- the parser ---- */

/* What follows a boundary: nothing known yet, one dash, or CR; OTHER where no boundary came last */
const OTHER = 0;
const BOUNDARY = 1;
const ONE_DASH = 2;
const ONE_CR = 3;

/* Where in the header of a part it is. At VALUE_START blanks are skipped, after LINE_END comes a name, a blank or CR */
const HEADER_NONE = 0;
const NAME_START = 1;
const IN_NAME = 2;
const VALUE_START = 3;
const IN_VALUE = 4;
const VALUE_CR = 5;
const LINE_END = 6;
const LAST_CR = 7;

const basename = (path) => {
    const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
    return name === '.' || name === '..' ? '' : name;
};

/* The boundary that the Content-Type of a request names. Throws where busboy does */
function boundaryOf(contentType) {
    const parsed = parseContentType(contentType, 'boundary');
    if (parsed === null) throw new Error('Malformed content type');
    if (parsed.type !== 'multipart/form-data') throw new Error(`Unsupported content type: ${contentType}`);
    if (parsed.parameter === undefined) throw new Error('Multipart: Boundary not found');
    return parsed.parameter;
}

class MultipartParser {
    /* charset and parameterCharset: of values, where the part does not say, and of names. limits: all of them, Infinity for
     * none: fieldSize and fileSize are the sizes at which a value is cut and a file has too much, files, fields and parts
     * the counts at which there are too many */
    constructor(boundary, { limits, charset, parameterCharset, preservePath }) {
        this.handler = null;
        this.encoding = encodingOf(charset);
        this.parameterEncoding = encodingOf(parameterCharset);
        this.preservePath = preservePath;
        this.limits = limits;

        /* the first boundary may come without the line break in front: as if one had come before the body. CR is in the
         * delimiter once, so the beginning of one begins nowhere else in it */
        this.delimiter = Buffer.from(`\r\n--${boundary}`);
        /* what is looked for of it */
        this.wanted = this.delimiter.subarray(0, MAX_WANTED);
        /* how much of a delimiter the last piece ended with */
        this.held = 2;
        /* stopped by who takes the parts: it goes on behind the next boundary, with the rest of the piece, when resume() is
         * called */
        this.isStopped = false;
        this.rest = null;
        /* the end of the form came: the pieces that follow are ignored */
        this.ended = false;
        this.after = OTHER;

        this.headerState = HEADER_NONE;
        this.headerText = '';
        this.headerBytes = 0;

        /* the first boundary begins a part and ends none */
        this.parts = -1;
        this.files = 0;
        this.fields = 0;
        this.filesTold = false;
        this.fieldsTold = false;

        /* of the part being read */
        this.name = undefined;
        this.partEncoding = this.encoding;
        this.truncated = false;
        this.skipping = false;
        /* what takes the file, or the pieces of the field, and how much of it came */
        this.file = null;
        this.fileSize = 0;
        this.field = null;
        this.fieldSize = 0;
    }

    /* The next piece of the body, a Buffer. What is in it is not copied: it must not change later */
    write(piece) {
        if (this.ended) return;
        const { delimiter, held } = this;
        let from = 0;
        if (held !== 0) {
            const length = Math.min(delimiter.length - held, piece.length);
            let same = 0;
            while (same < length && piece[same] === delimiter[held + same]) same++;
            if (same === length) {
                this.held += same;
                if (this.held !== delimiter.length) return;
                this.held = 0;
                this.boundary();
                from = length;
            } else {
                this.release();
            }
        }
        this.read(piece, from);
    }

    get hasRest() {
        return this.rest !== null;
    }

    resume() {
        const { rest } = this;
        this.rest = null;
        this.read(rest, 0);
    }

    /* Where the next delimiter is, or -1. (As it has one CR, none begins in the beginning of one) */
    find(piece, from) {
        const { delimiter, wanted } = this;
        let at = piece.indexOf(wanted, from);
        while (at !== -1 && wanted.length < delimiter.length) {
            const end = at + delimiter.length;
            if (end > piece.length) return -1;
            if (piece.compare(delimiter, 0, delimiter.length, at, end) === 0) break;
            at = piece.indexOf(wanted, at + wanted.length);
        }
        return at;
    }

    /* What is in a piece from `from` on */
    read(piece, from) {
        const { delimiter } = this;
        for (let at; !this.isStopped && (at = this.find(piece, from)) !== -1; from = at + delimiter.length) {
            this.content(piece, from, at, true);
        }
        if (this.isStopped) {
            this.rest = piece.subarray(from);
            return;
        }
        /* the rest may end with the beginning of one */
        let end = piece.length;
        const first = Math.max(from, end - delimiter.length + 1);
        let last = end - 1;
        while (last >= first && piece[last] !== CR) last--;
        if (last >= first && piece.compare(delimiter, 0, end - last, last, end) === 0) {
            this.held = end - last;
            end = last;
        }
        if (from < end) this.content(piece, from, end, false);
    }

    /* What was held back was content */
    release() {
        const bytes = Buffer.from(this.delimiter.subarray(0, this.held));
        this.held = 0;
        this.content(bytes, 0, bytes.length, false);
    }

    /* No more pieces come. Returns the error of a form that is not complete, else null */
    end() {
        if (!this.ended && this.held !== 0) this.release();
        let error = null;
        if (!this.ended) error = new Error('Unexpected end of form');
        else if (this.file !== null) error = new Error('Unexpected end of file');
        else if (this.headerState !== HEADER_NONE) error = new Error(MALFORMED_HEADER);
        if (error !== null) this.destroy(error);
        return error;
    }

    /* The body stopped coming: the file that is being read fails with the error */
    destroy(error) {
        this.ended = true;
        this.rest = null;
        this.headerState = HEADER_NONE;
        this.headerText = '';
        this.name = undefined;
        this.field = null;
        const file = this.file;
        this.file = null;
        if (file !== null) file.fail(error);
    }

    /* What came between two boundaries, or a piece of it; delimited: a boundary follows */
    content(data, start, end, delimited) {
        if (start < end && this.headerState !== HEADER_NONE) start = this.header(data, start, end);
        if (start < end && this.after !== OTHER) {
            if (this.after === BOUNDARY) {
                const code = data[start];
                this.after = code === DASH ? ONE_DASH : code === CR ? ONE_CR : OTHER;
                /* (a boundary right behind that byte is not seen) */
                if (this.after !== OTHER && ++start === end) return;
            }
            if (this.after === ONE_DASH) {
                this.after = OTHER;
                if (data[start] === DASH) {
                    this.ended = true;
                    return;
                }
                /* (put back, for the part that a boundary in its header did not end) */
                this.partContent(bytesOf('-'), 0, 1);
            } else if (this.after === ONE_CR) {
                this.after = OTHER;
                if (data[start] === LF) {
                    start++;
                    if (this.parts >= this.limits.parts) {
                        start = end;
                    } else {
                        this.headerState = NAME_START;
                        if (start < end) start = this.header(data, start, end);
                    }
                } else {
                    this.partContent(bytesOf('\r'), 0, 1);
                }
            }
        }
        if (start < end) this.partContent(data, start, end);
        if (delimited) this.boundary();
    }

    partContent(data, start, end) {
        if (this.skipping) return;
        if (this.file !== null) {
            end = Math.min(end, start + this.limits.fileSize - this.fileSize);
            this.fileSize += end - start;
            this.skipping = this.fileSize === this.limits.fileSize;
            if (start < end) this.file.write(data.subarray(start, end), this.skipping);
            if (this.skipping) this.file.limit();
        } else if (this.field !== null) {
            end = Math.min(end, start + this.limits.fieldSize - this.fieldSize);
            this.fieldSize += end - start;
            addPiece(this.field, data.subarray(start, end));
            if (this.fieldSize === this.limits.fieldSize) this.skipping = this.truncated = true;
        }
    }

    /* A boundary came: the part in front of it is complete */
    boundary() {
        this.after = BOUNDARY;
        if (this.file !== null) {
            const file = this.file;
            this.file = null;
            file.end();
        } else if (this.field !== null) {
            const bytes = this.field.length === 1 ? this.field[0] : Buffer.concat(this.field);
            this.field = null;
            this.handler.field(this.name, decode(bytes, this.partEncoding), this.truncated);
        }
        if (++this.parts === this.limits.parts) this.handler.limit('LIMIT_PART_COUNT');
    }

    /* Reads on in the header of a part. Returns where its content begins, or end */
    header(data, start, end) {
        let state = this.headerState;
        /* the limit counts the first byte of a value and of every line but the first twice */
        let bytes = this.headerBytes;
        let at = start;
        let valid = true;
        while (valid && at < end && state !== HEADER_NONE) {
            const code = data[at++];
            bytes++;
            switch (state) {
                case IN_NAME:
                    if (TOKEN[code] === 0) {
                        valid = code === COLON;
                        state = VALUE_START;
                    }
                    break;
                case NAME_START:
                    valid = TOKEN[code] === 1;
                    state = IN_NAME;
                    break;
                case VALUE_START:
                    if (code === SPACE || code === TAB) break;
                    bytes++;
                    state = IN_VALUE;
                /* falls through */
                case IN_VALUE:
                    if (TEXT[code] === 0) {
                        valid = code === CR;
                        state = VALUE_CR;
                    }
                    break;
                case VALUE_CR:
                    valid = code === LF;
                    state = LINE_END;
                    break;
                case LINE_END:
                    if (code === CR) {
                        state = LAST_CR;
                    } else {
                        bytes++;
                        state = code === SPACE || code === TAB ? IN_VALUE : IN_NAME;
                        valid = state === IN_VALUE || TOKEN[code] === 1;
                    }
                    break;
                case LAST_CR:
                    valid = code === LF;
                    state = HEADER_NONE;
            }
        }
        if (!valid || bytes > MAX_HEADER_BYTES) {
            this.headerState = HEADER_NONE;
            this.headerText = '';
            this.headerBytes = 0;
            this.handler.error(new Error(MALFORMED_HEADER));
            return end;
        }
        this.headerState = state;
        const text = this.headerText + data.toString('latin1', start, at);
        if (state === HEADER_NONE) {
            this.headerText = '';
            this.headerBytes = 0;
            this.part(text);
        } else {
            this.headerText = text;
            this.headerBytes = bytes;
            /* (a boundary in the header, which the header goes on behind, is forgotten where a piece ends in a value) */
            if (state === IN_VALUE) this.after = OTHER;
        }
        return at;
    }

    /* A part begins: its header is complete */
    part(header) {
        this.skipping = true;
        this.name = undefined;
        this.truncated = false;
        this.partEncoding = this.encoding;

        const usual = PART.exec(header);
        if (usual !== null && this.parameterEncoding !== undefined) {
            const [, name, filename, mediaType = 'text/plain'] = usual;
            this.name = decodeParameter(name, this.parameterEncoding) || undefined;
            this.begin(this.filenameOf(filename && decodeParameter(filename, this.parameterEncoding)), '7bit', mediaType.toLowerCase(), header.length);
            return;
        }
        let disposition;
        let type;
        let encoding;
        let pairs = 0;
        for (let at = 0; header.charCodeAt(at) !== CR && ++pairs < MAX_HEADER_PAIRS;) {
            const colon = header.indexOf(':', at);
            const name = header.slice(at, colon);
            /* the value goes on in the lines that begin with a blank, without the line breaks and with the blank */
            let from = colon + 1;
            while (header.charCodeAt(from) === SPACE || header.charCodeAt(from) === TAB) from++;
            let value = '';
            for (;;) {
                const lineEnd = header.indexOf('\r', from);
                value += header.slice(from, lineEnd);
                at = from = lineEnd + 2;
                const code = header.charCodeAt(at);
                if (code !== SPACE && code !== TAB) break;
            }
            switch (name.length) {
                case 12:
                    if (type === undefined && name.toLowerCase() === 'content-type') type = value;
                    break;
                case 19:
                    if (disposition === undefined && name.toLowerCase() === 'content-disposition') disposition = value;
                    break;
                case 25:
                    if (encoding === undefined && name.toLowerCase() === 'content-transfer-encoding') encoding = value;
            }
        }

        if (disposition === undefined) return;
        const filename = this.disposition(disposition);
        if (filename === null) return;

        let mediaType = 'text/plain';
        const parsed = type === undefined ? null : parseContentType(type, 'charset');
        if (parsed !== null) {
            mediaType = parsed.type;
            if (parsed.parameter !== undefined) this.partEncoding = encodingOf(parsed.parameter);
        }
        this.begin(filename, encoding === undefined ? '7bit' : encoding.toLowerCase(), mediaType, header.length);
    }

    /* The content of a part begins whose name and charset are known: a file, or a field */
    begin(filename, transferEncoding, mediaType, headerLength) {
        if (headerLength > SMALL_HEADER) {
            this.name = ownText(this.name);
            filename = ownText(filename);
            transferEncoding = ownText(transferEncoding);
            mediaType = ownText(mediaType);
        }
        if (filename !== undefined || mediaType === 'application/octet-stream') {
            if (this.files === this.limits.files) {
                if (!this.filesTold) {
                    this.filesTold = true;
                    this.handler.limit('LIMIT_FILE_COUNT');
                }
                return;
            }
            this.files++;
            if (this.file !== null) this.file.fail(new Error('Unexpected end of file'));
            this.skipping = false;
            this.fileSize = 0;
            this.file = this.handler.open();
            this.handler.file(this.file, this.name, filename, transferEncoding, mediaType);
        } else {
            if (this.fields === this.limits.fields) {
                if (!this.fieldsTold) {
                    this.fieldsTold = true;
                    this.handler.limit('LIMIT_FIELD_COUNT');
                }
                return;
            }
            this.fields++;
            this.skipping = false;
            this.fieldSize = 0;
            this.field = [];
        }
    }

    /* Reads the name of the part and returns its filename, undefined without one, or null for a part to be skipped: it is
     * not form-data, or malformed. The first parameter of a name counts, and filename* before filename */
    disposition(value) {
        const usual = DISPOSITION.exec(value);
        if (usual !== null && this.parameterEncoding !== undefined) {
            this.name = decodeParameter(usual[1], this.parameterEncoding) || undefined;
            return this.filenameOf(usual[2] && decodeParameter(usual[2], this.parameterEncoding));
        }
        const type = matchAt(TYPE, value, 0)[0];
        if (type.toLowerCase() !== 'form-data') return null;
        let name;
        let filename;
        let extended;
        const valid = readParameters(value, type.length, true, (key, text, charset) => {
            const decoded = decodeParameter(text, charset === undefined ? this.parameterEncoding : encodingOf(charset));
            if (key === 'name') name ??= decoded;
            else if (key === 'filename') filename ??= decoded;
            else if (key === 'filename*') extended ??= decoded;
            return decoded !== undefined;
        });
        if (!valid) return null;
        this.name = name || undefined;
        return this.filenameOf(extended || filename);
    }

    filenameOf(text) {
        if (!text) return undefined;
        return this.preservePath ? text : basename(text);
    }
}

module.exports = { MultipartParser, boundaryOf, encodingOf, addPiece, MALFORMED_HEADER };
