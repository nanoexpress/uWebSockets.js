/* uWS.App for Bun, on Bun.serve: what index.js exports when the engine is Bun, where the native
 * addon does not load. The router follows HttpRouter.h and use() and setYield() follow
 * AppWrapper.h, so an app routes the same on both engines. tests/yield.js runs on both.
 *
 * Not here: H3App, what threads share (setString() and the like), DeclarativeResponse
 * responses, server names (domain() stays on the one router), filter, adoptSocket and app descriptors.
 * What Bun does on the wire or in a Request, and no code in here can change, is listed with the
 * experiments in benchmark/optimizations/bun-parity.md. */

const EMPTY = new ArrayBuffer(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* what a response is set to by upgrade(): fetch then returns nothing */
const UPGRADED = {};
/* bodies with a content-length up to this are read in one piece if they come so, and sent in one */
const WHOLE_BODY_LIMIT = 1024 * 1024;
/* Bun sends the head of a longer body field by field, a send() for each piece, when the handler has returned before */
const LATE_BODY_WHOLE = 15 * 1024;
/* a body up to this fits into a packet: unless its client sends it in pieces, it comes whole or not at all */
const PACKET = 1460;
/* how long the first parts of a body to send wait for the last one */
const HOLD_MS = 100;
/* write() says so once this much waits for the handler to return, as a socket of Node does */
const STREAM_HIGH_WATER_MARK = 64 * 1024;
/* how many request bodies are looked at one after the other, see arrived() */
const BODIES_AT_ONCE = 16;
/* Bun looks at its connections every 4 seconds, as uWS does: with one look more no time is over early. It takes
 * up to 255 seconds, and 0 for none */
const LOOK_SECONDS = 4;
const timeoutOf = (seconds) => (seconds === 0 ? 0 : Math.min(seconds + LOOK_SECONDS, 255));
/* how long a connection may be silent while it is the client's turn, as with the addon, see setTimeouts() */
const IDLE_SECONDS = timeoutOf(6);
/* of a WebSocket message, where ws() gives none */
const MAX_PAYLOAD_LENGTH = 16 * 1024;
/* the option of listen() for a port that is not shared with other processes */
const EXCLUSIVE_PORT = 1;
/* the statuses Bun sends without a body */
const BODILESS = new Set([101, 103, 204, 205, 304]);

/* the methods a route of Bun.serve can be given for */
const NATIVE_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

const NOT_FOUND = '<html><body><h1>File Not Found</h1><hr><i>uWebSockets/20 Server</i></body></html>';
/* cloned for each request no route takes: cheaper than a Response made from a string and an init */
const NOT_FOUND_RESPONSE = new Response(new Blob([NOT_FOUND], { type: 'text/html' }), { status: 404 });
const REQ_INVALID = 'uWS.HttpRequest must not be accessed after await or route handler return. See documentation for uWS.HttpRequest and consult the user manual.';
const RES_INVALID = 'uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response. See documentation for uWS.HttpResponse and consult the user manual.';
const WS_INVALID = 'Invalid access of closed uWS.WebSocket/SSLWebSocket.';
const NO_RESPONSE = 'Returning from a request handler without responding or attaching an abort handler is forbidden!';
const ROUTES_LOCKED = 'Routes cannot be changed from inside a uWS.App.use handler.';
const DATA_INVALID = 'Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.';
const HANDLER_INVALID = 'Passed callback is not a valid function.';
const UPGRADE_ARGUMENTS = 'Function requires at least 5 arguments.';
const UPGRADE_KEY = 'uWS.HttpResponse.upgrade: the key must be the Sec-WebSocket-Key header of the request, 24 characters.';
const UPGRADE_CONTEXT = 'uWS.HttpResponse.upgrade: the context must be the one the upgrade handler of uWS.App.ws was given.';
const WRITE_STATUS_INVALID = 'uWS.HttpResponse.writeStatus: the status must begin with a code from 100 to 999, as "200 OK".';
const STATUS_INVALID = 'The status must begin with a code from 100 to 999, as "200 OK".';
const INTERIM_INVALID = 'An interim response needs a status from 100 to 199 other than 101, as "103 Early Hints".';
const TOTAL_INVALID = 'uWS.HttpResponse.tryEnd: the total size must be a whole number from 0 to 2^53 - 1.';
const REPORTED_INVALID = 'uWS.HttpResponse.endWithoutBody: the reported content length must be a whole number from 0 to 2^53 - 1.';
const MAX_SIZE_INVALID = 'uWS.HttpResponse.collectBody: the maximum size must be a number from 0 up.';
const BEHAVIOR_INVALID = 'uWS.App.ws: the behavior must be an object.';
const BEHAVIOR_HANDLER_INVALID = 'uWS.App.ws: the handlers of the behavior must be functions.';
const TIMEOUTS_INVALID = 'uWS.App.setTimeouts: an object is expected.';
const KEEP_ALIVE_INVALID = 'uWS.App.setTimeouts: keepAlive must not have a line break.';
const STALL_INVALID = 'setStall takes a whole number of seconds, from 0 to 2^31 - 1.';
const IDLE_TIMEOUT_INVALID = 'uWS.App.ws: idleTimeout must be 0, or from 8 to 960 seconds.';
const HEADER_LEFT_OUT = 'Warning: uWS.HttpResponse.writeHeader leaves out a header whose name is not a token (RFC 9110 5.1).';
const BODY_LEFT_OUT = 'Warning: Bun does not give the body of a GET, HEAD or TRACE request. It is read as empty.';
const ASYNC_USE = 'Error: An async uWS.App.use handler must attach uWS.HttpResponse.onAborted before its first await, and respond. The request was closed.';

/* a string as an ArrayBuffer: encoded into a reused buffer and sliced out, which is cheaper than
 * the .buffer of what encode() returns. A string of up to 5461 code units needs at most 16384 bytes */
const scratch = new Uint8Array(16384);
const arrayBufferOf = (string) => {
    if (string.length > 5461) return encoder.encode(string).buffer;
    return scratch.buffer.slice(0, encoder.encodeInto(string, scratch).written);
};

const text = (value) => (typeof value === 'string' ? value : decoder.decode(bytes(value)));

/* Bun refuses the empty topic, which the addon takes as any other: it goes by this name */
const EMPTY_TOPIC = '\0';
const topicName = (topic) => text(topic) || EMPTY_TOPIC;

/* data that is no string, as bytes on the same memory. undefined is an empty string to the addon */
const bytes = (value) => {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof SharedArrayBuffer) return new Uint8Array(value).slice();
    if (value === undefined) return new Uint8Array(EMPTY);
    throw new Error(DATA_INVALID);
};

/* an error thrown by a callback of the app, where Bun or a promise would take it: it is an uncaught
 * exception, as it is with the addon */
const uncaught = (e) => queueMicrotask(() => { throw e; });

const warned = new Set();
const warnOnce = (message) => {
    if (warned.has(message)) return;
    warned.add(message);
    console.error(message);
};

/* A Response with a status, which others take it from: new Response() refuses the statuses past 200
 * to 599 in an init, but not those of another Response. It is cheaper than an init, too */
const templates = new Map();
const templateOf = (status) => {
    let template = templates.get(status);
    if (template === undefined) {
        template = Response.json(null, status);
        template.headers.delete('content-type');
        templates.set(status, template);
    }
    return template;
};

/* The value of a header as Bun takes it, a character for each byte. The addon sends a string as UTF-8
 * and bytes as they are */
const ASCII = /^[\0-\x7f]*$/;
const headerValue = (value) => (typeof value === 'string' && ASCII.test(value) ? value
    : Buffer.from(typeof value === 'string' ? value : bytes(value)).toString('latin1'));

/* What the addon would send and Bun refuses: a line end or NUL in a value is sent as a space (RFC 9110,
 * 5.5), a header with a name that is not valid is left out */
const appendRefused = (headers, key, value) => {
    try {
        headers.append(key, value.replace(/[\0\r\n]/g, ' '));
    } catch {
        warnOnce(HEADER_LEFT_OUT);
    }
};

const appendAll = (target, headers, from = 0) => {
    for (let i = from; i < headers.length; i++) {
        try {
            target.append(headers[i][0], headers[i][1]);
        } catch {
            appendRefused(target, headers[i][0], headers[i][1]);
        }
    }
    return target;
};

/* Bun gives a body that has no content-type one: text/plain to a string, application/octet-stream to
 * bytes. A browser then shows the source of a page, or saves it. So markup is sent the one way that
 * adds none, which costs more */
const isMarkup = (body) => {
    for (let at = 0; ; at++) {
        const code = typeof body === 'string' ? body.charCodeAt(at) : body[at];
        if (code === 60) return true;
        /* past white space */
        if (code !== 32 && !(code >= 9 && code <= 13)) return false;
    }
};
/* the length first: a toLowerCase() of every name costs more than the markup check saves */
const isCookie = ([key]) => key.length === 10 && key.toLowerCase() === 'set-cookie';
const isType = ([key]) => key.length === 12 && key.toLowerCase() === 'content-type';
const isTag = ([key]) => key.length === 4 && key.toLowerCase() === 'etag';
const isConnection = ([key]) => key.toLowerCase() === 'connection';
const isFraming = ([key]) => {
    const name = key.toLowerCase();
    return name === 'content-length' || name === 'transfer-encoding';
};
const isCoding = ([key]) => key.length === 17 && key.toLowerCase() === 'transfer-encoding';
const untyped = (body, waits) => new ReadableStream({
    type: 'direct',
    pull(controller) {
        controller.write(body);
        /* a promise where the client did not take all at once */
        const rest = controller.end();
        return rest instanceof Promise ? waits(rest) : undefined;
    },
    /* what is below the mark is sent in one piece at the end, with its length */
}, { highWaterMark: Buffer.byteLength(body) + 1 });

/* the answer to HEAD is the only one Bun sends without a date */
const dated = (response) => {
    const headers = response.headers;
    if (!headers.has('date')) headers.append('date', new Date().toUTCString());
    return response;
};

const notFound = (head) => (head ? dated(NOT_FOUND_RESPONSE.clone()) : NOT_FOUND_RESPONSE.clone());

/* the addon's answer to a request target it cannot take, after which it closes the connection */
const badRequest = () => new Response(null, { status: 400, headers: { connection: 'close' } });

/* uWS's answer to a request that did not come in within its time, after which it closes the connection */
const requestTimeout = () => new Response(null, { status: 408, headers: { connection: 'close' } });

/* what is written to a body that is not sent */
const NOWHERE = { write() {}, flush() {}, end() {} };

/* what a request tells of its body, NaN where it tells nothing. A header that came twice reads "5, 5" */
const declaredLength = (request) => parseInt(request.headers.get('content-length'), 10);

/* Bun before 1.5 always sends a length or chunks to HEAD, and the 0 of no body would be wrong. A later one names neither, as the
 * addon and Node do, when it is given neither. (Node loads this file too, for its getParts() and readFile()) */
const NAMES_LENGTH = process.versions.bun !== undefined && !Bun.semver.satisfies(Bun.version, '>=1.5.0');

const HEAD_INVALID = 'Status and header lines can only be passed by String, ArrayBuffer or ArrayBufferView.';
const LINES_INVALID = 'Header lines must each end with \\r\\n.';

const BEYOND_LATIN1_INVALID = 'A status or header lines passed as a String can only have characters up to U+00FF, one byte each: pass other text as bytes, by ArrayBuffer or ArrayBufferView.';

/* A code from 100 to 999, alone or before a space and the reason: anything else would be no status line */
const STATUS = /^[1-9][0-9]{2}(?: |$)/;
const INTERIM_STATUS = /^1(?!01)[0-9]{2}(?: |$)/;
const statusOf = (status, message) => {
    if (!STATUS.test(status)) throw new RangeError(message);
    return status;
};

/* The code of a status, which answers have the same few of */
const CODES_MAX = 64;
const codes = new Map();
const codeOf = (status, message) => {
    let code = codes.get(status);
    if (code === undefined) {
        code = parseInt(statusOf(status, message), 10);
        /* join(): a text of its own, as one cut from another would keep all of that */
        if (codes.size < CODES_MAX) codes.set([status, ''].join(''), code);
    }
    return code;
};

/* A whole number from 0 to 2^53 - 1, as the addon reads a length: what does not convert throws its TypeError */
const lengthOf = (value, message) => {
    const length = +value;
    if (!Number.isSafeInteger(length) || length < 0) throw new RangeError(message);
    return length;
};

const isSeconds = (value) => Number.isInteger(value) && value >= 0 && value < 2 ** 31;

const callback = (handler) => {
    if (typeof handler !== 'function') throw new TypeError(HANDLER_INVALID);
    return handler;
};

const OFFSET_INVALID = 'uWS.HttpResponse.respondWithFile: the offset must be a whole number from 0 to 2^53 - 1.';
const LENGTH_INVALID = 'uWS.HttpResponse.respondWithFile: the length must be a whole number from 0 to 2^53 - 1.';
const PATH_INVALID = 'uWS.HttpResponse.respondWithFile: the path must be a string.';
const PATH_NULL_INVALID = 'uWS.HttpResponse.respondWithFile: the path must not contain null bytes.';
const FILE_SHORT = 'uWS.HttpResponse.respondWithFile: the file ends before offset + length.';

/* the error of fs.openSync for what the addon does not open, as it says it */
const notAFile = (stat, path) => {
    if (stat.isFile()) return;
    const [code, text] = stat.isDirectory() ? ['EISDIR', 'illegal operation on a directory'] : ['EINVAL', 'invalid argument'];
    throw Object.assign(new Error(`${code}: ${text}, open '${path}'`), { errno: -require('os').constants.errno[code], code, syscall: 'open', path });
};

/* The checks of the file of respondWithFile(), as the addon makes them: a regular file of end bytes or more, opened
 * not blocking, as a FIFO put at the path would hold open(). A path that has no stat fails open() as well, which
 * throws the error then */
const checkFile = (path, end) => {
    if (typeof path !== 'string') throw new TypeError(PATH_INVALID);
    if (path.includes('\0')) throw new TypeError(PATH_NULL_INVALID);
    const fs = require('fs');
    let stat;
    try {
        stat = fs.statSync(path);
    } catch {
        stat = undefined;
    }
    if (stat !== undefined) notAFile(stat, path);
    const { O_RDONLY, O_NONBLOCK = 0, O_NOCTTY = 0 } = fs.constants;
    const fd = fs.openSync(path, O_RDONLY | O_NONBLOCK | O_NOCTTY);
    try {
        const opened = fs.fstatSync(fd);
        notAFile(opened, path);
        if (opened.size < end) throw new RangeError(FILE_SHORT);
    } finally {
        fs.closeSync(fd);
    }
};

/* The types of a file that Bun sends without a Content-Disposition of its own ("filename=..."), as it tells them:
 * by these beginnings, case and all */
const INLINE = /^[\t ]*(?:(?:text|image|audio|video|font)\/|application\/(?:json|geo\+json|wasm)(?![^\t ;]))/;
const isDisposition = ([key]) => key.length === 19 && key.toLowerCase() === 'content-disposition';

/* the status or the header lines of writeHead(), respond() and writeInterim() as Bun writes the characters
 * of a head, one byte each: a string is Latin-1 as the addon writes it, bytes are one character each */
const BEYOND_LATIN1 = /[^\x00-\xff]/;
const headText = (value) => {
    if (typeof value === 'string') {
        if (BEYOND_LATIN1.test(value)) throw new Error(BEYOND_LATIN1_INVALID);
        return value;
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return Buffer.from(bytes(value)).toString('latin1');
    throw new Error(HEAD_INVALID);
};

/* "Name: value\r\n" lines as [name, value] pairs. Bun takes the white space off a value, no more:
 * trim() would take a NBSP (0xa0) too. The space after the colon is left out here, where it costs
 * less than in Bun, which copies a value it takes white space off */
const headerLines = (value) => {
    if (value === undefined) return [];
    const lines = headText(value);
    if (lines.length !== 0 && !lines.endsWith('\r\n')) throw new Error(LINES_INVALID);
    const pairs = [];
    /* no split(), which makes a string of each line on the way. colon: the next one from at on, so that lines without one
     * are not searched again and again */
    for (let at = 0, colon = -1, end; at < lines.length; at = end + 2) {
        end = lines.indexOf('\r\n', at);
        if (end === at) continue;
        if (colon < at) colon = (lines.indexOf(':', at) + 1 || lines.length + 1) - 1;
        pairs.push(colon > end ? [lines.slice(at, end), '']
            : [lines.slice(at, colon), lines.slice(lines.charCodeAt(colon + 1) === 32 ? colon + 2 : colon + 1, end)]);
    }
    return pairs;
};

/* Fields that tell of the application, not of one client: only their values may stay in the process */
const HARMLESS = /^(?:access-control-.*|accept-ranges|age|allow|cache-control|connection|content-(?:encoding|language|length|range|security-policy|type)|cross-origin-.*|date|etag|expires|keep-alive|last-modified|origin-agent-cluster|permissions-policy|referrer-policy|server|strict-transport-security|vary|x-(?:content-type-options|dns-prefetch-control|download-options|frame-options|permitted-cross-domain-policies|powered-by|xss-protection))$/i;
const LINES = new Map();
const LINES_MAX = 256;
const LINES_LENGTH_MAX = 1024;

/* The pairs of header lines. An application sends the same few again and again: those that come a second time are kept (null
 * after the first), with a Response by status that has them, of which another gets all at once. Nobody writes to the pairs.
 * templates: of answers without a tag, tagged: with one. own: see linesOfFields() */
const NO_FIELDS = [];
const linesOf = (value) => {
    const kept = LINES.get(value);
    if (kept) return kept;
    const isKept = kept === null;
    const lines = { pairs: headerLines(value), templates: isKept ? new Map() : null, tagged: isKept ? new Map() : null, own: NO_FIELDS };
    if (typeof value === 'string' && value.length <= LINES_LENGTH_MAX && lines.pairs.every(([key]) => HARMLESS.test(key))) {
        if (LINES.size === LINES_MAX) LINES.clear();
        LINES.set(value, isKept ? lines : null);
    }
    return lines;
};

/* The same of the fields that the Express layer has as a list: names, each with its value or, where that is another in each
 * answer, with its slot among the values of the answer (else -1), and whether it is added to others of the name. own: the
 * fields that only have a place in the pairs and the templates, for the value is not to stay in the process: "", or null for
 * one that is added, which a template does not have. withValues() and _make() put it in */
const linesOfFields = (fields) => {
    const isOwn = ({ name, slot }) => slot !== -1 || !HARMLESS.test(name);
    return {
        pairs: fields.map((field) => [field.name, !isOwn(field) ? field.value : field.isAdded ? null : '']),
        templates: new Map(),
        tagged: new Map(),
        own: fields.flatMap((field, at) => (isOwn(field) ? [{ ...field, at }] : [])),
    };
};

const withValues = ({ pairs, own }, values) => {
    const list = pairs.slice();
    for (let i = 0; i < own.length; i++) {
        const { name, value, slot, at } = own[i];
        list[at] = [name, slot === -1 ? value : String(values[slot])];
    }
    return list;
};

/* An application may take the status from the request */
const STATUSES_MAX = 16;
const templateWith = (pairs, templates, status) => {
    let template = templates.get(status);
    if (template === undefined) {
        if (templates.size === STATUSES_MAX) templates.clear();
        const response = new Response(null, templateOf(status));
        template = { response, headers: appendAll(response.headers, pairs.filter(([, value]) => value !== null)) };
        templates.set(status, template);
    }
    return template;
};

const arrayBuffer = (chunk) => (chunk.byteLength === chunk.buffer.byteLength
    ? chunk.buffer : chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));

/* the end of the digits of base 10 (16 when hex) from at, -1 past 4 digits or a value over 255 */
const digitsEnd = (address, at, hex) => {
    let end = at;
    for (let code = address.charCodeAt(end); end - at < 5; code = address.charCodeAt(++end)) {
        if (!((code >= 48 && code <= 57) || (hex && ((code >= 97 && code <= 102) || (code >= 65 && code <= 70))))) break;
    }
    return end - at === 5 || (!hex && end - at > 3) || (!hex && Number(address.slice(at, end)) > 255) ? -1 : end;
};

/* addressText of a well formed address in one pass over it, null for any other */
const addressTextFast = (address) => {
    const length = address.length;
    /* the groups before "::", and after it once there is one */
    let head = '';
    let tail = null;
    let count = 0;
    let at = 0;
    if (address.startsWith('::')) {
        tail = '';
        at = 2;
    }
    while (at < length) {
        const end = digitsEnd(address, at, true);
        if (end === -1 || end === at) return null;
        let group;
        if (address.charCodeAt(end) === 46) {
            /* the last 32 bits as a dotted quad */
            let quad = 0;
            for (let i = 0, from = at; i < 4; i++) {
                const to = digitsEnd(address, from, false);
                if (to === -1 || to === from || (i < 3 ? address.charCodeAt(to) !== 46 : to !== length)) return null;
                quad = quad * 256 + Number(address.slice(from, to));
                from = to + 1;
            }
            const high = (quad >>> 16).toString(16);
            const low = (quad & 0xffff).toString(16);
            group = `${'0000'.slice(high.length)}${high}:${'0000'.slice(low.length)}${low}`;
            count += 2;
            at = length;
        } else {
            group = '0000'.slice(end - at) + address.slice(at, end);
            count++;
            at = end;
            if (at < length) {
                if (address.charCodeAt(at) !== 58) return null;
                at++;
                if (address.charCodeAt(at) === 58) {
                    if (tail !== null) return null;
                    head += (head === '' ? '' : ':') + group;
                    tail = '';
                    at++;
                    continue;
                }
                if (at === length) return null;
            }
        }
        if (tail === null) head += (head === '' ? '' : ':') + group;
        else tail += (tail === '' ? '' : ':') + group;
    }
    if (tail === null) return head;
    const zeros = 8 - count;
    if (zeros < 0) return null;
    let text = head;
    for (let i = 0; i < zeros; i++) text += text === '' ? '0000' : ':0000';
    return tail === '' ? text : text === '' ? tail : `${text}:${tail}`;
};

/* "::ffff:127.0.0.1" the way the addon writes it: all eight groups, four digits each */
const addressText = (address) => {
    if (!address.includes(':')) return address;
    const fast = addressTextFast(address);
    if (fast !== null) return fast;
    const v4 = address.includes('.') ? address.slice(address.lastIndexOf(':') + 1).split('.').map(Number) : null;
    const groups = v4 ? `${address.slice(0, address.lastIndexOf(':') + 1)}${(v4[0] << 8 | v4[1]).toString(16)}:${(v4[2] << 8 | v4[3]).toString(16)}` : address;
    const [head, tail] = groups.split('::').map((part) => (part ? part.split(':') : []));
    const all = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
    return all.map((group) => group.padStart(4, '0')).join(':');
};

/* Whether an address needs a look before it is what Node writes: a group of zeros beside "::" (which stands for the longest
 * run) or a leading zero, capitals, "::" for one group only, a dotted quad behind anything but ::ffff:, or none there */
const UNLIKE_NODE = /(?:^|:)0|[A-F]|^(?=.*::)(?:[^:]*:){7}|^(?!::ffff:).*:.*\.|^::ffff:[^.]*$/;

/* An IPv4 client of a server that listens on IPv6 as well comes before the look, which costs a twentieth of an answer */
const isUnlikeNode = (address) => !(address.startsWith('::ffff:') && address.includes('.')) && UNLIKE_NODE.test(address);

/* addressText encoded, by address: a client asks from the same address again and again. Bounded */
const addressBuffers = new Map();
const addressBuffer = (address) => {
    let buffer = addressBuffers.get(address);
    if (buffer === undefined) {
        if (addressBuffers.size === 1024) addressBuffers.clear();
        addressBuffers.set(address, buffer = arrayBufferOf(addressText(address)));
    }
    /* a copy: the caller may write to it */
    return buffer.slice(0);
};

/* the address in 4 or 16 bytes */
const addressBytes = (address) => Uint8Array.from(address.includes(':')
    ? Buffer.from(addressText(address).replaceAll(':', ''), 'hex') : address.split('.')).buffer;

/* a name or value of a query as URLSearchParams decodes it, null when only URLSearchParams can */
const queryDecoded = (part) => {
    if (part.includes('+')) part = part.replaceAll('+', ' ');
    if (!part.includes('%')) return part;
    try {
        return decodeURIComponent(part);
    } catch {
        return null;
    }
};

/* new URLSearchParams(query).get(key) ?? undefined, without building the list: the pairs are walked
 * in place and only a name that can decode to the key is decoded */
const queryValue = (query, key) => {
    /* lone surrogates become U+FFFD there */
    if (typeof key !== 'string' || !key.isWellFormed() || !query.isWellFormed()) return new URLSearchParams(query).get(key) ?? undefined;
    const length = query.length;
    const keyLength = key.length;
    const encoded = query.includes('%') || query.includes('+');
    /* one leading "?" is dropped */
    let start = query.charCodeAt(0) === 63 ? 1 : 0;
    /* A plain key must occur literally, followed by a separator or the end.
     * Check that boundary before comparing names with the same prefix. */
    if (!encoded && length > 16 && keyLength) {
        const at = query.indexOf(key, start);
        if (at === -1 || key.includes('&') || key.includes('=')) return undefined;
        start = at === start || query.charCodeAt(at - 1) === 38 ? at : query.indexOf('&', at) + 1;
        if (!start && at !== 0) return undefined;
        while (start + keyLength <= length) {
            const after = start + keyLength;
            const next = query.charCodeAt(after);
            if ((next === 61 || next === 38 || after === length) && query.startsWith(key, start)) {
                if (next !== 61) return '';
                const end = query.indexOf('&', after + 1);
                return end === -1 ? query.slice(after + 1) : query.slice(after + 1, end);
            }
            start = query.indexOf('&', start) + 1;
            if (!start) break;
        }
        return undefined;
    }
    const plainKey = !encoded || !(key.includes('%') || key.includes('+'));
    let equals = -1;
    while (start < length) {
        let end = query.indexOf('&', start);
        if (end === -1) end = length;
        if (end !== start) {
            if (equals < start) {
                equals = query.indexOf('=', start);
                if (equals === -1) equals = length;
            }
            const nameEnd = equals < end ? equals : end;
            const nameLength = nameEnd - start;
            let match = plainKey && nameLength === keyLength && query.startsWith(key, start);
            /* decoding never makes a name longer */
            if (!match && encoded && nameLength >= keyLength) {
                const name = queryDecoded(query.slice(start, nameEnd));
                if (name === null) return new URLSearchParams(query).get(key) ?? undefined;
                match = name === key;
            }
            if (match) {
                if (nameEnd === end) return '';
                const value = query.slice(nameEnd + 1, end);
                if (!encoded) return value;
                const decoded = queryDecoded(value);
                return decoded === null ? new URLSearchParams(query).get(key) ?? undefined : decoded;
            }
        }
        start = end + 1;
    }
    return undefined;
};

/* a response that resets the connection */
const closedResponse = () => new Response(new ReadableStream({ start(controller) { controller.error(); } }));

/* The matching tree of HttpRouter.h. One handler per node; a handler returns true when the request is
 * taken and false when the next one is to be tried */
class Node {
    constructor(name, high, wildcardsFirst) {
        this.name = name;
        /* 0 static, 1 parameter, 2 wildcard: a number is compared, not the name */
        this.kind = name === '*' ? 2 : name === ':' ? 1 : 0;
        this.high = high;
        /* where it stands among the children of its parent, see addHandler() */
        this.rank = (high ? 0 : 3) + (wildcardsFirst ? 2 - this.kind : this.kind);
        this.children = [];
        /* the children again, for a pattern: the static ones by name, and the others */
        this.statics = new Map();
        this.others = [];
        this.handler = null;
    }
}

const NONE = [];
/* a node with more static children than this finds the one of a segment by its name */
const WIDE = 16;

const insert = (children, child) => {
    let at = children.length;
    while (at > 0 && children[at - 1].rank > child.rank) at--;
    children.splice(at, 0, child);
};

/* the children a static segment of a pattern can meet, in their order: a pattern does not look
 * through every static child of a node, of which there may be thousands */
const childrenFor = (node, name) => {
    const named = node.statics.get(name);
    const others = node.others;
    if (named === undefined) return others;
    if (others.length === 0) return named;
    const children = named.concat(others);
    return children.sort((a, b) => a.rank - b.rank);
};

/* "/user/:id" is ["user", ":"], the names are kept by the handler */
const segmentsOf = (pattern) => pattern.split('/').slice(1).map((segment) => (segment[0] === ':' ? ':' : segment));

/* Where the parameters of a pattern are in the segments of a url, and their names */
const parametersOf = (pattern) => {
    const at = [];
    let names = null;
    pattern.split('/').forEach((segment, index) => {
        if (segment[0] === ':') {
            (names ??= {})[segment.slice(1)] = at.length;
            at.push(index);
        }
    });
    return { at, names };
};

/* What Bun.serve takes as a route and matches as the router does: named parameters, each name
 * once, and a wildcard only as the last segment */
const isNative = (pattern) => {
    const segments = pattern.split('/');
    const names = segments.filter((segment) => segment[0] === ':');
    return segments[0] === '' && segments.length > 1 && names.every((name) => name.length > 1) && new Set(names).size === names.length
        && segments.every((segment, index) => (segment.includes('*') ? segment === '*' && index === segments.length - 1 : !segment.includes(':', 1)));
};

/* Upgrade routes first. Then static, parameter, wildcard; the tree of use() the other way around */
function addHandler(tree, pattern, handler, high, wildcardsFirst) {
    let node = tree;
    for (const name of segmentsOf(pattern)) {
        const named = name === '*' || name === ':' ? node.others : node.statics.get(name);
        let child = named === undefined ? undefined : named.find((c) => c.name === name && c.high === high);
        if (!child) {
            child = new Node(name, high, wildcardsFirst);
            insert(node.children, child);
            if (named !== undefined) insert(named, child);
            else node.statics.set(name, [child]);
        }
        node = child;
    }
    node.handler = handler;
}

/* where each parameter segment starts and ends in the path that runHandlers walks, in the order of
 * the parameters of the handler it calls: getParameter() then only slices */
const bounds = [];

/* at is where a segment starts in the path, past its end when there is none left. The path is
 * not split: a request that reads no parameter needs no array of its segments */
function runHandlers(node, path, at, res, req) {
    if (at > path.length) {
        return node.handler !== null && node.handler(res, req);
    }
    let end = path.indexOf('/', at);
    if (end === -1) end = path.length;
    if (node.statics.size > WIDE) {
        /* not through every static child: those of the name of the segment, and the others, in their order */
        const named = node.statics.get(path.slice(at, end)) ?? NONE;
        const others = node.others;
        let i = 0;
        let j = 0;
        while (i < named.length || j < others.length) {
            const child = j === others.length || (i < named.length && named[i].rank < others[j].rank) ? named[i++] : others[j++];
            const kind = child.kind;
            if (kind === 2) {
                if (child.handler !== null && child.handler(res, req)) return true;
            } else if (kind === 0) {
                if (runHandlers(child, path, end + 1, res, req)) return true;
            } else if (end !== at) {
                bounds.push(at, end);
                if (runHandlers(child, path, end + 1, res, req)) return true;
                bounds.length -= 2;
            }
        }
        return false;
    }
    const children = node.children;
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const kind = child.kind;
        if (kind === 2) {
            if (child.handler !== null && child.handler(res, req)) return true;
        } else if (kind === 1) {
            if (end !== at) {
                bounds.push(at, end);
                if (runHandlers(child, path, end + 1, res, req)) return true;
                bounds.length -= 2;
            }
        } else if (child.name.length === end - at && path.startsWith(child.name, at)) {
            if (runHandlers(child, path, end + 1, res, req)) return true;
        }
    }
    return false;
}

/* a segment that request.url leaves as it is, and that a decoded parameter can be compared with */
const PLAIN = /^(?!\.\.?$)[\w.~-]*$/;

/* whether a handler below the node may be called for a url that matches the segments of a pattern */
function reaches(node, segments, at) {
    if (at === segments.length) return node.handler !== null;
    const segment = segments[at];
    const wildcard = segment === '*';
    /* of the static children, a static segment has those of its name */
    const children = wildcard || segment === ':' ? node.children : childrenFor(node, segment);
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.kind === 2) {
            if (child.handler !== null) return true;
        } else if (wildcard || reaches(child, segments, at + 1)) {
            return true;
        }
    }
    return false;
}

/* The handlers runHandlers would call for every url that matches the segments of a pattern, in its
 * order, were none to take the request. False when that depends on the url: a wildcard of the
 * pattern where the tree has a segment that only some urls have. A parameter of the pattern where
 * the tree has such a segment is left to guards, when given: by index of the segment, the values
 * of the parameter for which the handlers are others */
function collectHandlers(node, segments, at, handlers, guards) {
    if (at === segments.length) {
        if (node.handler !== null) handlers.push(node.handler);
        return true;
    }
    const segment = segments[at];
    const wildcard = segment === '*';
    const parameter = segment === ':';
    /* of the static children, a static segment has those of its name */
    const children = wildcard || parameter ? node.children : childrenFor(node, segment);
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const kind = child.kind;
        if (kind === 2) {
            if (child.handler !== null) handlers.push(child.handler);
        } else if (wildcard) {
            return false;
        } else if (parameter && kind === 0) {
            if (guards === null || !PLAIN.test(child.name)) return false;
            let names = guards.get(at);
            if (names === undefined) guards.set(at, names = new Set());
            if (reaches(child, segments, at + 1)) names.add(child.name);
        } else if (parameter || kind === 0 || segment.length !== 0) {
            if (!collectHandlers(child, segments, at + 1, handlers, guards)) return false;
        }
    }
    return true;
}

/* Where the path begins in request.url: past "http://" or "https://" and the host. With a Host header that is none
 * (empty, "?", "a/b"), Bun gives the path alone */
const pathStart = (url) => (url.charCodeAt(0) === 47 ? 0 : url.indexOf('/', 8));

class HttpRequest {
    /* A static route has its URL and segments ahead of time. For parameters, null means
     * Bun matched the route, undefined means runHandlers kept the bounds. */
    constructor(request, url, segments) {
        this._request = request;
        this._url = url;
        this._segments = segments;
        /* null until the url is read, undefined when it has none */
        this._query = null;
        /* parametersOf() the pattern of the handler that is running */
        this._pattern = null;
        this._yield = false;
    }

    /* request.url is the costly part of a request: read when it is asked for */
    _parse() {
        const url = this._request.url;
        const start = pathStart(url);
        const query = url.indexOf('?', start);
        this._query = query === -1 ? undefined : url.slice(query + 1);
        return query === -1 ? url.slice(start) : url.slice(start, query);
    }

    /* as with the addon, the request is gone once its handlers have returned */
    _live() {
        const request = this._request;
        if (request === null) throw new Error(REQ_INVALID);
        return request;
    }

    getHeader(lowerCaseKey) {
        const headers = this._live().headers;
        const key = text(lowerCaseKey);
        /* as the addon, which compares the key as it is with lower case names: a key with an upper case
         * letter, or one that is no header name, matches none (Bun's get() matches the first, throws on the second) */
        if (key !== key.toLowerCase()) return '';
        try {
            return headers.get(key) ?? '';
        } catch {
            return '';
        }
    }

    getParameter(index) {
        this._live();
        const pattern = this._pattern;
        /* a name, or a number made an unsigned integer as the addon does (1.5 is 1) */
        if (typeof index !== 'number') index = pattern.names?.[text(index)];
        else index >>>= 0;
        const at = pattern.at[index];
        if (at === undefined) return '';
        if (this._segments) return this._segments[at];
        const url = this.getUrl();
        if (this._segments === undefined) return url.slice(bounds[2 * index], bounds[2 * index + 1]);
        /* a route that Bun matched: cut out the one segment rather than split the url */
        let start = 0;
        for (let i = 0; i < at; i++) {
            start = url.indexOf('/', start) + 1;
            if (start === 0) return undefined;
        }
        const end = url.indexOf('/', start);
        return end === -1 ? url.slice(start) : url.slice(start, end);
    }

    getUrl() {
        this._live();
        return this._url ??= this._parse();
    }

    getMethod() {
        const method = this._live().method;
        /* toLowerCase() makes a new string each time, the usual methods need none */
        switch (method) {
            case 'GET': return 'get';
            case 'POST': return 'post';
            case 'PUT': return 'put';
            case 'DELETE': return 'delete';
            case 'PATCH': return 'patch';
            case 'HEAD': return 'head';
            case 'OPTIONS': return 'options';
        }
        return method.toLowerCase();
    }

    getCaseSensitiveMethod() {
        return this._live().method;
    }

    getQuery(key) {
        this._live();
        if (this._query === null) this._parse();
        if (key === undefined || this._query === undefined) return this._query;
        return queryValue(this._query, key);
    }

    forEach(cb) {
        callback(cb);
        this._live().headers.forEach((value, key) => cb(key, value));
    }

    /* what forEach gives, in one array: the values as the runtime gives them, not converted */
    getHeaders() {
        const headers = [];
        this._live().headers.forEach((value, key) => headers.push(key, value));
        return headers;
    }

    /* for the Express layer: Bun's Headers, which stay when the request has gone */
    getBunHeaders() {
        return this._live().headers;
    }

    getJoinedHeaders() {
        return this.getHeaders().join('\0');
    }

    getFullUrl() {
        /* unread, the path and the query are cut out in one piece: the Express layer asks for no more of every request */
        if (this._url === null) {
            const whole = this._live().url;
            return whole.slice(pathStart(whole));
        }
        const url = this.getUrl();
        if (this._query === null) this._parse();
        return this._query === undefined ? url : url + '?' + this._query;
    }

    /* the version is not known: Bun.serve does not tell it */
    isAncient() {
        this._live();
        return false;
    }

    /* what of the body is here is not known before it is read: onData reads it */
    getBody(target) {
        const request = this._live();
        if (target !== undefined && !ArrayBuffer.isView(target)) throw new TypeError('uWS.HttpRequest.getBody takes a TypedArray or DataView to copy the body into, or nothing.');
        if (request.body !== null) return undefined;
        if (declaredLength(request) > 0 || request.headers.has('transfer-encoding')) warnOnce(BODY_LEFT_OUT);
        return target === undefined ? new ArrayBuffer(0) : 0;
    }

    setYield(_yield) {
        this._live();
        this._yield = _yield;
        return this;
    }
}

/* Kept once what came with the head of a request is here: Bun hands it over after the handler has returned, and tells
 * nobody. Up to 16 requests of a turn share one, so that their bodies are read one after the other: with one for each
 * a POST costs up to a third more CPU time, and more at once gain nothing while their answers wait for each other */
let arrival = null;
let arriving = 0;
const arrived = () => {
    if (arriving === 0) {
        arrival = new Promise((resolve) => setImmediate(() => {
            arriving = 0;
            resolve();
        }));
    }
    arriving = (arriving + 1) % BODIES_AT_ONCE;
    return arrival;
};

class HttpResponse {
    /* head is whether the request is HEAD: its answer has no body, whatever is written */
    constructor(request, server, app, head) {
        this._request = request;
        this._server = server;
        this._app = app;
        this._head = head;
        /* 0 until a status is written, which is 200 then */
        this._status = 0;
        this._headers = undefined;
        /* responded, upgraded, closed or aborted: nothing more can be done with it */
        this._done = false;
        this._onAborted = null;
        /* the answer, while the handlers run. Once fetch has returned a promise, _resolve takes it */
        this._response = undefined;
        this._resolve = null;
    }

    _open() {
        if (this._done) throw new Error(RES_INVALID);
    }

    _respond(response) {
        if (this._app._keepAlive !== undefined && !this._unannounced && response !== UPGRADED) this._app._announce(response, this._request);
        if (this._resolve === null) this._response = response;
        else this._resolve(response === UPGRADED ? undefined : response);
    }

    /* Bun closes a connection that is silent for as long as its server was started with. The addon does so only
     * while it is the client's turn: not while the app works on the answer, or has nothing to write for now */
    _idle(seconds) {
        if (seconds === (this._seconds ?? this._app._servedSeconds)) return;
        this._seconds = seconds;
        this._server.timeout(this._request, seconds);
    }

    /* it is the client's turn, to send more of its body or to take more of the answer */
    _wait() {
        this._idle(this._stall ?? this._app._stallSeconds);
    }

    /* nothing more will be written: the connection is the client's again */
    _finish() {
        this._done = true;
        this._idle(this._app._idleSeconds);
    }

    /* The response has ended, and its connection is to be closed. Bun can be told only to do so after the shortest silence */
    _closeSoon() {
        this._closing = true;
        this._idle(1);
    }

    /* The end of a body in parts, once the client has taken them: Bun takes no time for the idle connection after it.
     * One that is to close has the shortest there is, as its head does not say so */
    _endParts() {
        this._idle(this._closing ? 1 : this._app._idleSeconds);
        this._controller.end();
        if (this._ended !== null) this._ended();
    }

    /* The client has not taken all of a body sent in one piece, and Bun tells of it only when the response has ended:
     * the time set last is then that of the idle connection. So it is set anew while the client may take its time */
    _outlast(rest) {
        const idle = this._app._idleSeconds;
        const stall = this._stall ?? this._app._stallSeconds;
        if (stall !== 0) this._idle(Math.max(stall, idle));
        if (stall !== 0 || idle === 0) return rest;
        const again = setInterval(() => this._server.timeout(this._request, idle), LOOK_SECONDS * 1000);
        again.unref();
        return rest.then(() => clearInterval(again));
    }

    /* Appending to the headers of the Response is cheaper on Bun than a headers array in its init,
     * and gives the same headers */
    _make(body) {
        const status = this._status;
        const lines = this._lines;
        let begun = 0;
        let response;
        if (lines === null) {
            response = status === 0 || status === 200 ? new Response(body) : new Response(body, templateOf(status));
        } else {
            begun = lines.pairs.length;
            /* The lines and the tag, and nothing else. The tag is written to the template, right before each answer is taken from
             * it: written to the new Response it would make Bun build an object for its Headers */
            const isTagged = this._tag !== null && this._headers.length === begun + 1;
            const template = templateWith(lines.pairs, isTagged ? lines.tagged : lines.templates, status);
            if (isTagged) {
                template.headers.set('ETag', this._tag);
                begun++;
            }
            response = new Response(body, template.response);
            for (let i = 0; i < lines.own.length; i++) {
                const { at, isAdded } = lines.own[i];
                const [name, value] = this._headers[at];
                if (isAdded) response.headers.append(name, value);
                else response.headers.set(name, value);
            }
        }
        if (this._headers !== undefined && this._headers.length !== begun) appendAll(response.headers, this._headers, begun);
        return this._head && !this._dateless ? dated(response) : response;
    }

    /* A body in parts is a direct stream. Bun asks for it when it has the Response, once the handler
     * has returned: what is written until then waits. An answer without a body is all head, which end()
     * sends: the addon ends such a head only then, so a close() before it sends no answer. Bun cannot be
     * made to take back a head it has */
    _begin() {
        if (this._head || BODILESS.has(this._status)) {
            this._controller = NOWHERE;
            return;
        }
        this._respond(this._make(new ReadableStream({
            type: 'direct',
            pull: (controller) => this._pull(controller),
            cancel: () => this._abort(),
        })));
        this._waiting = [];
    }

    _pull(controller) {
        const waiting = this._waiting;
        /* closed meanwhile. An error without a reason resets the connection and is not reported */
        if (waiting === null) return Promise.reject();
        this._waiting = null;
        this._controller = controller;
        const full = this._blocked;
        this._blocked = false;
        for (let i = 0; i < waiting.length; i++) this._send(waiting[i]);
        if (this._closing !== undefined && !this._blocked) {
            this._endParts();
            return undefined;
        }
        return new Promise((resolve, reject) => {
            this._ended = resolve;
            this._failed = reject;
            if (full && !this._blocked) this._drained();
        });
    }

    /* Sent at once, and so chunked: without the flush Bun sends what it has got at the end, with its length */
    _send(chunk) {
        const written = this._controller.write(chunk);
        this._controller.flush();
        /* a promise when the socket takes no more */
        if (written instanceof Promise && !this._blocked) {
            this._blocked = true;
            this._wait();
            written.then(() => this._drained());
        }
    }

    _drained() {
        this._blocked = false;
        if (this._done) {
            if (this._closing !== undefined) this._endParts();
            return;
        }
        this._idle(0);
        if (this._onWritable !== null) {
            try {
                this._onWritable(this._offset);
            } catch (e) {
                uncaught(e);
            }
        }
        /* with nothing left to offer, an app may not have called tryEnd() again */
        if (this._allTried && !this._done && !this._blocked) this.end();
    }

    _part(chunk) {
        if (this._waiting === null) {
            this._send(chunk);
            return;
        }
        /* a copy: the caller may reuse its buffer once the call returns */
        this._waiting.push(typeof chunk === 'string' ? chunk : new Uint8Array(chunk));
        this._waitingSize += chunk.length;
        this._blocked = this._waitingSize >= STREAM_HIGH_WATER_MARK;
    }

    /* Bun sends a length only with a body that is all there, so the parts of one that is not large are
     * kept until they are. If the last one takes its time, the client gets them as they come, chunked */
    _hold(chunk) {
        if (this._held === null) {
            this._held = [];
            this._holding = setTimeout(() => this._release(), HOLD_MS);
        }
        this._held.push(Buffer.from(chunk));
    }

    _release() {
        const held = this._held;
        if (held === null) return;
        this._held = null;
        clearTimeout(this._holding);
        this._begin();
        for (let i = 0; i < held.length; i++) this._part(held[i]);
    }

    /* answer is that of a request that did not come in */
    _abort(answer) {
        this._closing = undefined;
        if (this._done) return;
        this._done = true;
        this._waiting = null;
        this._held = null;
        if (this._onAborted !== null) {
            try {
                this._onAborted();
            } catch (e) {
                uncaught(e);
            }
        }
        /* for who reads the body, which ends here */
        if (this._lost !== null) this._lost();
        if (this._resolve !== null) this._resolve(answer ?? this._refusal());
    }

    /* The request did not come in within its time: 408, as uWS, or where the answer has begun its connection is closed */
    _late() {
        this._abort(this._headOut() ? undefined : requestTimeout());
        if (this._failed !== null) this._failed();
    }

    /* Closes the connection without an answer. Bun answers HEAD without a look at the body: such a
     * request is left to the shortest timeout there is, up to 4 seconds */
    _refusal() {
        if (!this._head) return closedResponse();
        this._server.timeout(this._request, 1);
        return new Promise(() => {});
    }

    writeStatus(status) {
        this._open();
        this._setCode(codeOf(text(status), WRITE_STATUS_INVALID));
        return this;
    }

    /* the first one stays, as with the addon, which has sent it: a header before it has sent 200 */
    _setCode(code) {
        if (this._status === 0 && this._headers === undefined) this._status = code;
    }

    /* the head is out, for the addon, once a body is under way: nothing more goes into it */
    _headOut() {
        return this._waiting !== null || this._controller !== null || this._held !== null;
    }

    writeHeader(key, value) {
        this._open();
        if (!this._headOut()) (this._headers ??= []).push([text(key), headerValue(value)]);
        return this;
    }

    write(chunk) {
        this._open();
        if (typeof chunk !== 'string') chunk = bytes(chunk);
        if (this._total !== null) chunk = this._within(chunk);
        if (this._held !== null) this._release();
        else if (this._controller === null && this._waiting === null) {
            /* an empty write begins no body, as with the addon: end() then sends the body with its length */
            if (chunk.length === 0) return true;
            this._beginParts();
        }
        if (chunk.length !== 0) this._part(chunk);
        return !this._blocked;
    }

    /* The app's own goes as it is */
    _beginParts() {
        if (this._head && NAMES_LENGTH && !this._headers?.some(isFraming)) this.writeHeader('transfer-encoding', 'chunked');
        this._begin();
    }

    /* starts a body in parts. Bun sends the head with the first of them, not ahead of it */
    beginWrite() {
        this._open();
        if (this._held !== null) this._release();
        else if (this._controller === null && this._waiting === null) this._beginParts();
        return this;
    }

    end(body, closeConnection) {
        this._open();
        if (typeof body !== 'string' && body !== undefined) body = bytes(body);
        if (this._total !== null) {
            body = this._within(body ?? '');
            if (this._offset < this._total) {
                this._leaveOpen(body);
                return this;
            }
        }
        if (this._waiting !== null || (this._controller !== null && this._controller !== NOWHERE)) {
            if (body !== undefined && body.length !== 0) this._part(body);
            this._done = true;
            this._closing = !!closeConnection;
            if (this._controller !== null && !this._blocked) this._endParts();
            return this;
        }
        /* the head of an answer without a body, kept since write() */
        if (this._controller === NOWHERE) body = undefined;
        const inParts = this._held !== null;
        if (inParts) {
            if (body !== undefined) this._hold(body);
            clearTimeout(this._holding);
            body = Buffer.concat(this._held);
            this._held = null;
        }
        /* not where a head or the client has said so, as the addon: a client's Connection value of 5 characters */
        if (closeConnection && !this._closes && this._request.headers.get('connection')?.length !== 5) this.writeHeader('connection', 'close');
        if (body !== undefined && !this._head && !BODILESS.has(this._status) && (this._outlasts(body) || this._isLate(body) || ((inParts || isMarkup(body)) && !this._headers?.some(isType)))) {
            /* a copy of bytes that are the caller's: they are sent once the handler has returned */
            body = untyped(inParts || typeof body === 'string' ? body : new Uint8Array(body), (rest) => this._outlast(rest));
        }
        const response = this._make(body);
        this._finish();
        this._respond(response);
        return this;
    }

    /* whether the client may take longer for a body than its connection may be idle: one that it takes at once has no
     * need of it */
    _outlasts(body) {
        return body.length > WHOLE_BODY_LIMIT && (this._stall ?? this._app._stallSeconds) !== this._app._idleSeconds;
    }

    /* a body that is sent faster as a stream, which goes in one piece with the head. Not one without a type, which Bun
     * gives a body that is no stream, in other letters and another place than a field of the app. A character has up to 3 bytes */
    _isLate(body) {
        return this._resolve !== null && body.length > LATE_BODY_WHOLE / 3 && Buffer.byteLength(body) > LATE_BODY_WHOLE
            && this._headers !== undefined && this._headers.some(isType);
    }

    /* Bun.serve sends no trailers: they are checked as the addon checks them, and left out */
    endWithTrailers(body, lines, closeConnection) {
        this._open();
        headerLines(lines);
        return this.end(body, closeConnection);
    }

    /* Status and header lines in one call, both read before any is taken */
    writeHead(status, lines, closeConnection) {
        this._open();
        const line = status === undefined ? undefined : headText(status);
        const read = linesOf(lines);
        this._writeHead(line === undefined ? undefined : codeOf(line, STATUS_INVALID), read, closeConnection);
        return this;
    }

    /* The head of writeHead() and respond(), read already, as the addon writes it: where the connection is
     * to close (told so now or by a head before) the lines say so, unless they have a Connection field.
     * The status is written then, 200 if there is none. The addon says so also to a client that asked to
     * close, which Bun closes too: reading that header would make Bun build the request's Headers for
     * every answer. tag is that of respondWithETag(), the last of the lines. values: see linesOfFields() */
    _writeHead(code, lines, closeConnection, tag, values) {
        if (code !== undefined) this._setCode(code);
        else if (this._status === 0) this._status = 200;
        const pairs = values === undefined ? lines.pairs : withValues(lines, values);
        const closes = closeConnection || this._closes;
        if (closes) this._closes = true;
        if (this._headOut()) return;
        if (this._headers === undefined) {
            if (lines.templates !== null) {
                this._lines = lines;
                if (tag !== undefined && !pairs.some(isTag)) this._tag = tag;
            }
            /* a copy: the lines are kept for other answers */
            if (pairs.length !== 0) this._headers = values === undefined ? pairs.slice() : pairs;
        } else {
            this._headers.push(...pairs);
        }
        if (tag !== undefined) (this._headers ??= []).push(['ETag', tag]);
        if (closes && !pairs.some(isConnection)) (this._headers ??= []).push(['connection', 'close']);
    }

    /* Bun.serve sends no interim response: the arguments are checked as the addon checks them, and
     * nothing is sent */
    writeInterim(status, lines) {
        this._open();
        if (status === undefined) throw new Error('An interim response needs a status, as "103 Early Hints".');
        const interim = headText(status);
        headerLines(lines);
        if (!INTERIM_STATUS.test(statusOf(interim, STATUS_INVALID))) throw new RangeError(INTERIM_INVALID);
        return this;
    }

    /* Status, header lines and body in one call, which the addon corks: all are read before any is taken */
    respond(status, lines, body, closeConnection) {
        this._open();
        const line = status === undefined ? undefined : headText(status);
        const read = linesOf(lines);
        const code = line === undefined ? undefined : codeOf(line, STATUS_INVALID);
        if (typeof body !== 'string' && body !== undefined) body = bytes(body);
        this._writeHead(code, read, closeConnection);
        return body === undefined ? this.endWithoutBody(undefined, closeConnection) : this.end(body, closeConnection);
    }

    /* The response with length bytes of the file from offset on as its body: a slice of Bun.file(), which Bun
     * sends with sendfile() over TCP. Only where Bun sends the head as it is written: with a Content-Type, as Bun
     * takes one from the name of a file and makes a slice without one 206; of a type to which Bun adds no
     * Content-Disposition, or with one; and not to a Range, which Bun applies to a whole file, unless it is 206.
     * Bun opens the path again to send it, and tells nothing of the end: the callback is told once Bun has it */
    respondWithFile(status, lines, path, offset, length, closeConnection, cb) {
        /* read first, as the addon reads them */
        offset = lengthOf(offset, OFFSET_INVALID);
        length = lengthOf(length, LENGTH_INVALID);
        callback(cb);
        this._open();
        const line = status === undefined ? undefined : headText(status);
        const read = linesOf(lines);
        const { pairs } = read;
        const code = line === undefined ? undefined : codeOf(line, STATUS_INVALID);
        if (this._headOut() || this._headers?.some(isCoding)) return false;
        /* the status that is sent: the first one written, or 200 once a header was */
        const sent = this._status || (this._headers === undefined && code !== undefined ? code : 200);
        const head = this._headers === undefined ? pairs : [...this._headers, ...pairs];
        const type = head.find(isType)?.[1];
        if (!this._head && !BODILESS.has(sent) && (type === undefined || !(INLINE.test(type) || head.some(isDisposition))
            || (sent !== 206 && this._request.headers.has('range')))) return false;
        checkFile(path, offset + length);
        this._writeHead(code, read, closeConnection);
        if (this._head) {
            this.endWithoutBody(length, closeConnection);
        } else if (BODILESS.has(this._status)) {
            this.end(undefined, closeConnection);
        } else {
            const response = new Response(Bun.file(path).slice(offset, offset + length), templateOf(this._status));
            /* the type of the head alone, where it is in the head: Bun gave the body the one of its name */
            response.headers.delete('content-type');
            appendAll(response.headers, this._headers);
            this._finish();
            this._respond(response);
        }
        cb(true);
        return true;
    }

    /* respond() with the entity tag of the body as the last of the header lines, or a 304 without the body when
     * noneMatch asks for it; returns the tag, or for the 304 what tells it, as the addon does. The head is read first,
     * then the body, as the addon reads them: undefined is no body to tag */
    respondWithETag(status, lines, body, weak, closeConnection, fast, noneMatch) {
        this._open();
        const line = status === undefined ? undefined : headText(status);
        const read = linesOf(lines);
        const code = line === undefined ? undefined : codeOf(line, STATUS_INVALID);
        const tag = etag(body ?? null, weak, fast);
        if (noneMatch !== undefined && typeof noneMatch !== 'string') noneMatch = Buffer.from(bytes(noneMatch)).toString();
        if (noneMatch !== undefined && isAsked(noneMatch, tag)) {
            this._writeHead(304, { pairs: read.pairs.filter((pair) => !isType(pair)), templates: null }, closeConnection, tag);
            this.endWithoutBody(undefined, closeConnection);
            return noneMatch === tag ? 1 : tag === `W/${noneMatch}` ? 2 : [tag];
        }
        if (typeof body !== 'string') body = bytes(body);
        this._writeHead(code, read, closeConnection, tag);
        this.end(BODILESS.has(this._status) ? undefined : body, closeConnection);
        return tag;
    }

    /* respondWithETag(), or respond() where weak is undefined, for the Express layer. head: its fields, for linesOfFields(),
     * and the lines that come of them. values: those of this response. Nothing was written before */
    respondWithFields(status, head, values, body, weak, fast) {
        this._open();
        const code = status === undefined ? undefined : codeOf(headText(status), STATUS_INVALID);
        const tag = weak === undefined ? undefined : etag(body ?? null, weak, fast);
        if (typeof body !== 'string') body = bytes(body);
        this._writeHead(code, head.lines ??= linesOfFields(head.fields), false, tag, values);
        this.end(tag !== undefined && BODILESS.has(this._status) ? undefined : body);
        return tag;
    }

    /* Bun writes a Date on every response but the answer to HEAD, which has it from _make() */
    omitDate() {
        this._open();
        this._dateless = true;
        return this;
    }

    omitKeepAlive() {
        this._open();
        this._unannounced = true;
        return this;
    }

    setStall(seconds) {
        this._open();
        if (!isSeconds(seconds)) throw new RangeError(STALL_INVALID);
        this._stall = timeoutOf(seconds);
        return this;
    }

    endWithoutBody(reportedContentLength, closeConnection) {
        /* read first, as the addon reads it: its valueOf may end the response */
        if (reportedContentLength !== undefined) reportedContentLength = lengthOf(reportedContentLength, REPORTED_INVALID);
        this._open();
        if (reportedContentLength !== undefined) this.writeHeader('content-length', String(reportedContentLength));
        /* It sends no length with a Transfer-Encoding, so not where the app has given one */
        else if (this._head && NAMES_LENGTH && !this._headers?.some(isFraming)) this.writeHeader('transfer-encoding', 'chunked');
        return this.end(undefined, closeConnection);
    }

    /* Takes the whole chunk, where the addon may take a part of it: getWriteOffset() says so, which
     * is what a caller resumes from in onWritable(). As with the addon, the response is not done while
     * the last part waits for the client, who may leave: that is an abort */
    tryEnd(fullBodyOrChunk, totalSize) {
        /* read first, as the addon reads it: its valueOf may end the response */
        totalSize = totalSize === undefined ? 0 : lengthOf(totalSize, TOTAL_INVALID);
        this._open();
        const chunk = typeof fullBodyOrChunk === 'string' ? fullBodyOrChunk : bytes(fullBodyOrChunk);
        if (this._total === null) {
            /* the whole body, or, after write(), the end of one in chunks */
            if (chunk.length >= totalSize || this._waiting !== null || this._controller !== null) {
                this.end(chunk);
                return [true, true];
            }
            /* an answer without a body is all there with its first part, as with the addon. HEAD says the total */
            if (this._head || BODILESS.has(this._status)) {
                if (this._head && !this._headers?.some(isFraming)) this.writeHeader('content-length', String(totalSize));
                this.end();
                return [true, true];
            }
            this._total = totalSize;
            /* the parts go chunked where the app said so, as with the addon */
            if (totalSize > WHOLE_BODY_LIMIT || this._headers?.some(isCoding)) this._begin();
        }
        const part = this._within(chunk);
        if (this._waiting === null && this._controller === null) this._hold(part);
        else if (part.length !== 0) this._part(part);
        this._allTried = this._offset === this._total;
        const done = this._allTried && !this._blocked;
        if (done) this.end();
        return [!this._blocked, done];
    }

    /* After a first tryEnd() that did not end it, the body is as long as its total, as the head of the
     * addon says: what goes beyond is left out */
    _within(chunk) {
        if (typeof chunk === 'string') chunk = Buffer.from(chunk);
        const room = this._total - this._offset;
        if (chunk.length > room) chunk = chunk.subarray(0, room);
        this._offset += chunk.length;
        return chunk;
    }

    /* An end short of that total: what there is goes out, and the response stays open until it times
     * out, so that a client sees a short body, as with the addon */
    _leaveOpen(body) {
        if (this._held !== null) this._release();
        if (body.length !== 0) this._part(body);
        this._done = true;
        this._wait();
    }

    close() {
        this._open();
        this._abort();
        if (this._failed !== null) this._failed();
        if (this._resolve === null) this._response = this._refusal();
        return this;
    }

    getWriteOffset() {
        this._open();
        return this._offset;
    }

    onWritable(handler) {
        this._open();
        this._onWritable = callback(handler);
        return this;
    }

    onAborted(handler) {
        this._open();
        this._onAborted = callback(handler);
        return this;
    }

    onData(handler) {
        this._open();
        const reads = this._onData !== null;
        this._onData = callback(handler);
        if (!reads) this._read();
        return this;
    }

    /* told how much may follow: the largest number of 64 bits where the length is not known */
    onDataV2(handler) {
        const length = declaredLength(this._request);
        let left = length >= 0 ? BigInt(length) : 2n ** 64n - 1n;
        return this.onData((chunk, isLast) => {
            if (length >= 0) left -= BigInt(chunk.byteLength);
            handler(chunk, isLast ? 0n : left);
        });
    }

    /* the body, for the handler that onData() was given last */
    _read() {
        const request = this._request;
        const length = declaredLength(request);
        this._receiving = true;
        if (length <= (this._collects ? WHOLE_BODY_LIMIT : PACKET)) {
            this._awaitBody();
            /* Asked for here, the body comes before Bun reads on. So the answer can be out when Bun comes to a request
             * behind it in the same packet: it closes the connection at one that finds an answer pending. Not
             * request.body first: making that stream costs more than the read. A request without a body reads as
             * empty. One that fails is reported by onAborted() */
            request.arrayBuffer().then((body) => {
                if (body.byteLength === 0 && length > 0) warnOnce(BODY_LEFT_OUT);
                this._receive(body.byteLength === 0 ? EMPTY : body, true);
            }, () => this._readNoFurther());
        } else if (length <= WHOLE_BODY_LIMIT) {
            arrived().then(() => this._arrive());
        } else if (request.body === null) {
            if (length > 0 || request.headers.has('transfer-encoding')) warnOnce(BODY_LEFT_OUT);
            queueMicrotask(() => this._receive(EMPTY, true));
        } else {
            this._readParts(length).catch(() => this._readNoFurther());
        }
    }

    /* The rest of the body does not come: the client has left, which _abort() tells, or Bun drops it once the answer is
     * out, which only who reads it has to know */
    _readNoFurther() {
        if (this._done && this._lost !== null) this._lost();
    }

    /* The body in one piece if it is here: a stream of it costs more than all else. Nothing in Bun tells whether it is,
     * and one that is read whole is not read in parts any more. So a copy of the request is read whole, and where that
     * has to wait the body is read as it comes */
    _arrive() {
        if (this._done) return this._readNoFurther();
        const whole = this._request.clone().arrayBuffer();
        if (Bun.peek.status(whole) === 'fulfilled') {
            const body = Bun.peek(whole);
            /* that of a GET, HEAD or TRACE */
            if (body.byteLength === 0) warnOnce(BODY_LEFT_OUT);
            this._receive(body, true);
        } else {
            whole.catch(() => {});
            this._readParts(declaredLength(this._request)).catch(() => this._readNoFurther());
        }
    }

    /* it is the client's turn, for as long as it has to send a request */
    _awaitBody() {
        this._wait();
        if (this._app._requestSeconds !== 0) this._app._expect(this);
    }

    /* each chunk as it comes. The last one is known by the length, where there is none an empty one follows */
    async _readParts(left) {
        this._awaitBody();
        for await (const chunk of this._request.body) {
            /* paused while this one was on its way */
            if (this._paused !== null) await this._paused;
            left -= chunk.byteLength;
            this._receive(arrayBuffer(chunk), left === 0);
            /* paused by its handler: Bun is not asked for more meanwhile */
            if (this._paused !== null) await this._paused;
        }
        if (left !== 0) this._receive(EMPTY, true);
    }

    _receive(chunk, isLast) {
        if (isLast) {
            this._receiving = false;
            if (this._at !== -1) this._app._came(this);
        }
        try {
            this._onData(chunk, isLast);
        } catch (e) {
            uncaught(e);
        }
        /* the app has it all and answers later */
        if (isLast && !this._done) this._idle(0);
    }

    /* null as soon as there is more than maxSize: the rest is not kept */
    collectBody(maxSize, handler) {
        /* read first, as the addon reads it. Infinity is no limit */
        if (!(+maxSize >= 0)) throw new RangeError(MAX_SIZE_INVALID);
        this._open();
        callback(handler);
        const chunks = [];
        let size = 0;
        this._collects = true;
        return this.onData((chunk, isLast) => {
            if (size > maxSize) return;
            size += chunk.byteLength;
            if (size > maxSize) {
                chunks.length = 0;
                handler(null);
            } else if (!isLast) {
                chunks.push(new Uint8Array(chunk));
            } else if (chunks.length === 0) {
                handler(chunk);
            } else {
                handler(arrayBuffer(Buffer.concat([...chunks, new Uint8Array(chunk)])));
            }
        });
    }

    /* Of the body alone: no chunk comes until resume(). The end of the response ends the pause as Bun
     * ends it: what is left of the body is dropped, and the next request read. Read on, it would let
     * Bun read a request behind it while the response is still sent, and Bun closes the connection
     * then (it answers no request behind one that is pending) */
    pause() {
        this._open();
        if (this._paused === null) {
            this._paused = new Promise((resolve) => { this._unpause = resolve; });
            this._idle(0);
        }
        return this;
    }

    resume() {
        this._open();
        if (this._paused !== null) {
            this._paused = null;
            this._unpause();
            if (this._receiving) this._wait();
        }
        return this;
    }

    getRemoteAddress() {
        this._open();
        const address = this._server.requestIP(this._request);
        return address === null ? EMPTY : addressBytes(address.address);
    }

    getRemoteAddressAsText() {
        this._open();
        const address = this._server.requestIP(this._request);
        return address === null ? encoder.encode('').buffer : addressBuffer(address.address);
    }

    getRemotePort() {
        this._open();
        const address = this._server.requestIP(this._request);
        return address === null ? 0 : address.port;
    }

    /* For the Express layer: requestIP() takes over a microsecond, and gives address and port at once. Also for a
     * response that is over: Bun knows the client of its request a little longer, then says null */
    [Symbol.for('uWS.requestIP')]() {
        const peer = this._server.requestIP(this._request);
        if (peer !== null && peer.family !== 'IPv4' && isUnlikeNode(peer.address)) peer.address = addressText(peer.address);
        return peer;
    }

    getProxiedRemoteAddress() {
        this._open();
        return EMPTY;
    }

    getProxiedRemoteAddressAsText() {
        this._open();
        return EMPTY;
    }

    getProxiedRemotePort() {
        this._open();
        return 0;
    }

    /* context is what the upgrade handler of ws() got: the behavior of its route */
    upgrade(userData, secWebSocketKey, secWebSocketProtocol, secWebSocketExtensions, context) {
        this._open();
        if (context === undefined) throw new Error(UPGRADE_ARGUMENTS);
        if (text(secWebSocketKey).length !== 24) throw new TypeError(UPGRADE_KEY);
        if (!contexts.has(context)) throw new TypeError(UPGRADE_CONTEXT);
        /* once a body is under way, this is no upgrade: the response is ended instead, as with the addon */
        if (this._headOut()) {
            this.end();
            return;
        }
        const protocol = secWebSocketProtocol ? text(secWebSocketProtocol).split(',')[0].trim() : '';
        if (protocol) this.writeHeader('sec-websocket-protocol', protocol);
        const upgraded = this._server.upgrade(this._request, {
            data: { behavior: context, userData, ws: null, port: this.getRemotePort(), server: this._server, servers: siblings.get(this._server) },
            headers: this._headers && appendAll(new Headers(), this._headers),
        });
        this._done = true;
        this._respond(upgraded ? UPGRADED : this._refusal());
    }

    cork(cb) {
        this._open();
        callback(cb)();
        return this;
    }
}

/* of the body that write() and tryEnd() start, of the one that onData() reads, and of a head that closes the
 * connection or goes without a date: most responses have none of these, so they are defaults the constructor
 * does not set */
HttpResponse.prototype._closes = false;
/* the lines that _headers begins with, where they are kept: see linesOf() */
HttpResponse.prototype._lines = null;
/* the tag behind them, for _make(): _headers has it too */
HttpResponse.prototype._tag = null;
HttpResponse.prototype._dateless = false;
HttpResponse.prototype._controller = null;
HttpResponse.prototype._waiting = null;
HttpResponse.prototype._waitingSize = 0;
HttpResponse.prototype._held = null;
HttpResponse.prototype._holding = null;
HttpResponse.prototype._ended = null;
HttpResponse.prototype._failed = null;
HttpResponse.prototype._lost = null;
HttpResponse.prototype._offset = 0;
HttpResponse.prototype._total = null;
HttpResponse.prototype._allTried = false;
HttpResponse.prototype._closing = undefined;
HttpResponse.prototype._onWritable = null;
HttpResponse.prototype._blocked = false;
/* the time the connection has, where it was set for this response, and that of setStall() */
HttpResponse.prototype._seconds = undefined;
HttpResponse.prototype._stall = undefined;
HttpResponse.prototype._unannounced = false;
HttpResponse.prototype._onData = null;
HttpResponse.prototype._receiving = false;
HttpResponse.prototype._collects = false;
/* where it is among the requests that are expected, see _expect() of the app, and for how many seconds at least */
HttpResponse.prototype._at = -1;
HttpResponse.prototype._expected = 0;
HttpResponse.prototype._paused = null;
HttpResponse.prototype._unpause = null;

/* the socket whose message handler runs: Bun has corked it for the handler already */
let corked = null;

/* What a behavior of ws() is called with: the user data of upgrade() is copied onto it, as it is by the addon */
class WebSocket {
    #socket;
    #fragments;
    #subscriber = false;

    constructor(socket) {
        this.#socket = socket;
    }

    /* null on close */
    _set(socket) {
        this.#socket = socket;
    }

    #live() {
        if (this.#socket === null) throw new Error(WS_INVALID);
        return this.#socket;
    }

    /* 1 sent, 0 buffered as there is backpressure, 2 dropped. Bun tells the bytes it sent, which are none
     * of an empty message, too */
    #sent(result, message, isBinary) {
        if (result > 0) return 1;
        if (result === -1) return 0;
        if ((message.byteLength ?? message.length) === 0) return 1;
        this.#socket.data.behavior.dropped?.(this, typeof message === 'string' ? arrayBufferOf(message) : arrayBuffer(bytes(message)), !!isBinary);
        return 2;
    }

    send(message = '', isBinary, compress) {
        const socket = this.#live();
        return this.#sent(isBinary ? socket.sendBinary(binary(message), compress)
            : socket.sendText(text(message), compress), message, isBinary);
    }

    /* Bun sends a message in one piece only: its fragments are kept until the last one */
    sendFirstFragment(message, isBinary, compress) {
        this.#fragments = { kept: [], isBinary, compress };
        return this.sendFragment(message);
    }

    sendFragment(message) {
        this.#live();
        (this.#fragments ??= { kept: [] }).kept.push(Buffer.from(typeof message === 'string' ? message : bytes(message)));
        return 1;
    }

    sendLastFragment(message) {
        this.sendFragment(message);
        const { kept, isBinary, compress } = this.#fragments;
        this.#fragments = undefined;
        return this.send(Buffer.concat(kept), isBinary, compress);
    }

    getBufferedAmount() {
        return this.#live().getBufferedAmount();
    }

    /* 0 is a close frame without a code, Bun's default is 1000. A code that a close frame may not carry
     * is left out, as the addon leaves it out */
    end(code = 0, shortMessage) {
        const sendable = code >= 1000 && code < 5000 && !(code >= 1004 && code <= 1006) && !(code >= 1015 && code < 3000);
        this.#live().close(sendable ? code >>> 0 : 0, shortMessage === undefined ? undefined : text(shortMessage));
    }

    close() {
        this.#live().terminate();
    }

    ping(message = '') {
        return this.#sent(this.#live().ping(binary(message)), message);
    }

    subscribe(topic) {
        const socket = this.#live();
        const name = topicName(topic);
        const { data } = socket;
        const isTold = data.behavior.subscription != null && !socket.isSubscribed(name);
        socket.subscribe(name);
        this.#subscriber = true;
        if (isTold) {
            (data.topics ??= new Set()).add(name);
            tellSubscription(data, name, 1);
        }
        return true;
    }

    /* Bun's unsubscribe tells whether the socket was subscribed */
    unsubscribe(topic) {
        const socket = this.#live();
        const name = topicName(topic);
        const wasSubscribed = socket.unsubscribe(name);
        if (wasSubscribed && socket.data.topics?.delete(name)) tellSubscription(socket.data, name, -1);
        return wasSubscribed;
    }

    isSubscribed(topic) {
        return this.#live().isSubscribed(topicName(topic));
    }

    getTopics() {
        return this.#live().subscriptions.map((topic) => (topic === EMPTY_TOPIC ? '' : topic));
    }

    /* to all others. As with the addon, one that never subscribed to a topic publishes nothing */
    publish(topic, message, isBinary, compress) {
        const socket = this.#live();
        if (!this.#subscriber) return false;
        const name = topicName(topic);
        const data = frame(message, isBinary);
        const { server, servers } = socket.data;
        let published = socket.publish(name, data, compress) !== 0 || server.subscriberCount(name) > Number(socket.isSubscribed(name));
        for (let i = 0; i < servers.length; i++) {
            if (servers[i] !== server) published = publishTo(servers[i], name, data, compress) || published;
        }
        return published;
    }

    /* Bun calls the message handler with its socket corked already (uWS's cork() of the socket that
     * holds the cork returns at once): cork() of that socket in there only runs cb, without the round
     * trip through Bun's cork */
    cork(cb) {
        const socket = this.#live();
        if (socket === corked) {
            cb();
        } else {
            /* corking another socket uncorks the one of the handler */
            corked = null;
            socket.cork(cb);
        }
        return this;
    }

    /* Bun has none when the subscription handler is told of a close */
    getRemoteAddress() {
        const { remoteAddress } = this.#live();
        return remoteAddress === undefined ? EMPTY : addressBytes(remoteAddress);
    }

    getRemoteAddressAsText() {
        const { remoteAddress } = this.#live();
        return remoteAddress === undefined ? EMPTY : addressBuffer(remoteAddress);
    }

    getRemotePort() {
        return this.#live().data.port;
    }

    getUserData() {
        return this;
    }
}

/* Whether anyone got it. Bun tells the bytes it published, which are none of an empty message, too */
const publishTo = (server, topic, message, compress) => server.publish(topic, message, compress) !== 0 || server.subscriberCount(topic) > 0;

/* the servers of an app by each of them, one for a listen(): a topic is one for all of them */
const siblings = new WeakMap();
/* a server is the listen socket listen() gives. Closed, by us_listen_socket_close or by its app, it has
 * no port, and closing it again does nothing, as with the addon */
const closedServers = new WeakSet();
/* the behaviors of ws(): the contexts that upgrade() takes */
const contexts = new WeakSet();
/* Whether there is such a context, which any app may upgrade with. Until then Bun is given no handlers of WebSockets,
 * as with them it looks at each route of GET twice, and the open servers are kept here with their apps */
let hasSockets = false;
const listening = new Map();
const BEHAVIOR_HANDLERS = ['upgrade', 'open', 'message', 'drain', 'close', 'dropped', 'ping', 'pong', 'subscription'];
const subscribersOf = (servers, topic) => servers.reduce((count, server) => count + server.subscriberCount(topic), 0);

/* the subscription handler gets how many have the topic now and how many had it before */
const tellSubscription = ({ ws, behavior, servers }, topic, change) => {
    const count = subscribersOf(servers, topic);
    behavior.subscription(ws, arrayBufferOf(topic === EMPTY_TOPIC ? '' : topic), count, count - change);
};

/* Bun sends a string as text and anything else as binary */
const binary = (message) => (message instanceof ArrayBuffer ? message : typeof message === 'string' ? encoder.encode(message) : bytes(message));
const frame = (message, isBinary) => (isBinary ? binary(message) : text(message));

/* What Bun says is wrong with a frame, in the words of the addon */
const FRAME_INVALID = 'Received invalid WebSocket frame';
const REASONS = new Map([
    ['Received an incorrectly masked frame', FRAME_INVALID],
    ['Received unexpected RSV1 bit', FRAME_INVALID],
    ['Received unexpected RSV2 or RSV3 bit', FRAME_INVALID],
    ['Received invalid opcode', FRAME_INVALID],
    ['Received continuation frame outside a fragmented message', FRAME_INVALID],
    ['Received new message inside a fragmented message', FRAME_INVALID],
    ['Received fragmented control frame', FRAME_INVALID],
    ['Received too big control frame', FRAME_INVALID],
    ['Received invalid close code', 'Received invalid close payload'],
    ['Received invalid compressed data', 'Received too big message, or other inflation error'],
]);
const TOO_BIG = 'Received too big message';

/* the most that any of the routes allows, the default of the addon without any. 0 is no limit */
const widest = (behaviors, setting, otherwise) => {
    const values = behaviors.map((behavior) => behavior[setting] ?? otherwise);
    return values.length === 0 ? otherwise : values.includes(0) ? 0 : Math.max(...values);
};

/* A route of ws() has settings of its own with the addon. Bun has one set for the server: the widest
 * of all routes, so that none is cut short. A smaller maxPayloadLength is seen to by message() */
const websocketHandlers = (behaviors, maxPayloadLength = widest(behaviors, 'maxPayloadLength', MAX_PAYLOAD_LENGTH)) => ({
    maxPayloadLength,
    idleTimeout: widest(behaviors, 'idleTimeout', 120),
    backpressureLimit: widest(behaviors, 'maxBackpressure', 64 * 1024),
    closeOnBackpressureLimit: behaviors.every((behavior) => behavior.closeOnBackpressureLimit),
    sendPings: behaviors.some((behavior) => behavior.sendPingsAutomatically ?? true),
    perMessageDeflate: behaviors.some((behavior) => behavior.compression),
    open(socket) {
        socket.binaryType = 'arraybuffer';
        const data = socket.data;
        data.ws = Object.assign(new WebSocket(socket), data.userData);
        data.userData = null;
        const minutes = data.behavior.maxLifetime;
        if (minutes > 0) data.lifetime = setTimeout(() => socket.close(1000, 'please reconnect'), minutes * 60000);
        data.behavior.open?.(data.ws);
    },
    message(socket, message) {
        const limit = socket.data.behavior.maxPayloadLength ?? MAX_PAYLOAD_LENGTH;
        if (limit < maxPayloadLength && (typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength) > limit) {
            socket.data.tooBig = true;
            socket.close(1009, TOO_BIG);
            return;
        }
        const handler = socket.data.behavior.message;
        if (handler == null) return;
        corked = socket;
        try {
            if (typeof message === 'string') handler(socket.data.ws, arrayBufferOf(message), false);
            else handler(socket.data.ws, message, true);
        } finally {
            corked = null;
        }
    },
    drain(socket) {
        socket.data.behavior.drain?.(socket.data.ws);
    },
    ping(socket, message) {
        socket.data.behavior.ping?.(socket.data.ws, message);
    },
    pong(socket, message) {
        socket.data.behavior.pong?.(socket.data.ws, message);
    },
    close(socket, code, reason) {
        const { ws, behavior, lifetime, tooBig, topics } = socket.data;
        if (lifetime !== undefined) clearTimeout(lifetime);
        /* Bun has taken the socket from its topics by now */
        topics?.forEach((topic) => {
            try {
                tellSubscription(socket.data, topic, -1);
            } catch (e) {
                uncaught(e);
            }
        });
        ws._set(null);
        behavior.close?.(ws, tooBig ? 1006 : code, arrayBufferOf(code === 1006 ? REASONS.get(reason) ?? reason ?? '' : reason ?? ''));
    },
});

class TemplatedApp {
    /* options are those of SSLApp: App takes none, as with the addon */
    constructor(options) {
        this._options = options;
        /* the trees of use(), of each method and of any() */
        this._early = new Node('', false);
        this._methods = new Map();
        this._any = null;
        /* the handlers of use() by pattern */
        this._uses = new Map();
        /* the patterns Bun matches itself and what _routes() keeps of each */
        this._native = new Map();
        /* the routes Bun is given, and those to compile anew by pattern: null is all of them */
        this._table = {};
        this._stale = null;
        this._locked = false;
        this._behaviors = [];
        /* whether the app has its own any('/*'), or took the one away that answers 404 */
        this._ownDefault = false;
        this._servers = [];
        this._fetch = (request, server) => this._handle(request, server);
        /* what setTimeouts() sets, as Bun takes it, and what the servers were started with: Bun does not change that */
        this._idleSeconds = IDLE_SECONDS;
        this._stallSeconds = IDLE_SECONDS;
        this._requestSeconds = 0;
        this._servedSeconds = undefined;
        this._keepAlive = undefined;
        /* the responses to requests that have not come in, and the timer that looks at them */
        this._coming = [];
        this._looks = null;
    }

    _handle(request, server) {
        const method = request.method;
        /* the host and port of CONNECT, which has no path: Bun refuses any other target of that form itself */
        if (method === 'CONNECT' && !request.url.includes('/')) return badRequest();
        const tree = this._methods.get(method);
        const early = this._early.children.length !== 0;
        /* no handler for the method anywhere: not found, whatever the url, which is not read */
        if (tree === undefined && this._any === null && !early) return this._notFound(request, method === 'HEAD');
        const res = new HttpResponse(request, server, this, method === 'HEAD');
        const req = new HttpRequest(request, null);
        bounds.length = 0;
        let handled;
        try {
            const path = req._url = req._parse();
            /* past the first slash, as the segments are those of path.split('/') from the second on */
            const at = (path.indexOf('/') + 1) || path.length + 1;
            handled = (early && runHandlers(this._early, path, at, res, req))
                || this._route(tree, path, at, res, req)
                || this._route(this._any, path, at, res, req);
        } catch (e) {
            handled = this._threw(res, e);
        }
        return this._answer(res, req, handled);
    }

    /* A pattern is a route of Bun.serve where the handlers the router would call are the same for
     * every url that Bun matches to it: then request.url is not read and the tree is not walked.
     * Which pattern Bun picks among those that match does not matter, only that the url matches it.
     * Where the handlers are others for some values of a parameter, as with "/user/:id" next to
     * "/user/me", the route is for the rest: Bun has the parameters, decoded, at no cost. Those
     * values come through fetch, and so does a value that request.url would not leave in its
     * segment: Bun matches the path as it was sent. Everything else comes through fetch too */
    _routes() {
        const stale = this._stale;
        if (stale === null) {
            this._table = {};
            for (const pattern of this._native.keys()) this._compile(pattern, NATIVE_METHODS);
        } else {
            for (const [pattern, methods] of stale) this._compile(pattern, methods);
        }
        /* while it listens, only what a change may reach is compiled anew: see _touched() */
        this._stale = this._servers.length !== 0 ? new Map() : null;
        return this._table;
    }

    /* the route of a pattern for the methods given: the others are kept */
    _compile(pattern, methods) {
        const { segments, names, fixed, plain } = this._native.get(pattern);
        const guards = plain && !fixed ? new Map() : null;
        /* nothing is registered that a request could come to, whatever its method */
        const bare = this._any === null && this._early.children.length === 0;
        /* a new object: the one Bun was given is not changed */
        const entry = methods === NATIVE_METHODS ? {} : { ...this._table[pattern] };
        if (entry.HEAD === this._fetch) delete entry.HEAD;
        for (const method of methods) {
            const handlers = [];
            if (guards !== null) guards.clear();
            const trees = [this._early, this._methods.get(method), this._any];
            /* Not a route either where fetch answers the same and Bun would only have more to
             * register: a method without any handler in the app, as every url is then not
             * found, and no handler for a static pattern that request.url leaves as it is */
            if ((bare && trees[1] === undefined) || !trees.every((tree) => tree == null || collectHandlers(tree, segments, 1, handlers, guards))
                || (handlers.length === 0 && fixed && plain)) {
                delete entry[method];
                continue;
            }
            const run = (request, server) => {
                const res = new HttpResponse(request, server, this, method === 'HEAD');
                const req = fixed ? new HttpRequest(request, pattern, segments) : new HttpRequest(request, null, null);
                let handled = false;
                try {
                    for (let i = 0; i < handlers.length && !handled; i++) handled = handlers[i](res, req);
                } catch (e) {
                    handled = this._threw(res, e);
                }
                return this._answer(res, req, handled);
            };
            if (guards === null || guards.size === 0) {
                entry[method] = run;
                continue;
            }
            /* the name of every parameter, and the values that are not for this route */
            const checks = [];
            segments.forEach((segment, at) => {
                if (segment === ':') checks.push(names[at].slice(1), (guards.get(at) ?? new Set()).add('.').add('..'));
            });
            entry[method] = (request, server) => {
                const params = request.params;
                for (let i = 0; i < checks.length; i += 2) {
                    const value = params[checks[i]];
                    if (typeof value !== 'string' || checks[i + 1].has(value) || value.includes('\\')) return this._handle(request, server);
                }
                return run(request, server);
            };
        }
        /* Bun gives a HEAD request to the handler of GET where there is none of HEAD */
        if (entry.GET !== undefined) entry.HEAD ??= this._fetch;
        let any = false;
        for (const method in entry) any = true;
        if (any) this._table[pattern] = pattern === '/*' ? this._everyMethod(entry) : entry;
        else if (this._table[pattern] !== undefined) delete this._table[pattern];
    }

    /* Where "/*" is given by method, Bun has no handler for PROPFIND, QUERY and others, not even fetch,
     * and closes the connection. A function is for all methods that it knows */
    _everyMethod(entry) {
        const route = (request, server) => {
            const run = route[request.method];
            return run === undefined ? this._handle(request, server) : run(request, server);
        };
        return Object.assign(route, entry);
    }

    /* A handler was set, or taken away, where the pattern leads in the tree of a method, or in a
     * tree of all methods (null). The routes that collectHandlers() may now compile to something
     * else are stale: those of a pattern that goes the same way down the tree, as far as both have
     * segments, or that has a parameter or a wildcard where the way parts, as it then looks at
     * every child. Two static segments that differ part the ways for good */
    _touched(pattern, method) {
        if (this._servers.length === 0) {
            this._stale = null;
            return;
        }
        const stale = this._stale;
        if (stale === null || (method !== null && !NATIVE_METHODS.includes(method))) return;
        const changed = segmentsOf(pattern);
        for (const [other, route] of this._native) {
            const segments = route.segments;
            const length = Math.min(changed.length, segments.length - 1);
            let at = 0;
            for (; at < length; at++) {
                const name = changed[at];
                const segment = segments[at + 1];
                if (name === '*' || segment === '*' || (segment === ':' && name !== ':')) at = length;
                else if (name !== ':' && name !== segment) break;
            }
            if (at < length) continue;
            let methods = stale.get(other);
            if (methods === undefined) stale.set(other, methods = new Set());
            if (method === null) NATIVE_METHODS.forEach((name) => methods.add(name));
            else methods.add(method);
        }
    }

    /* routes may change while it listens */
    _changed() {
        for (const server of this._servers) server.reload(this._handlers());
        return this;
    }

    /* what Bun may be given anew while it listens */
    _handlers() {
        return { routes: this._routes(), fetch: this._fetch, websocket: hasSockets ? websocketHandlers(this._behaviors) : undefined };
    }

    /* an uncaught exception, as it is with the addon, and the request does not go on */
    _threw(res, e) {
        if (!res._done) res.close();
        uncaught(e);
        return true;
    }

    _notFound(request, head) {
        const response = notFound(head);
        if (this._keepAlive !== undefined) this._announce(response, request);
        return response;
    }

    /* keepAlive of setTimeouts(): its fields in an answer that keeps its connection. Whether it does is asked here alone,
     * as that makes Bun build the Headers of the request */
    _announce(response, request) {
        if (response.headers.has('connection') || /(?:^|\W)close(?:$|\W)/i.test(request.headers.get('connection') ?? '')) return;
        response.headers.append('connection', 'keep-alive');
        if (this._keepAlive !== '') response.headers.append('keep-alive', this._keepAlive);
    }

    /* A request has the time that setTimeouts() gives it to come in, from here on as its head is here, if its body is read */
    _expect(res) {
        res._at = this._coming.push(res) - 1;
        if (this._looks !== null) return;
        this._looks = setInterval(() => this._look(), LOOK_SECONDS * 1000);
        this._looks.unref();
    }

    /* it came in, or is not waited for any longer: the last one takes its place */
    _came(res) {
        const last = this._coming.pop();
        if (last !== res) {
            this._coming[res._at] = last;
            last._at = res._at;
        }
        res._at = -1;
    }

    _look() {
        if (this._coming.length === 0) {
            clearInterval(this._looks);
            this._looks = null;
        }
        for (const res of [...this._coming]) {
            const late = this._requestSeconds !== 0 && res._expected >= this._requestSeconds;
            res._expected += LOOK_SECONDS;
            if (!late && !res._done) continue;
            this._came(res);
            if (!res._done) res._late();
        }
    }

    _answer(res, req, handled) {
        req._request = null;

        if (!handled) {
            /* the 404 of the addon is an any('/*') that an app can replace: where that one yields, the connection is closed */
            if (this._ownDefault) {
                res.close();
                return res._response;
            }
            res._done = true;
            return this._notFound(res._request, res._head);
        }
        const response = res._response;
        if (response !== undefined) {
            /* a body in parts that goes on */
            if (!res._done && res._controller !== NOWHERE) res._idle(0);
            return response === UPGRADED ? undefined : response;
        }
        /* a handler has an abort handler and responds later */
        if (!res._receiving) res._idle(0);
        return new Promise((resolve) => {
            res._resolve = resolve;
            res._request.signal.addEventListener('abort', () => res._abort());
        });
    }

    _route(tree, path, at, res, req) {
        return tree != null && runHandlers(tree, path, at, res, req);
    }

    _add(method, pattern, handler, high = false) {
        if (this._locked) throw new Error(ROUTES_LOCKED);
        if (handler !== null && typeof handler !== 'function') throw new TypeError(HANDLER_INVALID);
        pattern = text(pattern);
        if (method === '*' && pattern === '/*') this._ownDefault = true;
        let tree = method === '*' ? this._any : this._methods.get(method);
        if (!tree) {
            tree = new Node('', false);
            if (method === '*') this._any = tree;
            else this._methods.set(method, tree);
            /* the method has handlers from now on: what _compile() left out for it is due */
            this._stale = null;
        }
        const added = isNative(pattern) && !this._native.has(pattern);
        if (added) {
            const names = pattern.split('/');
            const segments = names.map((name) => (name[0] === ':' ? ':' : name));
            const fixed = !segments.includes(':') && !segments.includes('*');
            const plain = segments.every((segment) => segment === ':' || PLAIN.test(segment));
            this._native.set(pattern, { segments, names, fixed, plain });
        }
        const parameters = parametersOf(pattern);
        addHandler(tree, pattern, handler === null ? null : (res, req) => {
            req._pattern = parameters;
            handler(res, req);
            if (req._yield) {
                req._yield = false;
                return false;
            }
            if (!res._done && res._onAborted === null) throw new Error(NO_RESPONSE);
            return true;
        }, high, false);
        this._touched(pattern, added || method === '*' ? null : method);
        return this._changed();
    }

    /* The handlers of one pattern, in the order they were added. One that responds, or attaches an
     * abort handler without setYield(true), keeps the request */
    _use(handlers, res, req) {
        for (let i = 0; i < handlers.length; i++) {
            const watched = res._onAborted;
            req._pattern = handlers[i].parameters;
            this._locked = true;
            let returned;
            try {
                returned = handlers[i].handler(res, req);
            } finally {
                this._locked = false;
            }
            if (res._done) return true;
            if (req._yield) {
                req._yield = false;
            } else if (res._onAborted !== watched) {
                return true;
            } else if (returned instanceof Promise) {
                console.error(ASYNC_USE);
                res.close();
                return true;
            }
        }
        return false;
    }

    use(pattern, handler) {
        if (this._locked) throw new Error(ROUTES_LOCKED);
        if (handler !== null && typeof handler !== 'function') throw new TypeError(HANDLER_INVALID);
        pattern = text(pattern);
        const key = segmentsOf(pattern).join('/');
        /* every method has handlers from now on: what _compile() left out is due */
        if (this._early.children.length === 0) this._stale = null;
        if (handler === null) {
            this._uses.delete(key);
            addHandler(this._early, pattern, null, false, true);
            this._touched(pattern, null);
            return this._changed();
        }
        let handlers = this._uses.get(key);
        if (handlers === undefined) {
            handlers = [];
            this._uses.set(key, handlers);
            addHandler(this._early, pattern, (res, req) => this._use(handlers, res, req), false, true);
        }
        handlers.push({ handler, parameters: parametersOf(pattern) });
        this._touched(pattern, null);
        return this._changed();
    }

    /* the behavior as the addon checks it, before anything is registered: an object, undefined for the
     * defaults; handlers that are functions, or null or undefined for none */
    ws(pattern, behavior = {}) {
        if (behavior === null || (typeof behavior !== 'object' && typeof behavior !== 'function')) throw new TypeError(BEHAVIOR_INVALID);
        const idleTimeout = behavior.idleTimeout;
        if (idleTimeout !== undefined && (idleTimeout | 0) !== 0 && ((idleTimeout | 0) < 8 || (idleTimeout | 0) > 960)) throw new RangeError(IDLE_TIMEOUT_INVALID);
        if (BEHAVIOR_HANDLERS.some((name) => behavior[name] != null && typeof behavior[name] !== 'function')) throw new TypeError(BEHAVIOR_HANDLER_INVALID);
        contexts.add(behavior);
        this._behaviors.push(behavior);
        if (!hasSockets) {
            hasSockets = true;
            for (const app of new Set(listening.values())) app._changed();
            listening.clear();
        }
        return this._add('GET', pattern, (res, req) => {
            const key = req.getHeader('sec-websocket-key');
            /* no WebSocket: for the next handler, as with the addon. upgrade() throws at such a key */
            if (!/^[\0-\x7f]{24}$/.test(key)) {
                req.setYield(true);
            } else if (behavior.upgrade) {
                behavior.upgrade(res, req, behavior);
            } else {
                res.upgrade({}, key, req.getHeader('sec-websocket-protocol'), req.getHeader('sec-websocket-extensions'), behavior);
            }
        }, true);
    }

    listen(...args) {
        if (args.length < 2) throw new Error('Function requires at least 2 arguments.');
        const cb = callback(args.pop());
        const hostname = typeof args[0] === 'number' ? undefined : text(args.shift());
        /* read as the addon reads them: a BigInt throws */
        const [port = 0, flags = 0] = args.map((number) => +number >>> 0);
        /* as the addon, which lets several processes listen to a port that is given */
        return this._listen({ hostname, port, reusePort: port !== 0 && !(flags & EXCLUSIVE_PORT) }, cb);
    }

    listen_unix(cb, path) {
        return this._listen({ unix: text(path) }, callback(cb));
    }

    _listen(address, cb) {
        const options = this._options;
        let server = false;
        try {
            server = Bun.serve({
                ...address,
                tls: options?.key_file_name ? {
                    key: Bun.file(options.key_file_name),
                    cert: Bun.file(options.cert_file_name),
                    passphrase: options.passphrase,
                    ca: options.ca_file_name && Bun.file(options.ca_file_name),
                    dhParamsFile: options.dh_params_file_name,
                    ciphers: options.ssl_ciphers,
                } : undefined,
                idleTimeout: this._servedSeconds ??= this._idleSeconds,
                /* the addon has no limit: an app that reads a body sets its own */
                maxRequestBodySize: Number.MAX_SAFE_INTEGER,
                ...this._handlers(),
            });
            this._servers.push(server);
            siblings.set(server, this._servers);
            if (!hasSockets) listening.set(server, this);
        } catch (e) {
            /* the callback is told */
        }
        cb(server);
        return this;
    }

    publish(topic, message, isBinary, compress) {
        let published = false;
        for (const server of this._servers) {
            published = publishTo(server, topicName(topic), frame(message, isBinary), compress) || published;
        }
        return published;
    }

    numSubscribers(topic) {
        return subscribersOf(this._servers, topicName(topic));
    }

    /* there are no server names: all of it is the one router */
    domain() {
        return this;
    }

    /* The addon's, as far as Bun lets them be set: it gives a connection 10 seconds (8 to 12) until its first request is
     * there, whatever open and head say, and of a later one the head has what is left of idle */
    setTimeouts(timeouts) {
        if (timeouts === null || (typeof timeouts !== 'object' && typeof timeouts !== 'function')) throw new TypeError(TIMEOUTS_INVALID);
        const given = { open: 6, idle: 6, stall: 6, head: 0, request: 0 };
        for (const name in given) {
            const seconds = timeouts[name];
            if (seconds === undefined) continue;
            if (!isSeconds(seconds)) throw new RangeError(`uWS.App.setTimeouts: ${name} must be a whole number of seconds, from 0 to 2^31 - 1.`);
            given[name] = seconds;
        }
        const keepAlive = timeouts.keepAlive === undefined ? undefined : headerValue(timeouts.keepAlive);
        if (keepAlive !== undefined && /[\r\n]/.test(keepAlive)) throw new TypeError(KEEP_ALIVE_INVALID);
        this._idleSeconds = timeoutOf(given.idle);
        this._stallSeconds = timeoutOf(given.stall);
        this._requestSeconds = given.request;
        this._keepAlive = keepAlive;
        return this;
    }

    /* Bun.serve closes those that have all they asked for and have not begun to ask again, as the addon. It
     * counts no connections: what is left is told by the requests in flight, each on a connection that is */
    closeIdleConnections(port) {
        let left = 0;
        for (const server of this._servers) {
            if (port !== undefined && server.port !== port) continue;
            server.closeIdleConnections();
            left += server.pendingRequests;
        }
        return left;
    }

    close() {
        for (const server of this._servers.splice(0)) {
            closedServers.add(server);
            listening.delete(server);
            server.stop(true);
        }
        return this;
    }
}

for (const [name, method] of [['get', 'GET'], ['post', 'POST'], ['options', 'OPTIONS'], ['del', 'DELETE'], ['patch', 'PATCH'],
    ['put', 'PUT'], ['head', 'HEAD'], ['connect', 'CONNECT'], ['trace', 'TRACE'], ['any', '*']]) {
    TemplatedApp.prototype[name] = function (pattern, handler) {
        return this._add(method, pattern, handler);
    };
}

/* of a Content-Disposition: one of ; and =, a quoted string, or what comes before the next of them or a space */
const TOKEN = /[\t-\r ]*(?:([;=])|"(?:([^"]*)"|[^]*)|([^;=\t-\r ]*))/y;

/* the headers of a part, which end with an empty line, and what follows. As Multipart.h and MessageParser.h */
const partOf = (bytes) => {
    const part = { data: undefined };
    let at = 0;
    let isNamed = true;
    for (let i = 0; i < 10; i++) {
        let end = at;
        while (end < bytes.length && bytes[end] !== 58 && bytes[end] > 32) end++;
        if (end === bytes.length || bytes[end] === 13) {
            if (bytes[end + 1] !== 10) return undefined;
            part.data = arrayBuffer(bytes.subarray(end + 2));
            return part;
        }
        const key = bytes.toString('latin1', at, end).toLowerCase();
        for (end++; bytes[end] !== 13 && (bytes[end] === 58 || bytes[end] < 33);) end++;
        const lineEnd = bytes.indexOf(13, end);
        if (lineEnd === -1 || bytes[lineEnd + 1] !== 10) return undefined;
        const value = bytes.toString('utf8', end, lineEnd);
        at = lineEnd + 2;
        isNamed &&= key !== '';
        if (!isNamed) continue;
        if (key === 'content-type') {
            part.type = value;
        } else if (key === 'content-disposition') {
            TOKEN.lastIndex = 0;
            const next = () => {
                const [, operator, quoted, plain] = TOKEN.exec(value);
                return operator ?? quoted ?? plain ?? '';
            };
            for (let name = next(); name !== ''; name = next()) {
                const operator = next();
                const given = operator === '' || operator[0] === ';' ? '' : next();
                if (operator !== '' && operator[0] !== ';') next();
                if (name === 'name' || name === 'filename') part[name] = given;
            }
        }
    }
    return undefined;
};

const getParts = (body, contentType) => {
    const type = text(contentType);
    const at = type.startsWith('multipart/') ? type.indexOf('=', 10) : -1;
    const boundary = Buffer.from(`--${type.slice(at + 1)}`);
    if (at === -1 || boundary.length < 3 || boundary.length > 72) return undefined;
    const all = Buffer.from(typeof body === 'string' ? body : bytes(body));
    const parts = [];
    let start = all.indexOf(boundary);
    while (start !== -1) {
        start += boundary.length;
        const end = all.indexOf(boundary, start);
        const part = end - start < 4 ? undefined : partOf(all.subarray(start + 2, end - 2));
        if (part === undefined) break;
        parts.push(part);
        start = end;
    }
    return parts;
};

/* 16 hex digits of a 64-bit hash: toString(16) of a BigInt, and the zeros before it, take twice as long */
const hashBytes = new Uint8Array(8);
const hashView = new DataView(hashBytes.buffer);
const hashText = (hash) => {
    hashView.setBigUint64(0, hash);
    return hashBytes.toHex();
};

/* The entity tag Express gives a body, or with fast the one of XXH64, as the addon makes them */
const etag = (entity, weak, fast) => {
    const length = typeof entity === 'string' ? Buffer.byteLength(entity)
        : ArrayBuffer.isView(entity) || entity instanceof ArrayBuffer || entity instanceof SharedArrayBuffer ? entity.byteLength : -1;
    if (length < 0) throw new Error('Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.');
    const hash = fast ? hashText(Bun.hash.xxHash64(entity)) : Bun.SHA1.hash(entity, 'base64').slice(0, 27);
    return `${weak ? 'W/' : ''}"${length.toString(16)}-${hash}"`;
};

/* Whether an If-None-Match is for a tag, as the addon tells it: weak or not, "*", or a list, without the spaces around
 * its items */
const strong = (tag) => (tag.startsWith('W/') ? tag.slice(2) : tag);
const isSame = (item, tag) => item === tag || item === strong(tag) || strong(item) === tag;
const isAsked = (noneMatch, tag) => isSame(noneMatch, tag) || noneMatch === '*'
    || (noneMatch.includes(strong(tag)) && noneMatch.split(',').some((text) => isSame(text.replace(/^ +| +$/g, ''), tag)));

/* The HMAC-SHA256 of the data in base64 without padding, as the addon makes it. undefined is refused, as for a tag */
const hmac = (data, key) => {
    const given = (value) => (typeof value === 'string' ? value : bytes(value ?? null));
    return new Bun.CryptoHasher('sha256', given(key)).update(given(data)).digest('base64').slice(0, 43);
};

/* uWS.readFile of the addon, on the fs of Bun: the stat of a file and, when it is a regular file of at most maxSize
 * bytes, its bytes, told with the stat of what was opened. The same steps (stat; then open, fstat, read, close),
 * with Bun's errors. The stat is the same 18 numbers; Bun gives the times in milliseconds only (a double, to about a
 * microsecond), and the nanoseconds within the second are taken from them */
const nanoseconds = (ms) => Math.min(999999999, Math.round((ms - Math.floor(ms / 1000) * 1000) * 1e6));
const statValues = (stat) => {
    const { atimeMs, mtimeMs, ctimeMs, birthtimeMs } = stat;
    return [stat.dev, stat.mode, stat.nlink, stat.uid, stat.gid, stat.rdev, stat.blksize, stat.ino, stat.size, stat.blocks,
        atimeMs, mtimeMs, ctimeMs, birthtimeMs, nanoseconds(atimeMs), nanoseconds(mtimeMs), nanoseconds(ctimeMs), nanoseconds(birthtimeMs)];
};

/* the module, from the first call on: a tenth of what a small file costs was require() */
let fs;

/* forms, as with the addon: the suffixes of files that may take the place of a regular file at the path, best first; the
 * first that is a regular file does, and the callback gets two more arguments, its index (-1 for none) and the stat of
 * the path when it is one */
const readFile = (path, maxSize, callback, missing, forms) => {
    if (typeof path !== 'string') throw new TypeError('readFile: path must be a string');
    if (typeof maxSize !== 'number' || !(maxSize >= 0)) throw new TypeError('readFile: maxSize must be a number, 0 or more');
    if (typeof callback !== 'function') throw new TypeError('readFile: callback must be a function');
    if (missing !== undefined && typeof missing !== 'function') throw new TypeError('readFile: missing must be a function');
    if (path.includes('\0')) throw new TypeError('readFile: path must not contain null bytes');
    if (forms !== undefined && (!Array.isArray(forms) || forms.some((form) => typeof form !== 'string'))) {
        throw new TypeError('readFile: forms must be an array of strings');
    }
    if (forms !== undefined && forms.some((form) => form === '' || form.includes('\0') || form.includes('/'))) {
        throw new TypeError('readFile: a form must be a suffix without null bytes or slashes');
    }
    fs ??= require('fs');
    let form = -1;
    let pathValues;
    /* this is the callback, as with the addon, whose async resource it is */
    const tell = (err, data, values) => Reflect.apply(callback, callback, forms === undefined ? [err, data, values] : [err, data, values, form, pathValues]);
    fs.stat(path, (err, stat) => {
        if (err && err.code === 'ENOENT' && missing) return Reflect.apply(missing, callback, []);
        if (err) return tell(err, undefined, undefined);
        if (forms === undefined || forms.length === 0 || !stat.isFile()) return read(stat);
        const tryForm = (i) => {
            if (i === forms.length) return read(stat);
            fs.stat(path + forms[i], (err, formStat) => {
                if (err || !formStat.isFile()) return tryForm(i + 1);
                form = i;
                pathValues = statValues(stat);
                path += forms[i];
                read(formStat);
            });
        };
        tryForm(0);
    });
    const read = (stat) => {
        if (!stat.isFile() || stat.size > maxSize) return tell(null, undefined, statValues(stat));
        /* not blocking, as the addon: a FIFO put at the path since the stat would hold a thread in open() */
        const { O_RDONLY, O_NONBLOCK = 0, O_NOCTTY = 0 } = fs.constants;
        fs.open(path, O_RDONLY | O_NONBLOCK | O_NOCTTY, (err, fd) => {
            if (err) return tell(err, undefined, statValues(stat));
            /* the descriptor is closed before the callback, whatever happened: in the pool, as close() may wait for a file
             * system on a network. Its stat needs no thread: open() has just asked for it */
            const finish = (err, data, values) => fs.close(fd, () => tell(err, data, values));
            let opened;
            try {
                opened = fs.fstatSync(fd);
            } catch {
                return finish(null, undefined, statValues(stat));
            }
            if (!opened.isFile() || opened.size > maxSize) return finish(null, undefined, statValues(opened));
            const data = new Uint8Array(opened.size);
            const readFrom = (length) => {
                if (length === data.length) return finish(null, data.buffer, statValues(opened));
                fs.read(fd, data, length, data.length - length, length, (err, n) => {
                    if (err) return finish(err, undefined, statValues(opened));
                    /* cut short meanwhile: what there is */
                    if (n === 0) return finish(null, data.buffer.slice(0, length), statValues(opened));
                    readFrom(length + n);
                });
            };
            readFrom(0);
        });
    };
};

const RAW_CLOSED = 'Invalid access of closed uWS.RawSocket.';
const RAW_UNOPENED = 'Invalid access of uWS.RawSocket before its open handler is called.';
const RAW_HANDLERS = ['open', 'data', 'drain', 'end', 'close'];

/* A connection that connect() opened */
class RawSocket {
    /* The socket of Bun: undefined before open, null from close on */
    #socket;
    #close;
    #hasEnded = false;

    constructor(target, { open, data, drain, end, close }) {
        this.#close = close;
        Bun.connect({
            ...target,
            /* each direction ends on its own */
            allowHalfOpen: true,
            socket: {
                binaryType: 'arraybuffer',
                open: (socket) => {
                    if (this.#socket === null) return socket.terminate();
                    this.#socket = socket;
                    open(this, new ArrayBuffer(0));
                },
                data: (_, received) => data(this, received),
                drain: () => drain(this),
                end: () => {
                    this.#hasEnded = true;
                    end(this);
                },
                close: (_, error) => this.#closed(error !== undefined),
                error: (_, error) => uncaught(error),
            },
        }).catch(() => this.#closed(true));
    }

    #closed(failed) {
        if (this.#socket === null) return;
        this.#socket = null;
        try {
            this.#close(this, failed);
        } catch (e) {
            uncaught(e);
        }
    }

    #open() {
        if (this.#socket) return this.#socket;
        throw new Error(this.#socket === null ? RAW_CLOSED : RAW_UNOPENED);
    }

    write(data) {
        const socket = this.#open();
        let written = 0;
        for (const chunk of Array.isArray(data) ? data : [data]) {
            const whole = typeof chunk === 'string' ? encoder.encode(chunk) : bytes(chunk);
            const taken = Math.max(socket.write(whole), 0);
            written += taken;
            if (taken !== whole.length) break;
        }
        return written;
    }

    end() {
        this.#open().shutdown();
        if (this.#hasEnded) this.close();
        return true;
    }

    close() {
        if (this.#socket === null) throw new Error(RAW_CLOSED);
        const socket = this.#socket;
        this.#closed(false);
        socket?.end();
    }

    pause() {
        this.#open().pause();
        return this;
    }

    resume() {
        this.#open().resume();
        return this;
    }

    setNoDelay(enable) {
        this.#open().setNoDelay(Boolean(enable));
        return this;
    }

    setKeepAlive(enable, delay = 0) {
        this.#open().setKeepAlive(Boolean(enable), delay * 1000);
        return this;
    }

    getRemoteAddressAsText() {
        return arrayBufferOf(this.#open().remoteAddress ?? '');
    }

    getRemotePort() {
        return this.#open().remotePort ?? 0;
    }

    getLocalAddressAsText() {
        return arrayBufferOf(this.#open().localAddress ?? '');
    }

    getLocalPort() {
        return this.#open().localPort ?? 0;
    }
}

const connect = (options, behavior) => {
    const fail = (Kind, message) => { throw new Kind(`uWS.connect: ${message}`); };
    if (typeof options !== 'object' && typeof options !== 'function' || options === null) fail(TypeError, 'the options must be an object with an address and a port, or with a path.');
    const { path, address, port } = options, isPath = typeof path === 'string';
    if (!isPath && !(typeof address === 'string' && Number.isInteger(port) && port >= 1 && port <= 65535)) {
        fail(TypeError, 'the options must have an address and a port from 1 to 65535, or a path.');
    }
    const missing = RAW_HANDLERS.find((name) => typeof behavior?.[name] !== 'function');
    if (missing) fail(TypeError, `the behavior must have the handler ${missing}.`);
    if (isPath && (Buffer.byteLength(path) >= (process.platform === 'linux' ? 108 : 104) || path.includes('\0'))) {
        fail(Error, 'the path is too long for that of a socket, or the system has no socket left.');
    }
    if (!isPath && !require('net').isIP(address)) {
        fail(Error, 'the address is not an IPv4 or IPv6 address (a name is for dns.lookup first), or the system has no socket left.');
    }
    return new RawSocket(isPath ? { unix: path } : { hostname: address, port }, behavior);
};

module.exports = {
    App: () => new TemplatedApp(undefined),
    connect,
    etag,
    hmac,
    readFile,
    SSLApp: (options) => new TemplatedApp(options),
    us_listen_socket_close: (listenSocket) => {
        if (closedServers.has(listenSocket)) return;
        closedServers.add(listenSocket);
        listening.delete(listenSocket);
        listenSocket.stop();
    },
    us_listen_socket_ref: (listenSocket) => listenSocket.ref(),
    us_listen_socket_unref: (listenSocket) => listenSocket.unref(),
    us_socket_local_port: (socket) => (closedServers.has(socket) ? -1 : socket.port),
    getParts,
    LIBUS_LISTEN_EXCLUSIVE_PORT: EXCLUSIVE_PORT,
    DISABLED: 0,
    SHARED_COMPRESSOR: 1,
    SHARED_DECOMPRESSOR: 256,
    DEDICATED_COMPRESSOR: 248,
    DEDICATED_COMPRESSOR_3KB: 145,
    DEDICATED_COMPRESSOR_4KB: 146,
    DEDICATED_COMPRESSOR_8KB: 163,
    DEDICATED_COMPRESSOR_16KB: 180,
    DEDICATED_COMPRESSOR_32KB: 197,
    DEDICATED_COMPRESSOR_64KB: 214,
    DEDICATED_COMPRESSOR_128KB: 231,
    DEDICATED_COMPRESSOR_256KB: 248,
    DEDICATED_DECOMPRESSOR: 3840,
    DEDICATED_DECOMPRESSOR_512B: 2304,
    DEDICATED_DECOMPRESSOR_1KB: 2560,
    DEDICATED_DECOMPRESSOR_2KB: 2816,
    DEDICATED_DECOMPRESSOR_4KB: 3072,
    DEDICATED_DECOMPRESSOR_8KB: 3328,
    DEDICATED_DECOMPRESSOR_16KB: 3584,
    DEDICATED_DECOMPRESSOR_32KB: 3840,
};
