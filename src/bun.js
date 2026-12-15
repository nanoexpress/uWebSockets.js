/* uWS.App for Bun, on Bun.serve: what index.js exports when the engine is Bun, where the native
 * addon does not load. The router follows HttpRouter.h and use() and setYield() follow
 * AppWrapper.h, so an app routes the same on both engines. tests/yield.js runs on both.
 *
 * Not here: H3App, getParts, DeclarativeResponse responses, server names (domain() stays on the one
 * router), filter and app descriptors. Bun adds a content-type to a body that has none, sends a
 * body written in pieces chunked (no content-length), and its WebSocket settings are per server:
 * those of the first ws() route are used. */

const EMPTY = new ArrayBuffer(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/* what a response is set to by upgrade(): fetch then returns nothing */
const UPGRADED = {};
/* bodies with a content-length up to this are read in one piece */
const WHOLE_BODY_LIMIT = 1024 * 1024;
const STREAM_HIGH_WATER_MARK = 256 * 1024;

/* the methods a route of Bun.serve can be given for */
const NATIVE_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

const NOT_FOUND = '<html><body><h1>File Not Found</h1><hr><i>uWebSockets/20 Server</i></body></html>';
/* cloned for each request no route takes: cheaper than a Response made from a string and an init */
const NOT_FOUND_RESPONSE = new Response(NOT_FOUND, { status: 404 });
const REQ_INVALID = 'uWS.HttpRequest must not be accessed after await or route handler return. See documentation for uWS.HttpRequest and consult the user manual.';
const RES_INVALID = 'uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response. See documentation for uWS.HttpResponse and consult the user manual.';
const WS_INVALID = 'Invalid access of closed uWS.WebSocket/SSLWebSocket.';
const NO_RESPONSE = 'Returning from a request handler without responding or attaching an abort handler is forbidden!';
const ROUTES_LOCKED = 'Routes cannot be changed from inside a uWS.App.use handler.';
const ASYNC_USE = 'Error: An async uWS.App.use handler must attach uWS.HttpResponse.onAborted before its first await, and respond. The request was closed.';

/* a string as an ArrayBuffer: encoded into a reused buffer and sliced out, which is cheaper than
 * the .buffer of what encode() returns. A string of up to 5461 code units needs at most 16384 bytes */
const scratch = new Uint8Array(16384);
const arrayBufferOf = (string) => {
    if (string.length > 5461) return encoder.encode(string).buffer;
    return scratch.buffer.slice(0, encoder.encodeInto(string, scratch).written);
};

const text = (value) => (typeof value === 'string' ? value : decoder.decode(value));

/* a copy: the caller may reuse its buffer once the call returns */
const bytes = (value) => {
    if (typeof value === 'string') return encoder.encode(value);
    /* new Uint8Array(bytes) copies too, and costs less than ArrayBuffer.prototype.slice on Bun */
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(new Uint8Array(value));
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
};

const HEAD_INVALID = 'Status and header lines can only be passed by String, ArrayBuffer or ArrayBufferView.';
const LINES_INVALID = 'Header lines must each end with \\r\\n.';

const BEYOND_LATIN1_INVALID = 'A status or header lines passed as a String can only have characters up to U+00FF, one byte each: pass other text as bytes, by ArrayBuffer or ArrayBufferView.';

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

/* "Name: value\r\n" lines as [name, value] pairs */
const headerLines = (value) => {
    if (value === undefined) return [];
    const lines = headText(value);
    if (lines.length !== 0 && !lines.endsWith('\r\n')) throw new Error(LINES_INVALID);
    const pairs = [];
    for (const line of lines.split('\r\n')) {
        if (line.length === 0) continue;
        const colon = line.indexOf(':');
        pairs.push(colon < 0 ? [line, ''] : [line.slice(0, colon), line.slice(colon + 1).trim()]);
    }
    return pairs;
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
    /* a name that is the key as it is decodes to it only when neither has any of "%+" */
    const plainKey = !encoded || !(key.includes('%') || key.includes('+'));
    /* one leading "?" is dropped */
    let start = query.charCodeAt(0) === 63 ? 1 : 0;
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

class HttpRequest {
    /* url and segments are known ahead for a static route that Bun matched, see _routes(). Walked
     * when runHandlers matches it, which keeps the bounds of its parameters */
    constructor(request, url, segments, walked) {
        this._request = request;
        this._url = url;
        this._segments = segments;
        this._walked = walked;
        /* null until the url is read, undefined when it has none */
        this._query = null;
        /* parametersOf() the pattern of the handler that is running */
        this._pattern = null;
        this._yield = false;
    }

    /* request.url is the costly part of a request: read when it is asked for */
    _parse() {
        const url = this._request.url;
        /* past "http://" or "https://" and the host */
        const start = url.indexOf('/', 8);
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
        if (this._segments !== null) return this._segments[at];
        const url = this.getUrl();
        if (this._walked) return url.slice(bounds[2 * index], bounds[2 * index + 1]);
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
        this._live().headers.forEach((value, key) => cb(key, value));
    }

    /* what forEach gives, in one array: the values as the runtime gives them, not converted */
    getHeaders() {
        const headers = [];
        this._live().headers.forEach((value, key) => headers.push(key, value));
        return headers;
    }

    getFullUrl() {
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
        const empty = this._live().body === null;
        if (target === undefined) return empty ? new ArrayBuffer(0) : undefined;
        if (!ArrayBuffer.isView(target)) throw new TypeError('uWS.HttpRequest.getBody takes a TypedArray or DataView to copy the body into, or nothing.');
        return empty ? 0 : undefined;
    }

    setYield(_yield) {
        this._live();
        this._yield = _yield;
        return this;
    }
}

class HttpResponse {
    constructor(request, server) {
        this._request = request;
        this._server = server;
        this._status = 200;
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
        if (this._resolve === null) this._response = response;
        else this._resolve(response === UPGRADED ? undefined : response);
    }

    _init() {
        return this._status === 200 && this._headers === undefined ? undefined : { status: this._status, headers: this._headers };
    }

    _stream() {
        const stream = new ReadableStream({
            start: (controller) => { this._controller = controller; },
            pull: () => {
                if (this._blocked && this._onWritable !== null) {
                    this._blocked = false;
                    this._onWritable(this._offset);
                }
            },
            cancel: () => this._abort(),
        }, { highWaterMark: STREAM_HIGH_WATER_MARK, size: (chunk) => chunk.byteLength });
        this._respond(new Response(stream, this._init()));
        return this._controller;
    }

    _enqueue(controller, chunk) {
        const data = bytes(chunk);
        if (data.byteLength) {
            this._offset += data.byteLength;
            controller.enqueue(data);
        }
    }

    _abort() {
        if (this._done) return;
        this._done = true;
        if (this._onAborted !== null) this._onAborted();
        if (this._resolve !== null) this._resolve(closedResponse());
    }

    writeStatus(status) {
        this._open();
        this._status = parseInt(text(status), 10);
        return this;
    }

    writeHeader(key, value) {
        this._open();
        (this._headers ??= []).push([text(key), text(value)]);
        return this;
    }

    write(chunk) {
        this._open();
        const controller = this._controller ?? this._stream();
        this._enqueue(controller, chunk);
        this._blocked = controller.desiredSize <= 0;
        return !this._blocked;
    }

    end(body, closeConnection) {
        this._open();
        if (closeConnection) this.writeHeader('connection', 'close');
        this._done = true;
        if (this._controller !== null) {
            if (body !== undefined) this._enqueue(this._controller, body);
            this._controller.close();
        } else {
            this._respond(this._whole(body));
        }
        return this;
    }

    /* Appending to the headers of the Response is cheaper on Bun than a headers array in its init,
     * and gives the same headers. Not for a body that brings a content-type of its own (Blob,
     * FormData, URLSearchParams): an appended one would join it instead of replacing it */
    _whole(body) {
        const headers = this._headers;
        if (headers === undefined || !(body === undefined || typeof body === 'string' || body instanceof ArrayBuffer || ArrayBuffer.isView(body))) {
            return new Response(body, this._init());
        }
        let response;
        try {
            response = this._status === 200 ? new Response(body) : new Response(body, { status: this._status });
        } catch (e) {
            /* the error of the init with the headers, which reports a bad header before a bad status */
            return new Response(body, this._init());
        }
        const target = response.headers;
        for (let i = 0; i < headers.length; i++) target.append(headers[i][0], headers[i][1]);
        return response;
    }

    /* Status and header lines in one call, both read before any is taken */
    writeHead(status, lines, closeConnection) {
        this._open();
        const code = status === undefined ? undefined : headText(status);
        const list = headerLines(lines);
        if (closeConnection && !list.some(([name]) => name.toLowerCase() === 'connection')) list.push(['connection', 'close']);
        if (code !== undefined) this.writeStatus(code);
        if (list.length) (this._headers ??= []).push(...list);
        return this;
    }

    /* Bun.serve sends no interim response: the arguments are checked as the addon checks them, and
     * nothing is sent */
    writeInterim(status, lines) {
        this._open();
        if (status === undefined) throw new Error('An interim response needs a status, as "103 Early Hints".');
        headText(status);
        headerLines(lines);
        return this;
    }

    /* Status, header lines and body in one call, which the addon corks */
    respond(status, lines, body, closeConnection) {
        this.writeHead(status, lines, closeConnection);
        return body === undefined ? this.endWithoutBody() : this.end(body);
    }

    /* Bun writes a Date on every response */
    omitDate() {
        this._open();
        return this;
    }

    endWithoutBody(reportedContentLength, closeConnection) {
        if (reportedContentLength !== undefined) this.writeHeader('content-length', String(reportedContentLength));
        return this.end(undefined, closeConnection);
    }

    /* Takes the whole chunk, where the addon may take a part of it: getWriteOffset() says so, which
     * is what a caller resumes from in onWritable() */
    tryEnd(fullBodyOrChunk, totalSize) {
        this._open();
        let controller = this._controller;
        if (controller === null) {
            if (fullBodyOrChunk.length >= totalSize || fullBodyOrChunk.byteLength >= totalSize) {
                this.end(fullBodyOrChunk);
                return [true, true];
            }
            controller = this._stream();
        }
        this._enqueue(controller, fullBodyOrChunk);
        const done = this._offset >= totalSize;
        if (done) {
            this._done = true;
            controller.close();
        }
        this._blocked = !done && controller.desiredSize <= 0;
        return [!this._blocked, done];
    }

    close() {
        if (!this._done) {
            const controller = this._controller;
            this._abort();
            if (controller !== null) controller.error();
            else if (this._resolve === null) this._response = closedResponse();
        }
        return this;
    }

    getWriteOffset() {
        this._open();
        return this._offset;
    }

    onWritable(handler) {
        this._open();
        this._onWritable = handler;
        return this;
    }

    onAborted(handler) {
        this._open();
        this._onAborted = handler;
        return this;
    }

    onData(handler) {
        this._open();
        const request = this._request;
        const length = request.headers.get('content-length');
        if (length !== null && Number(length) <= WHOLE_BODY_LIMIT) {
            /* not request.body first: making that stream costs more than the read. A request without
             * a body reads as empty. One that fails is reported by onAborted() */
            request.arrayBuffer().then((body) => handler(body.byteLength === 0 ? EMPTY : body, true), () => {});
        } else if (request.body === null) {
            queueMicrotask(() => handler(EMPTY, true));
        } else {
            (async () => {
                /* one behind, to know which is the last */
                let held;
                for await (const chunk of request.body) {
                    if (held !== undefined) handler(arrayBuffer(held), false);
                    held = chunk;
                }
                handler(held === undefined ? EMPTY : arrayBuffer(held), true);
            })().catch(() => {});
        }
        return this;
    }

    collectBody(maxSize, handler) {
        this._open();
        this._request.arrayBuffer().then((body) => handler(body.byteLength > maxSize ? null : body), () => {});
        return this;
    }

    pause() {}

    resume() {}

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

    getProxiedRemoteAddressAsText() {
        this._open();
        return EMPTY;
    }

    /* context is what the upgrade handler of ws() got: the behavior of its route */
    upgrade(userData, secWebSocketKey, secWebSocketProtocol, secWebSocketExtensions, context) {
        this._open();
        const protocol = secWebSocketProtocol ? text(secWebSocketProtocol).split(',')[0].trim() : '';
        if (protocol) this.writeHeader('sec-websocket-protocol', protocol);
        const upgraded = this._server.upgrade(this._request, { data: { behavior: context, userData, ws: null }, headers: this._headers });
        this._done = true;
        this._respond(upgraded ? UPGRADED : closedResponse());
    }

    cork(cb) {
        cb();
        return this;
    }
}

/* of the body stream that write() and tryEnd() start: most responses have none, so these are
 * defaults the constructor does not set */
HttpResponse.prototype._controller = null;
HttpResponse.prototype._offset = 0;
HttpResponse.prototype._onWritable = null;
HttpResponse.prototype._blocked = false;

/* the socket whose message handler runs: Bun has corked it for the handler already */
let corked = null;

/* What a behavior of ws() is called with: the user data of upgrade() is copied onto it, as it is by the addon */
class WebSocket {
    #socket;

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

    /* 1 sent, 0 buffered as there is backpressure, 2 dropped */
    #sent(result) {
        return result > 0 ? 1 : result === -1 ? 0 : 2;
    }

    send(message, isBinary, compress) {
        const socket = this.#live();
        return this.#sent(isBinary ? socket.sendBinary(typeof message === 'string' ? encoder.encode(message) : message, compress)
            : socket.sendText(text(message), compress));
    }

    getBufferedAmount() {
        return this.#live().getBufferedAmount();
    }

    end(code, shortMessage) {
        this.#live().close(code, shortMessage === undefined ? undefined : text(shortMessage));
    }

    close() {
        this.#live().terminate();
    }

    ping(message) {
        return this.#sent(this.#live().ping(message));
    }

    subscribe(topic) {
        this.#live().subscribe(text(topic));
        return true;
    }

    /* Bun's unsubscribe tells whether the socket was subscribed; isSubscribed throws for an empty
     * topic with its own message */
    unsubscribe(topic) {
        const socket = this.#live();
        const name = text(topic);
        return name === '' ? socket.isSubscribed(name) : socket.unsubscribe(name);
    }

    isSubscribed(topic) {
        return this.#live().isSubscribed(text(topic));
    }

    getTopics() {
        return this.#live().subscriptions;
    }

    publish(topic, message, isBinary, compress) {
        return this.#live().publish(text(topic), frame(message, isBinary), compress) > 0;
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

    getRemoteAddressAsText() {
        return addressBuffer(this.#live().remoteAddress);
    }

    getUserData() {
        return this;
    }
}

/* Bun sends a string as text and anything else as binary */
const frame = (message, isBinary) => (isBinary ? (typeof message === 'string' ? encoder.encode(message) : message) : text(message));

const websocketHandlers = (behavior = {}) => ({
    maxPayloadLength: behavior.maxPayloadLength,
    idleTimeout: behavior.idleTimeout,
    backpressureLimit: behavior.maxBackpressure,
    closeOnBackpressureLimit: behavior.closeOnBackpressureLimit ? true : undefined,
    sendPings: behavior.sendPingsAutomatically,
    perMessageDeflate: !!behavior.compression,
    open(socket) {
        socket.binaryType = 'arraybuffer';
        const data = socket.data;
        data.ws = Object.assign(new WebSocket(socket), data.userData);
        data.userData = null;
        data.behavior.open?.(data.ws);
    },
    message(socket, message) {
        const handler = socket.data.behavior.message;
        if (handler === undefined) return;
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
        socket.data.behavior.ping?.(socket.data.ws, arrayBuffer(message));
    },
    pong(socket, message) {
        socket.data.behavior.pong?.(socket.data.ws, arrayBuffer(message));
    },
    close(socket, code, reason) {
        const { ws, behavior } = socket.data;
        ws._set(null);
        behavior.close?.(ws, code, arrayBufferOf(reason ?? ''));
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
        this._behavior = undefined;
        this._servers = [];
        this._fetch = (request, server) => this._handle(request, server);
    }

    _handle(request, server) {
        const tree = this._methods.get(request.method);
        const early = this._early.children.length !== 0;
        /* no handler for the method anywhere: not found, whatever the url, which is not read */
        if (tree === undefined && this._any === null && !early) return NOT_FOUND_RESPONSE.clone();
        const res = new HttpResponse(request, server);
        const req = new HttpRequest(request, null, null, true);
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
                const res = new HttpResponse(request, server);
                const req = fixed ? new HttpRequest(request, pattern, segments, false) : new HttpRequest(request, null, null, false);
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
        if (any) this._table[pattern] = entry;
        else if (this._table[pattern] !== undefined) delete this._table[pattern];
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
        for (const server of this._servers) server.reload({ routes: this._routes(), fetch: this._fetch });
        return this;
    }

    /* an uncaught exception, as it is with the addon, and the request does not go on */
    _threw(res, e) {
        res.close();
        queueMicrotask(() => { throw e; });
        return true;
    }

    _answer(res, req, handled) {
        req._request = null;

        if (!handled) {
            res._done = true;
            return NOT_FOUND_RESPONSE.clone();
        }
        const response = res._response;
        if (response !== undefined) {
            return response === UPGRADED ? undefined : response;
        }
        /* a handler has an abort handler and responds later */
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
        pattern = text(pattern);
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
        addHandler(tree, pattern, (res, req) => {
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

    ws(pattern, behavior) {
        this._behavior ??= behavior;
        return this._add('GET', pattern, (res, req) => {
            const key = req.getHeader('sec-websocket-key');
            if (!key) {
                req.setYield(true);
            } else if (behavior.upgrade) {
                behavior.upgrade(res, req, behavior);
            } else {
                res.upgrade({}, key, req.getHeader('sec-websocket-protocol'), req.getHeader('sec-websocket-extensions'), behavior);
            }
        }, true);
    }

    listen(...args) {
        const cb = args.pop();
        const hostname = typeof args[0] === 'number' ? undefined : text(args.shift());
        const options = this._options;
        let server = false;
        try {
            server = Bun.serve({
                hostname,
                port: args[0],
                tls: options?.key_file_name ? {
                    key: Bun.file(options.key_file_name),
                    cert: Bun.file(options.cert_file_name),
                    passphrase: options.passphrase,
                    ca: options.ca_file_name && Bun.file(options.ca_file_name),
                    dhParamsFile: options.dh_params_file_name,
                } : undefined,
                routes: this._routes(),
                fetch: this._fetch,
                websocket: websocketHandlers(this._behavior),
            });
            this._servers.push(server);
        } catch (e) {
            /* the callback is told */
        }
        cb(server);
        return this;
    }

    publish(topic, message, isBinary, compress) {
        let published = false;
        for (const server of this._servers) {
            published = server.publish(text(topic), frame(message, isBinary), compress) > 0 || published;
        }
        return published;
    }

    numSubscribers(topic) {
        return this._servers.reduce((count, server) => count + server.subscriberCount(text(topic)), 0);
    }

    /* there are no server names: all of it is the one router */
    domain() {
        return this;
    }

    close() {
        for (const server of this._servers.splice(0)) server.stop(true);
        return this;
    }
}

for (const [name, method] of [['get', 'GET'], ['post', 'POST'], ['options', 'OPTIONS'], ['del', 'DELETE'], ['patch', 'PATCH'],
    ['put', 'PUT'], ['head', 'HEAD'], ['connect', 'CONNECT'], ['trace', 'TRACE'], ['any', '*']]) {
    TemplatedApp.prototype[name] = function (pattern, handler) {
        return this._add(method, pattern, handler);
    };
}

/* The entity tag Express gives a body, as the addon makes it */
const etag = (entity, weak) => {
    const length = typeof entity === 'string' ? Buffer.byteLength(entity)
        : ArrayBuffer.isView(entity) || entity instanceof ArrayBuffer || entity instanceof SharedArrayBuffer ? entity.byteLength : -1;
    if (length < 0) throw new Error('Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.');
    return `${weak ? 'W/' : ''}"${length.toString(16)}-${Bun.SHA1.hash(entity, 'base64').slice(0, 27)}"`;
};

/* uWS.readFile of the addon, on the fs of Bun: the stat of a file and, when it is a regular file of at most maxSize
 * bytes, its bytes, told with the stat of what was opened. The same steps (stat; then open, fstat, read, close), each
 * a trip to Bun's thread pool, with Bun's errors. The stat is the same 18 numbers; Bun gives the times in
 * milliseconds only (a double, to about a microsecond), and the nanoseconds within the second are taken from them */
const statValues = (stat) => {
    const times = [stat.atimeMs, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs];
    const nanoseconds = times.map((ms) => Math.min(999999999, Math.round((ms - Math.floor(ms / 1000) * 1000) * 1e6)));
    return [stat.dev, stat.mode, stat.nlink, stat.uid, stat.gid, stat.rdev, stat.blksize, stat.ino, stat.size, stat.blocks,
        ...times, ...nanoseconds].map(Number);
};

const readFile = (path, maxSize, callback) => {
    if (typeof path !== 'string') throw new TypeError('readFile: path must be a string');
    if (typeof maxSize !== 'number' || !(maxSize >= 0)) throw new TypeError('readFile: maxSize must be a number, 0 or more');
    if (typeof callback !== 'function') throw new TypeError('readFile: callback must be a function');
    if (path.includes('\0')) throw new TypeError('readFile: path must not contain null bytes');
    const fs = require('fs');
    fs.stat(path, (err, stat) => {
        if (err) return callback(err, undefined, undefined);
        if (!stat.isFile() || stat.size > maxSize) return callback(null, undefined, statValues(stat));
        /* not blocking, as the addon: a FIFO put at the path since the stat would hold a thread in open() */
        const { O_RDONLY, O_NONBLOCK = 0, O_NOCTTY = 0 } = fs.constants;
        fs.open(path, O_RDONLY | O_NONBLOCK | O_NOCTTY, (err, fd) => {
            if (err) return callback(err, undefined, statValues(stat));
            /* the descriptor is closed before the callback, whatever happened */
            const finish = (err, data, values) => fs.close(fd, () => callback(err, data, values));
            fs.fstat(fd, (err, opened) => {
                if (err) return finish(null, undefined, statValues(stat));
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
        });
    });
};

module.exports = {
    App: () => new TemplatedApp(undefined),
    etag,
    readFile,
    SSLApp: (options) => new TemplatedApp(options),
    us_listen_socket_close: (listenSocket) => listenSocket.stop(),
    us_socket_local_port: (socket) => socket.port,
    DISABLED: 0,
    SHARED_COMPRESSOR: 1,
    SHARED_DECOMPRESSOR: 256,
    DEDICATED_COMPRESSOR: 248,
    DEDICATED_DECOMPRESSOR: 3840,
};
