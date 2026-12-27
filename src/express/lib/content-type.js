/* content-type (2.x): parse() reads a media type and its parameters leniently and never throws on a
 * string; with { comma: true } it stops at a comma, for one entry of an Accept-like list. format()
 * writes a header and throws on what is not a valid media type or parameter. */

const SEMICOLON = 0x3b;
const COMMA = 0x2c;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const EQUALS = 0x3d;

/* the characters of a token, RFC 9110 5.6.2 */
const TOKEN = new Uint8Array(128);
for (const char of "!#$%&'*+-.^_`|~") TOKEN[char.charCodeAt(0)] = 1;
for (let code = 0x30; code <= 0x39; code++) TOKEN[code] = 1;
for (let code = 0x41; code <= 0x5a; code++) TOKEN[code] = TOKEN[code + 0x20] = 1;
/* type "/" subtype; JSC runs this faster than a loop over the table, V8 as fast */
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/* what a quoted parameter value may hold: tab, visible ASCII and space, and the upper half of Latin-1 */
const TEXT = /^[\t\x20-\x7e\x80-\xff]*$/;
const ESCAPED = /[\\"]/g;

/* an object without a prototype that V8 still gives fast properties */
function Parameters() {}
Parameters.prototype = Object.create(null);

const isToken = (str) => {
    if (str.length === 0) return false;
    for (let index = 0; index < str.length; index++) {
        const code = str.charCodeAt(index);
        if (code > 0x7f || TOKEN[code] === 0) return false;
    }
    return true;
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

/* to the next semicolon or stop character */
const skipValue = (str, index, length, stop) => {
    while (index < length) {
        const code = str.charCodeAt(index);
        if (code === SEMICOLON || code === stop) break;
        index++;
    }
    return index;
};

const parse = (header, options) => {
    const stop = options?.comma === true ? COMMA : -1;
    const length = header.length;
    let index = skipSpace(header, options?.start ?? 0, length);
    const start = index;
    index = skipValue(header, index, length, stop);
    const type = header.slice(start, trimEnd(header, start, index)).toLowerCase();
    const parameters = new Parameters();
    if (options?.parameters === false) return { type, index, parameters };

    /* index is at a semicolon, the stop character or the end; the first of repeated names wins */
    parameter: while (index < length) {
        if (header.charCodeAt(index) === stop) break;
        index = skipSpace(header, index + 1, length);
        const nameStart = index;
        for (; index < length; index++) {
            const code = header.charCodeAt(index);
            if (code === stop) break parameter;
            if (code === SEMICOLON) continue parameter;
            if (code !== EQUALS) continue;
            const name = header.slice(nameStart, trimEnd(header, nameStart, index)).toLowerCase();
            index = skipSpace(header, index + 1, length);
            if (index < length && header.charCodeAt(index) === QUOTE) {
                /* a quoted string without its closing quote sets nothing */
                let value = '';
                let run = ++index;
                for (; index < length; index++) {
                    const char = header.charCodeAt(index);
                    if (char === QUOTE) {
                        value += header.slice(run, index);
                        index = skipValue(header, index + 1, length, stop);
                        if (parameters[name] === undefined) parameters[name] = value;
                        continue parameter;
                    }
                    if (char === BACKSLASH && index + 1 < length) {
                        value += header.slice(run, index);
                        run = ++index;
                    }
                }
                continue parameter;
            }
            const valueStart = index;
            index = skipValue(header, index, length, stop);
            if (parameters[name] === undefined) parameters[name] = header.slice(valueStart, trimEnd(header, valueStart, index));
            continue parameter;
        }
    }
    return { type, index, parameters };
};

const quote = (str) => {
    if (isToken(typeof str === 'string' ? str : `${str}`)) return str;
    if (TEXT.test(str)) return `"${str.replace(ESCAPED, '\\$&')}"`;
    throw new TypeError(`Invalid parameter value: ${str}`);
};

const format = (obj) => {
    const { type, parameters } = obj;
    if (!type || !MEDIA_TYPE.test(type)) throw new TypeError(`Invalid type: ${type}`);
    let result = type;
    if (parameters) {
        for (const name of Object.keys(parameters)) {
            if (!isToken(name)) throw new TypeError(`Invalid parameter name: ${name}`);
            /* not a template literal, which is slower on JSC */
            const value = quote(parameters[name]);
            result += '; ' + name + '=' + (typeof value === 'string' ? value : `${value}`);
        }
    }
    return result;
};

module.exports = { format, parse };
