'use strict';

/* The HTTP/1.x client of the scenarios, on node:net, so that every byte in and out is the scenario's:
 * it sends exactly the request line and the header lines it is given (plus Host and Content-Length
 * when they are missing), a body in pieces with delays, chunked with trailers if asked; it reads
 * responses as they come on the wire, 1xx included, and keeps everything it observed in the
 * transcript. A connection can carry several requests, pipelined or not, and be half-closed or
 * dropped at any moment. To a server over TLS it speaks TLS (node:tls), without verifying the
 * server's certificate, and half-closes with close_notify. There it writes without Nagle's algorithm,
 * as HTTP clients do: each write is a record of its own, and one written after another would wait for
 * the server's ACK, which comes at once from node:https (its session tickets, sent after the handshake,
 * carry it) and up to 40 ms later from uWS, which sends them with its first answer */

const net = require('net');
const tls = require('tls');
const { realNow } = require('./environment');
const { text } = require('./serialize');

const HEAD_END = Buffer.from('\r\n\r\n');
const LAST_CHUNK = Buffer.from('\r\n0\r\n');
const CRLF = Buffer.from('\r\n');
const RESPONSE_TIMEOUT_MS = 3000;
const CLOSE_TIMEOUT_MS = 1000;

/* [[name, value], ...] from an object or a list of pairs; an array value is a field per element */
function headerList(headers) {
    const list = [];
    const pairs = headers === undefined ? [] : Array.isArray(headers) ? headers : Object.entries(headers);
    for (const [name, value] of pairs) {
        if (Array.isArray(value)) for (const each of value) list.push([name, String(each)]);
        else list.push([name, String(value)]);
    }
    return list;
}

function findHeader(list, name) {
    const pair = list.find(([key]) => key.toLowerCase() === name);
    return pair === undefined ? undefined : pair[1];
}

/* The pieces of a body: bytes, and { delay: ms } between them */
function bodyPieces(body) {
    if (body === undefined) return [];
    const pieces = Array.isArray(body) ? body : [body];
    return pieces.map((piece) => (typeof piece === 'string' ? Buffer.from(piece) : piece));
}

function requestHead(spec, pieces) {
    const method = spec.method ?? 'GET';
    const version = spec.version ?? '1.1';
    const headers = headerList(spec.headers);
    if (spec.host !== null && findHeader(headers, 'host') === undefined) headers.unshift(['Host', spec.host ?? 'compat.test']);
    if (spec.chunked) {
        if (findHeader(headers, 'transfer-encoding') === undefined) headers.push(['Transfer-Encoding', 'chunked']);
    } else if (spec.body !== undefined && findHeader(headers, 'content-length') === undefined) {
        const length = pieces.reduce((sum, piece) => (Buffer.isBuffer(piece) ? sum + piece.length : sum), 0);
        headers.push(['Content-Length', String(length)]);
    }
    let head = `${method} ${spec.path ?? '/'} HTTP/${version}\r\n`;
    for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
    const target = spec.path ?? '/';
    const shown = target.length > 80 ? `${target.slice(0, 80)}…` : target;
    return { method, line: `${method} ${shown} HTTP/${version}`, head: Buffer.from(head + '\r\n', 'latin1') };
}

function parseHead(textOfHead) {
    const lines = textOfHead.split('\r\n');
    const statusLine = lines[0];
    const match = /^HTTP\/\d\.\d (\d{3})/.exec(statusLine);
    const headers = [];
    for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(':');
        headers.push(colon === -1 ? [lines[i], ''] : [lines[i].slice(0, colon), lines[i].slice(colon + 1).trim()]);
    }
    return { statusLine, code: match ? Number(match[1]) : 0, headers };
}

/* A chunked body from offset: { end, body, trailers }, or null while bytes are missing. Once the
 * server closed the connection (ended), the body is the data of the chunks that came, marked incomplete */
function parseChunked(buf, offset, ended) {
    const parts = [];
    const missing = () => (ended ? { end: buf.length, body: Buffer.concat(parts), trailers: [], incomplete: true } : null);
    let at = offset;
    for (;;) {
        const lineEnd = buf.indexOf(CRLF, at);
        if (lineEnd === -1) return missing();
        const size = parseInt(buf.toString('latin1', at, lineEnd).split(';')[0], 16);
        if (Number.isNaN(size)) return { error: `bad chunk size line ${JSON.stringify(buf.toString('latin1', at, lineEnd))}` };
        at = lineEnd + 2;
        if (size === 0) {
            if (buf.length < at + 2) return missing();
            if (buf[at] === 13 && buf[at + 1] === 10) return { end: at + 2, body: Buffer.concat(parts), trailers: [] };
            const trailerEnd = buf.indexOf(HEAD_END, at);
            if (trailerEnd === -1) return missing();
            const trailers = parseHead('\r\n' + buf.toString('latin1', at, trailerEnd)).headers;
            return { end: trailerEnd + 4, body: Buffer.concat(parts), trailers };
        }
        if (buf.length < at + size + 2 && !ended) return null;
        parts.push(buf.subarray(at, at + size));
        at += size + 2;
    }
}

/* One response from the start of buf: { end, response }, or null while bytes are missing. Once the
 * server closed the connection (ended), what is there is the response, marked incomplete if short */
function parseResponse(buf, method, ended) {
    let offset = 0;
    const interim = [];
    for (;;) {
        const headEnd = buf.indexOf(HEAD_END, offset);
        if (headEnd === -1) {
            if (!ended) return null;
            const received = buf.toString('latin1', offset);
            return { end: buf.length, response: received ? { interim, received } : { interim } };
        }
        const head = parseHead(buf.toString('latin1', offset, headEnd));
        offset = headEnd + 4;
        if (head.code >= 100 && head.code < 200 && head.code !== 101) {
            interim.push({ status: head.statusLine, headers: head.headers });
            continue;
        }
        const response = { status: head.statusLine, code: head.code, headers: head.headers, body: Buffer.alloc(0), trailers: [], interim };
        if (method === 'HEAD' || head.code === 204 || head.code === 304 || head.code === 101) return { end: offset, response };
        const transferEncoding = findHeader(head.headers, 'transfer-encoding');
        if (transferEncoding !== undefined && /(^|,)\s*chunked\s*$/i.test(transferEncoding)) {
            /* thousands of small reads (over TLS, each write of the server) do not parse all chunks so far each */
            const chunked = ended || buf.includes(LAST_CHUNK, offset - 2) ? parseChunked(buf, offset, ended) : null;
            if (chunked === null) return null;
            if (chunked.error) return { end: buf.length, response: { ...response, error: chunked.error } };
            return { end: chunked.end, response: { ...response, body: chunked.body, trailers: chunked.trailers, incomplete: chunked.incomplete } };
        }
        const contentLength = findHeader(head.headers, 'content-length');
        if (contentLength !== undefined) {
            const length = Number(contentLength);
            if (buf.length - offset >= length) return { end: offset + length, response: { ...response, body: buf.subarray(offset, offset + length) } };
            if (!ended) return null;
            return { end: buf.length, response: { ...response, body: buf.subarray(offset), incomplete: true } };
        }
        if (!ended) return null;
        return { end: buf.length, response: { ...response, body: buf.subarray(offset) } };
    }
}

/* What a scenario gets back */
class Response {
    constructor(parsed) {
        this.status = parsed.code ?? 0;
        this.statusLine = parsed.status;
        this.rawHeaders = parsed.headers ?? [];
        this.headers = {};
        for (const [name, value] of this.rawHeaders) {
            const key = name.toLowerCase();
            if (this.headers[key] === undefined) this.headers[key] = value;
            else this.headers[key] = [].concat(this.headers[key], value);
        }
        this.body = parsed.body ?? Buffer.alloc(0);
        this.text = this.body.toString('utf8');
        this.trailers = parsed.trailers ?? [];
        this.interim = parsed.interim ?? [];
        this.error = parsed.error;
    }

    json() {
        return JSON.parse(this.text);
    }

    /* The cookies it sets, as a Cookie header sends them back */
    get cookies() {
        const setCookie = this.headers['set-cookie'];
        if (setCookie === undefined) return '';
        return [].concat(setCookie).map((line) => line.split(';')[0]).join('; ');
    }
}

/* The transcript entry of a response */
function entryOf(base, parsed) {
    const entry = { ...base };
    if (parsed.status !== undefined) {
        entry.status = parsed.status;
        entry.headers = parsed.headers;
        entry.body = text(parsed.body);
        if (parsed.trailers.length) entry.trailers = parsed.trailers;
    }
    if (parsed.interim && parsed.interim.length) entry.interim = parsed.interim;
    if (parsed.incomplete) entry.incomplete = true;
    if (parsed.received !== undefined) entry.received = parsed.received;
    if (parsed.error !== undefined) entry.error = parsed.error;
    return entry;
}

class Connection {
    constructor(toolkit, number, port, address = '127.0.0.1', secure = false) {
        this.toolkit = toolkit;
        this.number = number;
        this.socket = secure ? tls.connect({ port, host: address, rejectUnauthorized: false }).setNoDelay(true) : net.connect({ port, host: address });
        this.received = Buffer.alloc(0);
        this.unparsed = Buffer.alloc(0);
        this.sent = [];
        this.ended = false;
        this.error = undefined;
        this.waiters = [];
        this.connected = new Promise((resolve) => {
            this.socket.once(secure ? 'secureConnect' : 'connect', () => {
                toolkit.ports.client[number - 1] = this.socket.localPort;
                resolve(true);
            });
            this.socket.once('error', () => resolve(false));
        });
        this.socket.on('data', (data) => {
            this.received = Buffer.concat([this.received, data]);
            this.unparsed = Buffer.concat([this.unparsed, data]);
            this.changed();
        });
        this.socket.on('end', () => {
            this.ended = true;
            this.changed();
        });
        this.socket.on('close', () => {
            this.ended = true;
            this.changed();
        });
        this.socket.on('error', (err) => {
            this.error = err.code || err.message;
            this.ended = true;
            this.changed();
        });
    }

    changed() {
        const waiters = this.waiters;
        this.waiters = [];
        for (const wake of waiters) wake();
    }

    /* Until something arrives or the deadline passes; false then */
    wait(deadline) {
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter((each) => each !== wake);
                resolve(false);
            }, Math.max(0, deadline - realNow()));
            const wake = () => {
                clearTimeout(timer);
                resolve(true);
            };
            this.waiters.push(wake);
        });
    }

    /* Sends a request: { method, path, version, headers, host, body, chunked, trailers }. body is a
     * string, bytes, or a list of them with { delay: ms } in between. Resolves once it is written */
    async send(spec = {}) {
        const pieces = bodyPieces(spec.body);
        const { method, line, head } = requestHead(spec, pieces);
        this.sent.push({ method, line });
        await this.connected;
        this.write(head);
        for (const piece of pieces) {
            if (!Buffer.isBuffer(piece)) {
                await new Promise((resolve) => setTimeout(resolve, piece.delay));
            } else if (spec.chunked) {
                if (piece.length) this.write(Buffer.concat([Buffer.from(piece.length.toString(16) + '\r\n'), piece, CRLF]));
            } else {
                this.write(piece);
            }
        }
        if (spec.chunked) {
            const trailers = headerList(spec.trailers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
            this.write(Buffer.from(`0\r\n${trailers}\r\n`, 'latin1'));
        }
    }

    write(data) {
        if (!this.socket.destroyed) this.socket.write(typeof data === 'string' ? Buffer.from(data, 'latin1') : data);
    }

    /* The next response on this connection, kept in the transcript */
    async response({ timeout = RESPONSE_TIMEOUT_MS, slot } = {}) {
        const index = slot ?? this.toolkit.reserve();
        const { method, line } = this.sent.shift() ?? { method: 'GET', line: '(written by hand)' };
        const base = { kind: 'response', conn: this.number, request: line };
        const deadline = realNow() + timeout;
        await this.connected;
        for (;;) {
            const parsed = parseResponse(this.unparsed, method, this.ended);
            if (parsed !== null) {
                this.unparsed = this.unparsed.subarray(parsed.end);
                const response = parsed.response;
                if (response.status === undefined) response.error = this.error === undefined ? 'closed without a response' : `connection error ${this.error}`;
                this.toolkit.exchanges[index] = entryOf(base, response);
                return new Response(response);
            }
            if (!(await this.wait(deadline)) && realNow() >= deadline) {
                /* what arrived, read as if the connection had ended there: a head is compared as a head */
                const { response } = parseResponse(this.unparsed, method, true);
                response.error = `no response within ${timeout} ms`;
                this.toolkit.exchanges[index] = entryOf(base, response);
                return new Response(response);
            }
        }
    }

    /* Whether the bytes received so far contain the text, waiting for them up to timeout */
    async until(match, timeout = 2000) {
        const index = this.toolkit.reserve();
        const needle = Buffer.from(match);
        const deadline = realNow() + timeout;
        let ok = this.received.includes(needle);
        while (!ok && !this.ended && (await this.wait(deadline))) ok = this.received.includes(needle);
        ok = ok || this.received.includes(needle);
        this.toolkit.exchanges[index] = { kind: 'until', conn: this.number, match, ok };
        return ok;
    }

    /* Whether the server closes the connection within timeout */
    async closed(timeout = CLOSE_TIMEOUT_MS) {
        const index = this.toolkit.reserve();
        const value = await this.closedWithin(timeout);
        this.toolkit.exchanges[index] = { kind: 'closed', conn: this.number, value };
        return value;
    }

    async closedWithin(timeout) {
        const deadline = realNow() + timeout;
        while (!this.ended && (await this.wait(deadline)));
        return this.ended;
    }

    /* Stops reading (the server's writes then fill the socket buffers) and starts again */
    pause() {
        this.socket.pause();
    }

    resume() {
        this.socket.resume();
    }

    /* Half-close: the request side is done */
    end() {
        this.socket.end();
    }

    /* Drops the connection, as a client that goes away */
    abort() {
        this.socket.destroy();
    }
}

/* A connection is expected to close after this response: HTTP/1.0 without keep-alive, or close asked */
function closeExpected(spec, response) {
    const asked = (list) => /(^|,)\s*close\s*(,|$)/i.test(findHeader(list, 'connection') ?? '');
    if (asked(headerList(spec.headers)) || asked(response.rawHeaders)) return true;
    return spec.version === '1.0' && !/keep-alive/i.test(findHeader(headerList(spec.headers), 'connection') ?? '');
}

module.exports = { Connection, Response, closeExpected, headerList, parseResponse, CLOSE_TIMEOUT_MS };
