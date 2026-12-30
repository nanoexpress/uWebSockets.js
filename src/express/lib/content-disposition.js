/* content-disposition: create(filename, options) makes the Content-Disposition of a download, as
 * res.attachment() and res.download() set it; parse() and format() read and write any one; and
 * encodeExtended() and decodeExtended() the RFC 8187 values (UTF-8''...) of the parameters whose name
 * ends with "*". As content-disposition 2, parsing is lenient and never throws on a string. */

/* an object without prototype, as content-disposition makes them, for the parameters */
function Parameters() {}
Parameters.prototype = Object.create(null);

const TOKEN = /^[!#$%&'*+.0-9A-Z^_`a-z|~-]+$/;
const TEXT = /^[\x20-\x7e\x80-\xff]*$/;
const ASCII = /^[\x20-\x7e]*$/;
const NON_ASCII = /[^\x20-\x7e]/g;
const HEX_ESCAPE = /%[0-9A-Fa-f]{2}/;
const HEX_ESCAPES = /%[0-9A-Fa-f]{2}/g;
const QUOTED_STRING = /"((?:[^"\\]|\\[\s\S])*)"/y;
const QUOTED_PAIR = /\\([\s\S])/g;
const QUOTE_CHARS = /[\\"]/g;
/* of the characters that are not attr-char, the ones encodeURIComponent() leaves */
const NOT_ATTR_CHAR = /['()*]/g;
const ATTR_ESCAPES = { "'": '%27', '(': '%28', ')': '%29', '*': '%2A' };
/* multipart/form-data, as browsers write it: quoted, with " and line breaks percent-encoded */
const MULTIPART_CHARS = /[\n\r"]/g;
const MULTIPART_ESCAPES = { '\n': '%0A', '\r': '%0D', '"': '%22' };
const MULTIPART_ESCAPED = /%(?:22|0[DdAa])/g;
const MULTIPART_UNESCAPES = { '%22': '"', '%0D': '\r', '%0d': '\r', '%0A': '\n', '%0a': '\n' };

const SEMICOLON = 0x3b;
const EQUALS = 0x3d;
const QUOTE = 0x22;

/* attr-char as they are written here: what encodeURIComponent() leaves but '()* */
const ATTR_CHAR = new Uint8Array(128);
for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~') ATTR_CHAR[char.charCodeAt(0)] = 1;
const PERCENT = Array.from({ length: 256 }, (_, byte) => (byte < 16 ? '%0' : '%') + byte.toString(16).toUpperCase());

const encodeAny = (str) => "UTF-8''" + encodeURIComponent(str).replace(NOT_ATTR_CHAR, (char) => ATTR_ESCAPES[char]);

/* encodeAny() in one pass; surrogates, which it throws on where they are no pair, are left to it */
const encodeExtended = (str) => {
    if (typeof str !== 'string') return encodeAny(str);
    let encoded = "UTF-8''";
    let last = 0;
    for (let index = 0; index < str.length; index++) {
        const code = str.charCodeAt(index);
        let bytes;
        if (code < 0x80) {
            if (ATTR_CHAR[code] === 1) continue;
            bytes = PERCENT[code];
        } else if (code < 0x800) {
            bytes = PERCENT[0xc0 | code >> 6] + PERCENT[0x80 | code & 0x3f];
        } else if (code < 0xd800 || code > 0xdfff) {
            bytes = PERCENT[0xe0 | code >> 12] + PERCENT[0x80 | code >> 6 & 0x3f] + PERCENT[0x80 | code & 0x3f];
        } else {
            return encodeAny(str);
        }
        encoded += str.slice(last, index) + bytes;
        last = index + 1;
    }
    return encoded + str.slice(last);
};

/* str.replace(NON_ASCII, '?') in one pass */
const toAscii = (str) => {
    let ascii = '';
    let last = 0;
    for (let index = 0; index < str.length; index++) {
        const code = str.charCodeAt(index);
        if (code >= 0x20 && code <= 0x7e) continue;
        ascii += str.slice(last, index) + '?';
        last = index + 1;
    }
    return last === 0 ? str : ascii + str.slice(last);
};

/* undefined when the charset is not UTF-8 or ISO-8859-1 or the value is not well formed */
const decodeExtended = (str) => {
    const charsetEnd = str.indexOf("'");
    if (charsetEnd <= 0) return undefined;
    const languageEnd = str.indexOf("'", charsetEnd + 1);
    if (languageEnd === -1) return undefined;
    const charset = str.slice(0, charsetEnd).toLowerCase();
    const encoded = str.slice(languageEnd + 1);
    if (charset === 'iso-8859-1') return encoded.replace(HEX_ESCAPES, (escape) => String.fromCharCode(parseInt(escape.slice(1), 16)));
    if (charset !== 'utf-8' && charset !== 'utf8') return undefined;
    try {
        return decodeURIComponent(encoded);
    } catch {
        return undefined;
    }
};

const skipSpace = (str, index, length) => {
    while (index < length) {
        const code = str.charCodeAt(index);
        if (code !== 0x20 && code !== 0x09) break;
        index++;
    }
    return index;
};

const trimEnd = (str, start, end) => {
    while (end > start) {
        const code = str.charCodeAt(end - 1);
        if (code !== 0x20 && code !== 0x09) break;
        end--;
    }
    return end;
};

const toSemicolon = (str, index, length) => {
    while (index < length && str.charCodeAt(index) !== SEMICOLON) index++;
    return index;
};

/* a type and parameters "; name=value", the value a token or a quoted string, anything after its
 * closing quote ignored; names lower-cased, the first of a name kept, but "name*" sets name too */
const parse = (header, options) => {
    const length = header.length;
    const multipart = options?.multipart === true;
    const extended = options?.extended !== false;
    const typeStart = skipSpace(header, 0, header.length);
    let index = toSemicolon(header, typeStart, length);
    const type = header.slice(typeStart, trimEnd(header, typeStart, index)).toLowerCase();
    const parameters = new Parameters();
    while (index < length) {
        const nameStart = skipSpace(header, index + 1, length);
        index = nameStart;
        let code;
        while (index < length && (code = header.charCodeAt(index)) !== SEMICOLON && code !== EQUALS) index++;
        if (index === length || code === SEMICOLON) continue;
        const name = header.slice(nameStart, trimEnd(header, nameStart, index)).toLowerCase();
        index = skipSpace(header, index + 1, length);
        if (index < length && header.charCodeAt(index) === QUOTE) {
            let value;
            if (multipart) {
                const end = header.indexOf('"', index + 1);
                if (end === -1) break;
                value = header.slice(index + 1, end).replace(MULTIPART_ESCAPED, (escape) => MULTIPART_UNESCAPES[escape]);
                index = end + 1;
            } else {
                QUOTED_STRING.lastIndex = index;
                const quoted = QUOTED_STRING.exec(header);
                if (quoted === null) break;
                value = quoted[1].replace(QUOTED_PAIR, '$1');
                index = QUOTED_STRING.lastIndex;
            }
            index = toSemicolon(header, index, length);
            if (parameters[name] === undefined) parameters[name] = value;
            continue;
        }
        const valueStart = index;
        index = toSemicolon(header, index, length);
        const value = header.slice(valueStart, trimEnd(header, valueStart, index));
        if (parameters[name] !== undefined) continue;
        parameters[name] = value;
        if (extended && name.endsWith('*')) {
            const decoded = decodeExtended(value);
            if (decoded !== undefined) parameters[name.slice(0, -1)] = decoded;
        }
    }
    return { type, parameters };
};

/* parameter values as tokens, quoted strings, or (extended) "name*" values */
const format = (obj, options) => {
    const { type, parameters } = obj;
    const multipart = options?.multipart === true;
    const extended = options?.extended !== false;
    if (!type || !TOKEN.test(type)) throw new TypeError('Invalid type: ' + type);
    let header = type;
    if (parameters) {
        for (const name of Object.keys(parameters)) {
            const value = parameters[name];
            if (!TOKEN.test(name)) throw new TypeError('Invalid parameter name: ' + name);
            if (multipart) header += '; ' + name + '="' + value.replace(MULTIPART_CHARS, (char) => MULTIPART_ESCAPES[char]) + '"';
            else if (TOKEN.test(value)) header += '; ' + name + '=' + value;
            else if (TEXT.test(value)) header += '; ' + name + '="' + value.replace(QUOTE_CHARS, '\\$&') + '"';
            else if (extended) header += '; ' + name + '*=' + encodeExtended(value);
            else throw new TypeError('Invalid parameter value: ' + value);
        }
    }
    return header;
};

/* filename as it is if it is US-ASCII without %XX, else as filename* with a fallback: the given one,
 * none (false), or filename with "?" for what is not US-ASCII (true) */
const filenameParameters = (filename, fallback = true) => {
    if (filename === undefined) return undefined;
    if (typeof fallback === 'string') {
        if (!ASCII.test(fallback)) throw new TypeError('Fallback must be valid US-ASCII: ' + fallback);
        return fallback === filename ? { filename } : { filename: fallback, 'filename*': encodeExtended(filename) };
    }
    if (ASCII.test(filename) && !HEX_ESCAPE.test(filename)) return { filename };
    if (fallback === false) return { 'filename*': encodeExtended(filename) };
    return { filename: filename.replace(NON_ASCII, '?'), 'filename*': encodeExtended(filename) };
};

const createAny = (filename, options) => format({ type: options?.type || 'attachment', parameters: filenameParameters(filename, options?.fallback) }, { extended: false });

/* a filename that needs no escape and no filename* */
const PLAIN_NAME = /^[\x20!#$&-[\]-~]*$/;

/* what createAny() comes to without options */
const create = (filename, options) => {
    if (options !== undefined || typeof filename !== 'string') return createAny(filename, options);
    if (TOKEN.test(filename) && !filename.includes('%')) return 'attachment; filename=' + filename;
    if (PLAIN_NAME.test(filename)) return 'attachment; filename="' + filename + '"';
    const ascii = toAscii(filename);
    const header = 'attachment; filename=' + (TOKEN.test(ascii) ? ascii : '"' + ascii.replace(QUOTE_CHARS, '\\$&') + '"');
    return ascii === filename && !HEX_ESCAPE.test(filename) ? header : header + '; filename*=' + encodeExtended(filename);
};

module.exports = { create, parse, decodeExtended, format, encodeExtended };
