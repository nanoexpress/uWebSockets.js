/* The HTTP/1.1 core and WebSockets over TLS. The same bytes go over a TLS connection to a uWS.SSLApp and to a
 * node:https server that does the same, and what comes back is compared after decryption as protocol.js compares it:
 * byte for byte, with Date, Connection and Keep-Alive taken out, and whether the connection stays open. The client
 * makes the TLS records and cuts the TCP stream itself: one record per piece of the request, one record per byte
 * with all of them in one TCP write, or records and TCP writes both cut at random places. What only uWS has
 * (WebSockets, server names, client certificates) is checked against what it should do.
 * Bun serves with Bun.serve: there only what is answered is checked, of the cases that hold there.
 * The certificates under tls/ are for this test alone, see tls/README.md.
 * Run with: node tls.js, bun tls.js */
const uWS = require('../dist/index.js');
const https = require('https');
const tls = require('tls');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Duplex } = require('stream');

const isBun = process.versions.bun !== undefined;
let failures = 0;
let checked = 0;
let same = 0;

const file = (name) => path.join(__dirname, name);
const KEY = file('../misc/key.pem');
const CERT = file('../misc/cert.pem');
const fixture = (name) => file(`tls/${name}.pem`);
const pem = (name) => fs.readFileSync(fixture(name));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/* A seeded random, so that a failure can be run again: TLS_SEED=<n> node tls.js */
const seed = Number(process.env.TLS_SEED) || (Date.now() % 1000000);
let state = seed;
const random = (n) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
};

function report(name, ok, message) {
    if (isBun && notOnBun.has(name.replace(/, low memory$/, ''))) return;
    checked++;
    if (ok) return;
    failures++;
    console.error(`Test failed: ${name}\n${message}`);
}

/* ---- the apps: the same for each path on both ---- */

/* A body of any size up to 8 MB, the same bytes on both */
const LARGE = Buffer.alloc(8 * 1024 * 1024);
for (let i = 0; i < LARGE.length; i++) LARGE[i] = (i * 7 + (i >> 11)) & 255;

const echo = (m, u, p, v, h, b) => JSON.stringify({ m, u, p, v, h: h || null, b });

/* Counts of what the uWS apps saw, for the checks */
const seen = { served: 0, aborted: 0, getBody: 0, paused: 0, writeFailed: 0 };

/* A slow answer comes 20 ms after its request, once no client has written for 20 ms. A server that closes the
 * connection behind it would otherwise close it under bytes still on their way, which resets it, and a client that
 * writes once more before it reads loses the answers in front (RFC 9112 9.6). uWS closes at once */
let lastWrite = 0;
const later = (respond) => {
    const tick = () => (Date.now() - lastWrite < 20 ? setTimeout(tick, 5) : respond());
    setTimeout(tick, 20);
};

function addRoutes(app) {
    /* the length and hash of a body: onData, or getBody() where all of it came with the head; ?pause pauses the
     * response for a millisecond after each chunk */
    app.post('/sum', (res, req) => {
        const query = req.getQuery() || '';
        const hash = crypto.createHash('sha256');
        let length = 0;
        let aborted = false;
        res.onAborted(() => {
            aborted = true;
            seen.aborted++;
        });
        const respond = () => !aborted && res.cork(() => res.end(JSON.stringify({ length, sha256: hash.digest('hex') })));
        if (query.includes('getBody')) {
            const body = req.getBody();
            if (body !== undefined) {
                seen.getBody++;
                hash.update(Buffer.from(body));
                length = body.byteLength;
                return respond();
            }
        }
        res.onData((chunk, isLast) => {
            hash.update(Buffer.from(chunk));
            length += chunk.byteLength;
            if (query.includes('pause') && !isLast) {
                seen.paused++;
                res.pause();
                setTimeout(() => !aborted && res.resume(), 1);
            }
            if (isLast) respond();
        });
    });
    /* a large answer: /large/<size>/<how>, how is tryEnd (the whole body, again from where it stopped), chunks
     * (tryEnd in pieces of 64 KiB, as a file is read) or write (pieces of 64 KiB, the next one once it drained). The
     * last two take any size: the pieces of LARGE over again */
    app.get('/large/:size/:how', (res, req) => {
        const size = Number(req.getParameter(0));
        const how = req.getParameter(1);
        let aborted = false;
        res.onAborted(() => {
            aborted = true;
            seen.aborted++;
        });
        const piece = 64 * 1024;
        const part = (from, to) => LARGE.subarray(from % LARGE.length, from % LARGE.length + to - from);
        if (how === 'tryEnd') {
            const send = (offset) => res.tryEnd(LARGE.subarray(offset, size), size)[0];
            res.cork(() => send(0) || (seen.writeFailed++, res.onWritable(send)));
        } else if (how === 'chunks') {
            /* a piece that did not go all is offered again from where it stopped to its end */
            let start = 0;
            const send = (offset) => {
                while (start < size) {
                    const [ok, done] = res.tryEnd(part(offset, Math.min(start + piece, size)), size);
                    if (done) return true;
                    if (!ok) return false;
                    start += piece;
                    offset = start;
                }
                return true;
            };
            res.cork(() => send(0) || (seen.writeFailed++, res.onWritable(send)));
        } else {
            let offset = 0;
            const send = () => {
                while (offset < size) {
                    const ok = res.write(part(offset, Math.min(offset + piece, size)));
                    offset += piece;
                    if (!ok) return false;
                }
                res.end();
                return true;
            };
            res.cork(() => send() || (seen.writeFailed++, res.onWritable(() => {
                res.cork(send);
                return true;
            })));
        }
    });
    /* the routes of protocol.js */
    app.any('/*', (res, req) => {
        seen.served++;
        const path = req.getUrl();
        if (path === '/early') return res.end('early');
        const info = [req.getCaseSensitiveMethod(), req.getFullUrl(), path, req.isAncient() ? '1.0' : '1.1', req.getHeader('host')];
        const chunks = [];
        let aborted = false;
        res.onAborted(() => {
            aborted = true;
            seen.aborted++;
        });
        res.onData((chunk, isLast) => {
            chunks.push(Buffer.from(chunk.slice(0)));
            if (!isLast) return;
            const respond = () => !aborted && res.cork(() => answer(res, path, info, Buffer.concat(chunks).toString('latin1')));
            if (path.startsWith('/slow')) later(respond);
            /* /pending is not answered: its client goes away */
            else if (path !== '/pending') respond();
        });
    });
    return app;
}

function answer(res, path, info, body) {
    switch (path) {
        case '/stream': res.write('one'); return res.end('two');
        case '/te': res.writeHeader('Transfer-Encoding', 'chunked'); return res.end('hello');
        case '/cl': res.writeHeader('Content-Length', '5'); return res.end('hello');
        case '/cl-write': res.writeHeader('Content-Length', '5'); res.write('he'); return res.end('llo');
        case '/204': res.writeStatus('204 No Content'); return res.end('ignored');
        case '/304': res.writeStatus('304 Not Modified'); return res.end('ignored');
        case '/304-length': res.writeStatus('304 Not Modified'); return res.endWithoutBody(1234);
        case '/head-write': res.write('he'); return res.end('llo');
        case '/big': return res.end('x'.repeat(5000));
        case '/bigger': return res.end(LARGE.subarray(0, 4 * 1024 * 1024));
    }
    res.end(echo(...info, body));
}

function nodeServer() {
    return https.createServer({ key: fs.readFileSync(KEY), cert: fs.readFileSync(CERT) }, (req, res) => {
        const url = req.url;
        const target = url.split('?')[0];
        const path = target[0] === '/' || target === '*' ? target : target.slice(target.indexOf('/', target.indexOf('://') + 3) >>> 0) || '/';
        if (path === '/early') return res.end('early');
        if (path === '/sum') {
            const hash = crypto.createHash('sha256');
            let length = 0;
            req.on('data', (chunk) => {
                hash.update(chunk);
                length += chunk.length;
            });
            return req.on('end', () => res.end(JSON.stringify({ length, sha256: hash.digest('hex') })));
        }
        const large = path.match(/^\/large\/(\d+)\/(\w+)$/);
        if (large) {
            const body = LARGE.subarray(0, Number(large[1]));
            if (large[2] !== 'write') res.setHeader('Content-Length', body.length);
            let offset = 0;
            const send = () => {
                while (offset < body.length) {
                    const ok = res.write(body.subarray(offset, offset + 64 * 1024));
                    offset += 64 * 1024;
                    if (!ok) return res.once('drain', send);
                }
                res.end();
            };
            return send();
        }
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const respond = () => {
                switch (path) {
                    case '/stream': res.write('one'); return res.end('two');
                    case '/te': res.setHeader('Transfer-Encoding', 'chunked'); return res.end('hello');
                    case '/cl': res.setHeader('Content-Length', '5'); return res.end('hello');
                    case '/cl-write': res.setHeader('Content-Length', '5'); res.write('he'); return res.end('llo');
                    case '/204': res.statusCode = 204; return res.end('ignored');
                    case '/304': res.statusCode = 304; return res.end('ignored');
                    case '/304-length': res.statusCode = 304; res.setHeader('Content-Length', '1234'); return res.end();
                    case '/head-write': res.write('he'); return res.end('llo');
                    case '/big': return res.end('x'.repeat(5000));
                    case '/bigger': return res.end(LARGE.subarray(0, 4 * 1024 * 1024));
                }
                res.end(echo(req.method, url, path, req.httpVersion, req.headers.host, Buffer.concat(chunks).toString('latin1')));
            };
            if (path.startsWith('/slow')) later(respond);
            else respond();
        });
    });
}

/* ---- the cases of protocol.js ---- */

const H = 'Host: x\r\n';
const get = (path, more = '', version = '1.1') => `GET ${path} HTTP/${version}\r\n${H}${more}\r\n`;
const post = (path, more, body) => `POST ${path} HTTP/1.1\r\n${H}${more}\r\n${body}`;
const chunked = (body, path = '/echo') => post(path, 'Transfer-Encoding: chunked\r\n', body);
const headers = (n) => Array.from({ length: n }, (_, i) => `x${i}: ${i}\r\n`).join('');
const sized = (total) => { const start = `GET /echo HTTP/1.1\r\n${H}X: `; return start + 'v'.repeat(total - start.length - 4) + '\r\n\r\n'; };
const DIFFERENT_CLOSE = 'nothing behind Connection: close is read (RFC 9112 9.6); Node.js answers 400 to it in place of the responses in front';
const DIFFERENT_BAD = 'the request in front is answered first; Node.js answers 400 alone while the response in front has not begun';
const DIFFERENT_LENGTH = 'the length is said, Node.js ends the body by closing';
const DIFFERENT_FRAMING = 'refused before a handler sees it (RFC 9112 6.3); Node.js answers from the handler, then refuses the body';

/* [name, the request (or its parts), what is answered, why uWS differs on purpose] as in protocol.js */
const cases = [
    /* the end of a request */
    ['a head in pieces, Content-Length: 0', ['POST /echo HTTP/1.1\r\nHost: x\r\nContent-Le', 'ngth: 0\r\n\r\n'], '200 open'],
    ['a chunked body with a trailer', chunked('3\r\nabc\r\n0\r\nX-Trailer: 1\r\n\r\n') + get('/echo'), '200 200 open'],
    ['a chunked body in pieces', [chunked('3\r\nab'), 'c\r\n0\r', '\n\r', '\n' + get('/echo')], '200 200 open'],
    ['quick, then Connection: close, then one more', get('/echo') + get('/echo', 'Connection: close\r\n') + get('/echo'), '200 200 closed', DIFFERENT_CLOSE],
    /* pipelining */
    ['3 in one packet', get('/echo?1') + get('/echo?2') + get('/echo?3'), '200*3 open'],
    ['3 slow ones in one packet', get('/slow?1') + get('/slow?2') + get('/slow?3'), '200*3 open'],
    ['slow, then quick', get('/slow') + get('/echo') + get('/slow') + get('/echo'), '200*4 open'],
    ['slow ones with bodies', post('/slow', 'Content-Length: 3\r\n', 'abc') + chunked('3\r\ndef\r\n0\r\nX-Trailer: 1\r\n\r\n', '/slow') + get('/echo'), '200*3 open'],
    ['slow, then Connection: close, then one more', get('/slow') + get('/echo', 'Connection: close\r\n') + get('/echo'), '200 200 closed', DIFFERENT_CLOSE],
    ['a head split behind a slow one', [get('/slow') + 'GET /echo HT', 'TP/1.1\r\nHost: x\r\n\r\n'], '200 200 open'],
    ['a bad one behind a quick one', get('/echo') + 'GET /a b HTTP/1.1\r\n\r\n', '200 400 closed', DIFFERENT_BAD],
    ['a bad one behind a slow one', get('/slow') + 'GET /a b HTTP/1.1\r\n\r\n', '200 400 closed', DIFFERENT_BAD],
    ['100 behind a slow one', get('/slow') + get('/echo').repeat(100), '200*101 open'],
    /* more than 16 KiB held behind a large answer that waits for the client, which stops reading the socket: they go
     * on once it has left, and so does reading */
    ['1000 behind a large answer, then one more', [get('/bigger') + get('/echo').repeat(1000), 1001, get('/echo?last')], '200*1002 open'],
    ['1000 behind a slow large answer, then one more', [get('/slow') + get('/bigger') + get('/echo').repeat(1000), 1002, get('/echo?last')], '200*1003 open'],
    /* HTTP/1.0 */
    ['1.0 without Host', 'GET /echo HTTP/1.0\r\n\r\n', '200 closed', DIFFERENT_LENGTH],
    ['1.0 with Host', get('/echo', '', '1.0'), '200 closed', DIFFERENT_LENGTH],
    ['1.0 keep-alive, length known', get('/echo', 'Connection: keep-alive\r\n', '1.0') + get('/echo', 'Connection: keep-alive\r\n', '1.0'), '200 200 open',
        'uWS knows the length of what end() is given and keeps the connection; Node.js keeps it only for a length the app set'],
    ['1.0 body of unknown length', get('/stream', '', '1.0'), '200 closed'],
    ['1.0 keep-alive, body of unknown length', get('/stream', 'Connection: keep-alive\r\n', '1.0'), '200 closed'],
    ['1.0 chunked request body', `POST /echo HTTP/1.0\r\n${H}Connection: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n`, '200 closed',
        'the length is said; the connection closes as with Node.js (RFC 9112 6.1)'],
    ['1.0 HEAD', 'HEAD /echo HTTP/1.0\r\n\r\n', '200 closed', 'the length is said'],
    ['1.0 Expect: 100-continue', `POST /echo HTTP/1.0\r\n${H}Expect: 100-continue\r\nContent-Length: 3\r\n\r\nabc`, '200 closed',
        'the length is said; no 100 Continue goes to HTTP/1.0 (RFC 9110 10.1.1), as with Node.js'],
    ['1.0 with a field line without a colon', 'GET /echo HTTP/1.0\r\nHost\r\n\r\n', '400 closed'],
    ['HTTP/1.2', get('/echo', '', '1.2'), '400 closed'],
    ['HTTP/2.0', get('/echo', '', '2.0'), '400 closed', 'versions other than 1.0 and 1.1 are refused, as before; Node.js takes 2.0 and closes'],
    /* the size of the head */
    ['head of 16384 bytes', sized(16384), '200 open'],
    ['head of 16400 bytes', sized(16400), '431 closed', 'uWS counts every byte of the head, Node.js only the URL, the names and the values'],
    ['head of 70000 bytes', sized(70000), '431 closed'],
    ['URL of 16000 bytes', get('/' + 'u'.repeat(16000)), '200 open'],
    ['URL of 17000 bytes', get('/' + 'u'.repeat(17000)), '431 closed'],
    ['1000 headers', get('/echo', headers(999)), '200 open'],
    ['1001 headers', get('/echo', headers(1000)), '431 closed'],
    ['head over the limit in pieces', [`GET /echo HTTP/1.1\r\n${H}X: `, 'v'.repeat(9000), 'v'.repeat(9000), '\r\n\r\n'], '431 closed'],
    /* the request target, and Host */
    ['absolute URL', get('http://example.com/path?x=1'), '200 open'],
    ['absolute URL without a path', get('http://example.com'), '200 open'],
    ['absolute URL in pieces', ['GET http:', '//example.com/p HTTP/1.1\r\nHost: x\r\n\r\n'], '200 open'],
    ['absolute URL without Host', 'GET http://example.com/p HTTP/1.1\r\n\r\n', '400 closed', 'Node.js answers with a response of its own, chunked'],
    ['OPTIONS *', 'OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n', '200 open'],
    ['GET *', get('*'), '400 closed', '* is the target of OPTIONS alone (RFC 9112 3.2.4); Node.js takes it'],
    ['absolute URL with < in its host', get('http://exa<mple.com/p'), '400 closed'],
    ['no slash', get('noslash'), '400 closed'],
    ['empty Host', 'GET /echo HTTP/1.1\r\nHost:\r\n\r\n', '200 open'],
    ['no Host', 'GET /echo HTTP/1.1\r\n\r\n', '400 closed', 'Node.js answers with a response of its own, chunked'],
    ['two Host', 'GET /echo HTTP/1.1\r\nHost: x\r\nHost: y\r\n\r\n', '400 closed', 'a repeated Host is refused, as before (RFC 9112 3.2); Node.js takes the first'],
    ['Host with spaces and , @ ? #', 'GET /echo HTTP/1.1\r\nHost: a b,c@d?e#f\r\n\r\n', '200 open'],
    /* the framing of responses */
    ['Transfer-Encoding of the app', get('/te'), '200 open'],
    ['Content-Length of the app', get('/cl'), '200 open'],
    ['Content-Length of the app, then write', get('/cl-write'), '200 open'],
    ['204 with a body', get('/204') + get('/echo'), '204 200 open'],
    ['304 with a body', get('/304') + get('/echo'), '304 200 open'],
    ['304 with the length of the 200', get('/304-length'), '304 open'],
    ['HEAD', 'HEAD /echo HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open', 'the length of the body is said, as for GET (RFC 9110 9.3.2)'],
    ['HEAD, written in parts', 'HEAD /head-write HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open'],
    ['HEAD, Transfer-Encoding of the app', 'HEAD /te HTTP/1.1\r\nHost: x\r\n\r\n' + get('/echo'), '200 200 open'],
    ['1.0 keep-alive, length set', get('/cl', 'Connection: keep-alive\r\n', '1.0'), '200 open'],
    /* the framing of requests, refused before a handler sees it */
    ['Content-Length: 5a', post('/early', 'Content-Length: 5a\r\n', 'hello'), '400 closed'],
    ['two different Content-Length', post('/early', 'Content-Length: 5\r\nContent-Length: 6\r\n', 'hello!'), '400 closed'],
    ['Content-Length and Transfer-Encoding', post('/echo', 'Content-Length: 3\r\nTransfer-Encoding: chunked\r\n', '0\r\n\r\n'), '400 closed'],
    ['Transfer-Encoding: xchunked', post('/early', 'Transfer-Encoding: xchunked\r\n', '5\r\nhello\r\n0\r\n\r\n'), '400 closed', DIFFERENT_FRAMING],
    ['two Transfer-Encoding', post('/early', 'Transfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n', '5\r\nhello\r\n0\r\n\r\n'), '400 closed', DIFFERENT_FRAMING],
    ['Transfer-Encoding: gzip, CHUNKED', post('/echo', 'Transfer-Encoding: gzip, CHUNKED\r\n', '5\r\nhello\r\n0\r\n\r\n'), '200 open'],
    ['a LF alone behind a chunk', chunked('5\r\nhello\n0\r\n\r\n'), '400 closed'],
    ['a chunk extension', chunked('5;name="va;lue"\r\nhello\r\n0\r\n\r\n'), '200 open'],
    ['a trailer folded', chunked('0\r\na: b\r\n c\r\n\r\n'), '400 closed'],
    ['a CR alone in a value', `GET /echo HTTP/1.1\r\n${H}X: a\rb\r\n\r\n`, '400 closed'],
    ['bare LF', `GET /echo HTTP/1.1\n${H}\r\n`, '400 closed'],
    ['obs-fold', `GET /echo HTTP/1.1\r\n${H}X: y\r\n z\r\n\r\n`, '400 closed'],
];

/* What Bun.serve does otherwise, for what does not hold there */
const notOnBun = new Map();
for (const name of ['3 slow ones in one packet', 'slow, then quick', 'slow ones with bodies', 'slow, then Connection: close, then one more',
    'a head split behind a slow one', 'a bad one behind a slow one', '100 behind a slow one', '1000 behind a slow large answer, then one more']) {
    notOnBun.set(name, 'closes the connection, without an answer, when a request comes in behind one that is not answered yet');
}
notOnBun.set('a chunked body with a trailer', 'reads the trailer as the next request, and answers 400 to it');
for (const name of ['a bad one behind a quick one', 'HTTP/1.2', 'HTTP/2.0', 'bare LF']) notOnBun.set(name, 'answers 505');
for (const name of ['1.0 keep-alive, length known', '1.0 keep-alive, length set']) notOnBun.set(name, 'closes the connection after any answer to HTTP/1.0');
notOnBun.set('1.0 chunked request body', 'answers 400');
notOnBun.set('1.0 Expect: 100-continue', 'sends 100 Continue to HTTP/1.0');
notOnBun.set('1000 headers', 'answers 431');
notOnBun.set('OPTIONS *', 'answers 400');
notOnBun.set('absolute URL with < in its host', 'takes it');
notOnBun.set('two Host', 'takes the first');
notOnBun.set('a trailer folded', 'answers the request before it reads the trailers, then refuses them');
notOnBun.set('Transfer-Encoding: gzip, CHUNKED', 'answers 400');
notOnBun.set('1000 behind a large answer, then one more', 'answers the first, then closes the connection as requests come in behind it');
notOnBun.set('three answers of 3 MB pipelined', 'closes the connection as requests come in behind one that is not answered yet');
for (const what of ['without close_notify', 'with close_notify']) {
    notOnBun.set(`a client that goes away in the middle of an answer by tryEnd, ${what}`, 'src/bun.js gives Bun.serve the whole answer at once: it is done before the client goes away');
}
notOnBun.set('the upgrade behind two pipelined requests', 'closes the connection as requests come in behind one that is not answered yet: the upgrade comes alone');

/* ---- the client ---- */

/* The TCP connection under a TLS client. What TLS writes is sent on in whole records with a pause behind each
 * ('records'), held and sent in one write once release() is called ('one'), or cut at random places with random
 * pauses ('random'). The client can read slowly, and go away with or without TLS's close_notify */
class Wire extends Duplex {
    constructor(socket, mode) {
        super();
        this.socket = socket;
        this.mode = mode;
        this.out = Buffer.alloc(0);
        this.held = mode === 'one';
        this.records = 0;
        this.pumping = false;
        this.idle = [];
        socket.on('data', (chunk) => this.push(chunk) || socket.pause());
        socket.on('end', () => this.push(null));
        socket.on('error', (error) => this.destroy(error));
        socket.on('close', () => this.destroy());
    }

    _read() {
        this.socket.resume();
    }

    _write(chunk, encoding, callback) {
        this.out = Buffer.concat([this.out, chunk]);
        this.pump();
        callback();
    }

    _final(callback) {
        this.flushed().then(() => {
            this.socket.end();
            callback();
        });
    }

    _destroy(error, callback) {
        this.socket.destroy();
        callback(error);
    }

    /* the length of the records that are whole at the start of what is to go */
    wholeRecords(limit) {
        let length = 0;
        while (length + 5 <= this.out.length && length + 5 + this.out.readUInt16BE(length + 3) <= this.out.length) {
            length += 5 + this.out.readUInt16BE(length + 3);
            this.records++;
            if (length >= limit) break;
        }
        return length;
    }

    async pump() {
        if (this.pumping) return;
        this.pumping = true;
        while (this.out.length && !this.held && !this.socket.destroyed) {
            const length = this.mode === 'random' ? 1 + random(Math.min(this.out.length, 1 + random(3000))) : this.wholeRecords(this.mode === 'records' ? 1 : Infinity);
            if (!length) break;
            this.socket.write(this.out.subarray(0, length));
            lastWrite = Date.now();
            this.out = this.out.subarray(length);
            if (this.mode !== 'one') await sleep(this.mode === 'random' ? random(3) : 5);
        }
        this.pumping = false;
        if (!this.out.length) this.idle.splice(0).forEach((resolve) => resolve());
    }

    release() {
        this.held = false;
        this.pump();
    }

    flushed() {
        return this.out.length && !this.socket.destroyed ? new Promise((resolve) => this.idle.push(resolve)) : Promise.resolve();
    }
}

/* A TLS connection to the port. On Bun the TLS client runs on the socket itself */
async function connect(port, options = {}) {
    const tlsOptions = { rejectUnauthorized: false, servername: options.servername, cert: options.cert, key: options.key, ca: options.ca };
    let wire = null;
    let tlsSocket;
    if (isBun || options.mode === 'direct') {
        tlsSocket = tls.connect({ ...tlsOptions, port, host: '127.0.0.1' });
    } else {
        const socket = net.connect(port, '127.0.0.1');
        socket.setNoDelay(true);
        await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject));
        wire = new Wire(socket, options.mode || 'records');
        wire.held = false;
        tlsSocket = tls.connect({ ...tlsOptions, socket: wire });
    }
    await new Promise((resolve, reject) => tlsSocket.once('secureConnect', resolve).once('error', reject));
    if (wire && options.mode === 'one') wire.held = true;
    return { tlsSocket, wire };
}

/* Each piece as a record of its own (TLS cuts one of more than 16 KiB) */
async function writeRecords(tlsSocket, pieces) {
    for (const piece of pieces) {
        if (tlsSocket.destroyed) return;
        await new Promise((resolve) => tlsSocket.write(piece, 'latin1', resolve));
    }
}

/* The pieces a request goes in for a way of sending it */
function cut(request, mode) {
    const parts = (Array.isArray(request) ? request : [request]).filter((part) => typeof part === 'string');
    if (mode === 'one') {
        /* a record for each byte, or for each 64 of a large request */
        const whole = parts.join('');
        const size = whole.length > 4096 ? 64 : 1;
        return Array.from({ length: Math.ceil(whole.length / size) }, (_, i) => whole.slice(i * size, i * size + size));
    }
    if (mode === 'random') {
        const whole = parts.join('');
        const pieces = [];
        for (let at = 0; at < whole.length;) {
            const length = 1 + random(Math.min(whole.length - at, random(2) ? 40 : 3000));
            pieces.push(whole.slice(at, at + length));
            at += length;
        }
        return pieces;
    }
    return parts;
}

/* Sends the request and gives what came back, and whether the connection was closed, once nothing more came for a
 * while after all was sent and the answers expected came (a slow server, as a build with sanitizers, gets the time) */
async function send(port, request, { mode = 'records', idle = 200, end = null, behind = null, answers = 0, ...options } = {}) {
    let connection;
    try {
        connection = await connect(port, { mode, ...options });
    } catch (error) {
        return { data: '', closed: true, error };
    }
    const { tlsSocket, wire } = connection;
    return new Promise((resolve) => {
        const chunks = [];
        let timer = null;
        let done = false;
        let sent = false;
        const answered = () => outcome({ data: Buffer.concat(chunks).toString('latin1') }).split(' ').length - 1;
        const finish = (closed) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            tlsSocket.destroy();
            resolve({ data: Buffer.concat(chunks).toString('latin1'), closed, records: wire && wire.records });
        };
        const wait = () => {
            clearTimeout(timer);
            timer = setTimeout(() => finish(false), idle);
        };
        tlsSocket.on('data', (chunk) => {
            chunks.push(chunk);
            if (sent) wait();
        });
        tlsSocket.on('end', () => finish(true));
        tlsSocket.on('close', () => finish(true));
        tlsSocket.on('error', () => finish(true));
        /* a number among the parts waits for that many answers before the parts behind it */
        (async () => {
            let group = [];
            for (const part of [...(Array.isArray(request) ? request : [request]), null]) {
                if (typeof part === 'string') {
                    group.push(part);
                    continue;
                }
                await writeRecords(tlsSocket, cut(group, mode));
                group = [];
                if (part === null && end === 'close_notify') {
                    /* in 'one' mode in the same TCP write as the request */
                    const queued = wire ? wire.out.length : 0;
                    tlsSocket.end();
                    if (wire && wire.held) await until(() => wire.out.length > queued, 1000);
                    if (wire && behind) wire.out = Buffer.concat([wire.out, behind]);
                }
                if (wire) {
                    wire.release();
                    await wire.flushed();
                    wire.held = mode === 'one';
                }
                if (part !== null) await until(() => answered() >= part, 30000);
            }
            /* TCP's FIN without TLS's close_notify */
            if (end === 'fin' && wire) wire.socket.end();
            await until(() => done || answered() >= answers, 30000);
            sent = true;
            wait();
        })();
    });
}

const tidy = (data) => data.replace(/^(Date|Connection|Keep-Alive): .*\r\n/gim, '');
const outcome = ({ data, closed }) => [...data.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => match[1]).concat(closed ? 'closed' : 'open').join(' ');
const expanded = (expect) => expect.replace(/(\d{3})\*(\d+)/g, (_, status, times) => Array(Number(times)).fill(status).join(' '));
const compact = (text) => text.replace(/\b(\d{3})( \1\b)+/g, (run, status) => `${status}*${run.split(' ').length}`);
const shown = (data) => JSON.stringify(data.length > 600 ? `${data.slice(0, 400)}…(${data.length} bytes, sha256 ${sha256(Buffer.from(data, 'latin1')).slice(0, 12)})` : data);

/* The same request to both servers, compared as protocol.js compares */
async function compare(name, ports, request, expect, why, options = {}) {
    options = { answers: expanded(expect).split(' ').length - 1, ...options };
    const u = await send(ports.uws, request, options);
    /* Windows and macOS: uWS closes right after refusing, with bytes of the request still unread, and the reset that
     * makes can lose what was sent last at the client. Cut at random places, a request can still be coming then: a close
     * that lost the answers at its end is taken there (the owner's choice; a lingering close in the core would keep them) */
    /* the same after Connection: close, with a request behind it unread: the answers in front can go too */
    const statuses = expanded(expect).split(' '), got = outcome(u).split(' ');
    const lostAtClose = statuses.at(-1) === 'closed' && got.at(-1) === 'closed' && got.length < statuses.length
        && got.slice(0, -1).every((status, i) => status === statuses[i]);
    if (options.mode === 'random' && (process.platform === 'win32' || process.platform === 'darwin') && lostAtClose) {
        report(name, true, '');
        return;
    }
    report(name, outcome(u) === expanded(expect), `  expected ${expect}${why ? ` (${why})` : ''}\n  actual   ${compact(outcome(u))}`);
    if (why || isBun) return;
    const n = await send(ports.node, request, { ...options, mode: 'records' });
    const ok = tidy(u.data) === tidy(n.data) && u.closed === n.closed;
    if (ok) same++;
    report(name, ok, `  node:https ${shown(tidy(n.data))} ${n.closed ? 'closed' : 'open'}\n  uWS        ${shown(tidy(u.data))} ${u.closed ? 'closed' : 'open'}`);
}

async function inBatches(list, size, run) {
    for (let i = 0; i < list.length; i += size) await Promise.all(list.slice(i, i + size).map(run));
}

/* ---- bodies and answers of several MB ---- */

/* A request body sent in records of random sizes, as fast as the server takes it */
const sumRequest = (query, body, how) => {
    if (how === 'length') return [`POST /sum?${query} HTTP/1.1\r\n${H}Content-Length: ${body.length}\r\n\r\n`, body];
    const pieces = [`POST /sum?${query} HTTP/1.1\r\n${H}Transfer-Encoding: chunked\r\n\r\n`];
    for (let at = 0; at < body.length;) {
        const length = Math.min(body.length - at, 1 + random(200000));
        pieces.push(`${length.toString(16)}\r\n`, body.subarray(at, at + length), '\r\n');
        at += length;
    }
    pieces.push('0\r\n\r\n');
    return pieces;
};

/* What came back for a request whose parts may be Buffers, read fast or slowly */
async function exchange(port, parts, { slow = false, mode = 'records', ...options } = {}) {
    const { tlsSocket, wire } = await connect(port, { mode, ...options });
    return new Promise((resolve) => {
        const chunks = [];
        let length = 0;
        let timer = null;
        const finish = (closed) => {
            clearTimeout(timer);
            tlsSocket.destroy();
            resolve({ data: Buffer.concat(chunks), closed });
        };
        tlsSocket.on('data', (chunk) => {
            chunks.push(chunk);
            length += chunk.length;
            clearTimeout(timer);
            timer = setTimeout(() => finish(false), 300);
            if (slow) {
                /* a slow reader: 16 KiB at most every 2 ms */
                tlsSocket.pause();
                setTimeout(() => tlsSocket.resume(), 2);
            }
        });
        tlsSocket.on('close', () => finish(true));
        tlsSocket.on('error', () => finish(true));
        (async () => {
            for (const part of parts) {
                if (tlsSocket.destroyed) return;
                if (!tlsSocket.write(part)) await new Promise((resolve) => tlsSocket.once('drain', resolve));
            }
            /* all of it has reached the wire */
            await new Promise((resolve) => tlsSocket.write('', resolve));
            if (wire) wire.release();
        })();
    });
}

async function compareLarge(name, ports, parts, options = {}) {
    const [u, n] = await Promise.all([exchange(ports.uws, parts, options), isBun ? null : exchange(ports.node, parts, options)]);
    const answer = tidy(u.data.toString('latin1'));
    if (isBun) {
        report(name, answer.startsWith('HTTP/1.1 200 ') && !u.closed, `  ${shown(answer)} ${u.closed ? 'closed' : 'open'}`);
        return;
    }
    const other = tidy(n.data.toString('latin1'));
    const ok = answer === other && u.closed === n.closed;
    if (ok) same++;
    report(name, ok, `  node:https ${shown(other)} ${n.closed ? 'closed' : 'open'}\n  uWS        ${shown(answer)} ${u.closed ? 'closed' : 'open'}`);
}

/* Waits until the server has seen what it should, or gives up */
async function until(condition, ms = 2000) {
    for (const end = Date.now() + ms; !condition() && Date.now() < end;) await sleep(10);
    return condition();
}

/* ---- WebSockets ---- */

/* A WebSocket client: the upgrade may come behind pipelined requests, whose answers come first */
async function webSocket(port, { before = '', mode = 'records' } = {}) {
    const { tlsSocket, wire } = await connect(port, { mode });
    const key = crypto.randomBytes(16).toString('base64');
    const client = { tlsSocket, wire, answers: '', messages: [], closeFrame: null, closed: false, waiters: [], upgraded: false };
    let input = Buffer.alloc(0);
    let fragments = [];
    const wake = () => client.waiters.splice(0).forEach((resolve) => resolve());
    tlsSocket.on('data', (chunk) => {
        input = Buffer.concat([input, chunk]);
        if (!client.upgraded) {
            const at = input.indexOf('HTTP/1.1 101 ');
            const end = at < 0 ? -1 : input.indexOf('\r\n\r\n', at);
            if (end < 0) return;
            client.answers = input.subarray(0, at).toString('latin1');
            client.upgraded = input.subarray(at, end).toString('latin1').includes(crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'));
            input = input.subarray(end + 4);
        }
        for (;;) {
            if (input.length < 2) break;
            let length = input[1] & 127;
            let offset = 2;
            if (length === 126) {
                if (input.length < 4) break;
                length = input.readUInt16BE(2);
                offset = 4;
            } else if (length === 127) {
                if (input.length < 10) break;
                length = Number(input.readBigUInt64BE(2));
                offset = 10;
            }
            if (input.length < offset + length) break;
            const opcode = input[0] & 15;
            const fin = input[0] & 128;
            const payload = input.subarray(offset, offset + length);
            input = input.subarray(offset + length);
            if (opcode === 8) {
                client.closeFrame = { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString() };
            } else if (opcode === 0 || opcode === 1 || opcode === 2) {
                fragments.push(payload);
                if (fin) {
                    client.messages.push(Buffer.concat(fragments));
                    fragments = [];
                }
            }
        }
        wake();
    });
    tlsSocket.on('close', () => {
        client.closed = true;
        wake();
    });
    tlsSocket.on('error', () => {});
    client.next = () => new Promise((resolve) => client.waiters.push(resolve));
    client.until = async (condition, ms = 5000) => {
        const end = Date.now() + ms;
        while (!condition() && !client.closed && Date.now() < end) await Promise.race([client.next(), sleep(50)]);
        return condition();
    };
    client.frame = (opcode, payload) => {
        const mask = crypto.randomBytes(4);
        const length = payload.length;
        const head = length < 126 ? Buffer.from([128 | opcode, 128 | length])
            : length < 65536 ? Buffer.from([128 | opcode, 128 | 126, length >> 8, length & 255])
                : Buffer.concat([Buffer.from([128 | opcode, 128 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b; })()]);
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
        return Buffer.concat([head, mask, masked]);
    };
    client.send = (data, binary = false) => tlsSocket.write(client.frame(binary ? 2 : 1, Buffer.from(data)));
    client.close = (code, reason) => {
        const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
        payload.writeUInt16BE(code);
        payload.write(reason, 2);
        tlsSocket.write(client.frame(8, payload));
    };
    const upgrade = `GET /ws HTTP/1.1\r\n${H}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    await writeRecords(tlsSocket, cut([before + upgrade], mode));
    if (wire) wire.release();
    await client.until(() => client.upgraded);
    return client;
}

function addWebSockets(app, events) {
    app.ws('/ws', {
        maxPayloadLength: 32 * 1024 * 1024,
        maxBackpressure: 64 * 1024 * 1024,
        open: (ws) => {
            ws.subscribe('news');
            ws.getUserData().drains = 0;
        },
        message: (ws, message, isBinary) => {
            const text = isBinary ? '' : Buffer.from(message).toString();
            if (text.startsWith('publish:')) {
                app.publish('news', text.slice(8));
            } else if (text.startsWith('flood:')) {
                /* many large messages at once: backpressure builds, and drain comes as the client reads */
                const count = Number(text.slice(6));
                const results = [];
                for (let i = 0; i < count; i++) results.push(ws.send(Buffer.alloc(256 * 1024, i), true));
                events.flood = { results, buffered: ws.getBufferedAmount() };
            } else if (text === 'end') {
                ws.end(4001, 'bye');
            } else if (text === 'close') {
                ws.close();
            } else {
                ws.send(message, isBinary);
            }
        },
        drain: (ws) => {
            events.drains++;
        },
        close: (ws, code, message) => {
            events.closes.push({ code, reason: Buffer.from(message).toString() });
        },
    });
}

/* ---- the run ---- */

async function listen(app) {
    return new Promise((resolve) => app.listen('127.0.0.1', 0, (token) => resolve(token ? uWS.us_socket_local_port(token) : 0)));
}

async function main() {
    const events = { drains: 0, closes: [], flood: null };
    const app = addRoutes(uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT }));
    addWebSockets(app, events);
    const lowMemory = addRoutes(uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT, ssl_prefer_low_memory_usage: true }));
    const server = isBun ? null : nodeServer();
    const ports = {
        uws: await listen(app),
        lowMemory: await listen(lowMemory),
        node: server && await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    };

    /* the cases of protocol.js, each sent in records as protocol.js sends its pieces, in one record per byte all in
     * one TCP write, and in records and TCP writes cut at random places */
    const modes = isBun ? ['records'] : ['records', 'one', 'random'];
    const runs = [];
    for (const [name, request, expect, why] of cases) {
        if (isBun && notOnBun.has(name)) continue;
        for (const mode of modes) runs.push([`${name} (${mode})`, request, expect, why, mode]);
    }
    await inBatches(runs, 12, ([name, request, expect, why, mode]) => compare(name, ports, request, expect, why, { mode }));

    /* many small records: each byte of a request in its own, all in one TCP write. Not on Bun, whose TLS client makes
     * its own records on the socket */
    if (!isBun) {
        const u = await send(ports.uws, get('/echo?' + 'q'.repeat(300)), { mode: 'one' });
        report('a request in 300 records in one read', u.records > 300 && outcome(u) === '200 open', `  ${u.records} records, ${outcome(u)}`);
    }

    /* answers that are not read: a request waits for the answer in front of it to be sent */
    {
        const requests = 40000;
        const { tlsSocket } = await connect(ports.uws, { mode: 'direct' });
        tlsSocket.on('error', () => {});
        tlsSocket.pause();
        seen.served = 0;
        tlsSocket.write(get('/big').repeat(requests));
        for (let last = -1; last !== seen.served; await sleep(200)) last = seen.served;
        tlsSocket.destroy();
        report('answers that are not read are not kept', seen.served < requests / 4, `  ${seen.served} of ${requests} served`);
    }

    /* bodies and answers of several MB, also with ssl_prefer_low_memory_usage */
    const body = LARGE.subarray(0, 6 * 1024 * 1024 + 7);
    for (const [label, port] of [['', ports.uws], [', low memory', ports.lowMemory]]) {
        const p = { uws: port, node: ports.node };
        await compareLarge(`a body of 6 MB with Content-Length${label}`, p, sumRequest('', body, 'length'));
        await compareLarge(`a body of 6 MB, chunked${label}`, p, sumRequest('', body, 'chunked'));
        await compareLarge(`a body of 6 MB, paused after each chunk${label}`, p, sumRequest('pause', body, 'length'));
        await compareLarge(`a body of 6 MB in records cut at random${label}`, p, sumRequest('', body, 'chunked'), { mode: 'random' });
        for (const how of ['tryEnd', 'chunks', 'write']) {
            for (const slow of [false, true]) {
                await compareLarge(`an answer of 7 MB by ${how} to a ${slow ? 'slow' : 'fast'} reader${label}`, p, [get(`/large/${7 * 1024 * 1024 + 3}/${how}`)], { slow });
            }
        }
        await compareLarge(`three answers of 3 MB pipelined${label}`, p, [get('/large/3000000/tryEnd') + get('/large/3000001/write') + get('/large/3000002/chunks')], { slow: true });
    }
    report('the bodies were paused', seen.paused > 10, `  paused ${seen.paused} times`);
    report('the answers waited for the reader', seen.writeFailed > 0, '  no write failed');

    /* getBody(): all of a body that came with the head, in one record or in many in one read; not when it comes later.
     * On Bun it gives none: a body there is read by onData */
    if (!isBun) {
        const small = LARGE.subarray(0, 10000);
        const before = seen.getBody;
        await compareLarge('getBody(), the body in the record of the head', ports, [Buffer.concat([Buffer.from(`POST /sum?getBody HTTP/1.1\r\n${H}Content-Length: ${small.length}\r\n\r\n`), small])]);
        await compareLarge('getBody(), the body in 100 records in the read of the head', ports, [`POST /sum?getBody HTTP/1.1\r\n${H}Content-Length: ${small.length}\r\n\r\n`,
            ...Array.from({ length: 100 }, (_, i) => small.subarray(i * 100, i * 100 + 100))], { mode: 'one' });
        report('getBody() gave the bodies that came with their head', seen.getBody === before + 2, `  ${seen.getBody - before} of 2`);
        await compareLarge('getBody(), the body behind a pause', ports, [`POST /sum?getBody HTTP/1.1\r\n${H}Content-Length: ${small.length}\r\n\r\n`, small]);
        report('getBody() did not give a body that came later', seen.getBody === before + 2, `  ${seen.getBody - before} of 2`);
    }

    /* a client that goes away: in the middle of a body, of an answer, with or without close_notify */
    for (const [what, goAway] of [['without close_notify', (s) => s.destroy()], ['with close_notify', (s) => s.end()]]) {
        const before = seen.aborted;
        {
            const { tlsSocket } = await connect(ports.uws, { mode: 'direct' });
            tlsSocket.on('error', () => {});
            tlsSocket.write(`POST /sum HTTP/1.1\r\n${H}Content-Length: ${body.length}\r\n\r\n`);
            tlsSocket.write(body.subarray(0, 3000000));
            await sleep(50);
            goAway(tlsSocket);
        }
        report(`a client that goes away in the middle of a body, ${what}`, await until(() => seen.aborted === before + 1), `  ${seen.aborted - before} aborted`);
        for (const how of ['tryEnd', 'chunks', 'write']) {
            const before = seen.aborted;
            const { tlsSocket } = await connect(ports.uws, { mode: 'direct' });
            tlsSocket.on('error', () => {});
            let received = 0;
            tlsSocket.on('data', (chunk) => {
                received += chunk.length;
                if (received > 1000000 && !tlsSocket.destroyed) goAway(tlsSocket);
            });
            /* the server writes once more before it reads that the client left: an answer in pieces is longer than what
             * the kernel takes then (10 MB here, 4 to send and 6 received), or it would be complete, and no abort */
            tlsSocket.write(get(`/large/${how === 'tryEnd' ? 8 * 1024 * 1024 : 256 * 1024 * 1024}/${how}`));
            report(`a client that goes away in the middle of an answer by ${how}, ${what}`, await until(() => seen.aborted === before + 1), `  ${seen.aborted - before} aborted`);
            tlsSocket.destroy();
        }
        {
            const before = seen.aborted;
            const served = seen.served;
            const { tlsSocket } = await connect(ports.uws, { mode: 'direct' });
            tlsSocket.on('error', () => {});
            tlsSocket.write(get('/pending'));
            await until(() => seen.served > served);
            goAway(tlsSocket);
            report(`a client that goes away while its answer is pending, ${what}`, await until(() => seen.aborted === before + 1), `  ${seen.aborted - before} aborted`);
        }
    }

    /* the server still serves */
    await compare('a request after all of that', ports, get('/echo'), '200 open');

    /* a client that is done: close_notify or a FIN behind its last request. In one read only where the client makes
     * the records, not on Bun */
    await compare('a request, then close_notify', ports, get('/echo'), '200 closed', null, { end: 'close_notify' });
    if (!isBun) {
        await compare('a request and a FIN without close_notify in one read', ports, get('/echo'), '200 closed', null, { mode: 'one', end: 'fin' });
        await compare('a request and close_notify in one read', ports, get('/echo'), '200 closed', null, { mode: 'one', end: 'close_notify' });
        await compare('requests with bodies and close_notify in one read', ports, chunked('3\r\nabc\r\n0\r\n\r\n') + post('/echo', 'Content-Length: 3\r\n', 'def') + get('/echo'), '200*3 closed', null,
            { mode: 'one', end: 'close_notify' });
        await compare('a request, close_notify and a record behind it in one read', ports, get('/echo'), '200 closed', null, { mode: 'one', end: 'close_notify', behind: Buffer.from([23, 3, 3, 0, 5, 1, 2, 3, 4, 5]) });
    }

    /* a pipelined flood larger than a read of uSockets (512 KiB), answered as it comes: nothing of a read may be lost
     * when something is written in the middle of it. Bun.serve still closes such a connection. Client and server share a
     * thread: a second may pass between two answers */
    if (!isBun) {
        const count = 100000;
        const u = await send(ports.uws, get('/echo').repeat(count), { mode: 'direct', idle: 5000 });
        const answered = outcome(u).split(' ').length - 1;
        report('a pipelined flood larger than a read', answered === count && !u.closed, `  ${count} pipelined requests (3 MB): ${answered} answered, ${u.closed ? 'closed' : 'open'}`);
    }

    /* WebSockets over TLS */
    {
        const ws = await webSocket(ports.uws, { before: isBun ? '' : get('/slow') + get('/echo?behind') });
        report('the upgrade behind two pipelined requests', ws.upgraded && outcome({ data: ws.answers, closed: false }) === '200 200 open',
            `  upgraded ${ws.upgraded}, answers before ${JSON.stringify(ws.answers.slice(0, 200))}`);
        const messages = [Buffer.from('hello'), crypto.randomBytes(70000), crypto.randomBytes(1024 * 1024), crypto.randomBytes(16 * 1024 * 1024)];
        for (const message of messages) ws.send(message, true);
        await ws.until(() => ws.messages.length >= messages.length, 60000);
        report('echo of 5 B, 70 kB, 1 MB and 16 MB', messages.every((message, i) => ws.messages[i] && ws.messages[i].equals(message)),
            `  ${ws.messages.length} messages: ${ws.messages.map((m) => m.length).join(' ')}`);

        /* a message and close_notify in one read */
        if (!isBun) {
            const last = await webSocket(ports.uws, { mode: 'one' });
            last.wire.held = true;
            last.send('hello');
            const queued = last.wire.out.length;
            last.tlsSocket.end();
            await until(() => last.wire.out.length > queued, 1000);
            last.wire.release();
            await last.until(() => last.closed);
            report('echo of a message and close_notify in one read', String(last.messages) === 'hello' && last.closed, `  ${last.messages.length} messages, closed ${last.closed}`);
        }

        /* as the pipelined flood */
        if (!isBun) {
            const burst = await webSocket(ports.uws, { mode: 'direct' });
            const sent = Array.from({ length: 30000 }, (_, i) => Buffer.from(String(i).padEnd(100)));
            burst.tlsSocket.write(Buffer.concat(sent.map((message) => burst.frame(2, message))));
            await burst.until(() => burst.messages.length >= sent.length, 10000);
            report('echo of 30000 messages sent at once (3 MB)', sent.every((message, i) => burst.messages[i] && burst.messages[i].equals(message)),
                `  ${burst.messages.length} messages, closed ${burst.closed}`);
            burst.tlsSocket.destroy();
        }

        /* backpressure: the client stops reading, the server sends 16 MB, then the client reads */
        ws.messages.length = 0;
        ws.tlsSocket.pause();
        ws.send('flood:64');
        await until(() => events.flood);
        await sleep(100);
        ws.tlsSocket.resume();
        await ws.until(() => ws.messages.length >= 64, 60000);
        await until(() => events.drains > 0);
        const intact = ws.messages.length === 64 && ws.messages.every((message, i) => message.length === 256 * 1024 && message[0] === i && message[message.length - 1] === i);
        const flood = events.flood || { results: [], buffered: 0 };
        report('backpressure: 64 messages of 256 KiB to a client that waits', intact && flood.results.includes(0) && events.drains > 0,
            `  ${ws.messages.length} messages intact ${intact}, send results ${[...new Set(flood.results)]}, buffered ${flood.buffered}, drains ${events.drains}`);

        /* publish to all subscribers */
        const other = await webSocket(ports.uws, { mode: 'random' });
        ws.messages.length = 0;
        ws.send('publish:news for all');
        await Promise.all([ws.until(() => ws.messages.length), other.until(() => other.messages.length)]);
        report('publish to two subscribers', [ws, other].every((c) => c.messages.length === 1 && c.messages[0].toString() === 'news for all'),
            `  ${ws.messages.map(String)} / ${other.messages.map(String)}`);

        /* close: by the client, by the server with end(), and close() */
        ws.close(4000, 'done');
        await ws.until(() => ws.closed);
        report('close by the client', ws.closeFrame && ws.closeFrame.code === 4000 && events.closes.some((c) => c.code === 4000 && c.reason === 'done') && ws.closed,
            `  close frame ${JSON.stringify(ws.closeFrame)}, server saw ${JSON.stringify(events.closes)}, closed ${ws.closed}`);
        other.send('end');
        await other.until(() => other.closed);
        report('end() by the server', other.closeFrame && other.closeFrame.code === 4001 && other.closeFrame.reason === 'bye' && other.closed,
            `  close frame ${JSON.stringify(other.closeFrame)}, closed ${other.closed}`);
        const third = await webSocket(ports.uws);
        third.send('close');
        await third.until(() => third.closed);
        report('close() by the server', !third.closeFrame && third.closed && events.closes.some((c) => c.code === 1006), `  close frame ${JSON.stringify(third.closeFrame)}, closed ${third.closed}`);
    }

    /* the adapter has no server names, no getX509Certificate(), and asks for no client certificate */
    if (!isBun) {
        await partsOfReads();
        await serverNames();
        await clientCertificates();
    }

    app.close();
    lowMemory.close();
    if (server) server.close();
    const differences = cases.filter((c) => c[3]).length;
    console.log(isBun
        ? `tls (bun): ${checked} checked, ${notOnBun.size} cases left out as Bun.serve answers them otherwise, and server names and client certificates, ${failures} failed`
        : `tls: ${checked} checked, ${same} byte for byte as node:https, ${differences} cases different on purpose (×${modes.length} ways to send), ` +
          `seed ${seed}, ${failures} failed`);
    process.exit(failures ? 1 : 0);
}

/* A read that fills the buffer of uSockets is followed by the next one in the same turn, and the first may close the
 * connection, shut it down or make it a WebSocket. Where a read ends is up to the system: each case comes behind bodies
 * of different lengths, in one TCP write, and what is checked holds wherever that is */
async function partsOfReads() {
    let over = false;
    let behind = 0;
    const app = uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT });
    app.post('/body', (res) => {
        res.onAborted(() => {});
        res.onData((chunk, isLast) => isLast && res.end());
    }).get('/close', (res) => {
        over = true;
        res.close();
    }).get('/*', (res) => {
        if (over) behind++;
        res.end();
    }).ws('/ws', {
        message: (ws, message) => {
            if (over) behind++;
            const text = Buffer.from(message).toString();
            if (text === 'last') ws.send('last');
            if (text !== 'end') return;
            over = true;
            ws.end(4001, 'bye');
        },
    });
    const port = await listen(app);
    const inRecords = (data, size = 16380) => Array.from({ length: Math.ceil(data.length / size) }, (_, i) => data.subarray(i * size, i * size + size));
    /* messages without content, of a mask that makes each two bytes the start of one: they can be read from any record on */
    const empty = inRecords(Buffer.alloc(16380 * 64, Buffer.from([0x82, 0x80])));
    const upgrade = `GET /ws HTTP/1.1\r\n${H}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    const last = Buffer.from([0x81, 0x84, 0, 0, 0, 0, ...Buffer.from('last')]);
    const end = Buffer.from([0x81, 0x83, 0, 0, 0, 0, ...Buffer.from('end')]);
    const run = async (length, pieces, answer) => {
        over = false;
        behind = 0;
        const { tlsSocket, wire } = await connect(port, { mode: 'one' });
        let data = '';
        let closed = false;
        tlsSocket.on('error', () => {});
        tlsSocket.on('data', (chunk) => { data += chunk.toString('latin1'); });
        tlsSocket.on('close', () => { closed = true; });
        await writeRecords(tlsSocket, [`POST /body HTTP/1.1\r\n${H}Content-Length: ${length}\r\n\r\n`, ...inRecords(LARGE.subarray(0, length)), ...pieces]);
        wire.release();
        await until(() => closed || (answer && data.endsWith(answer)), 10000);
        await sleep(20);
        tlsSocket.destroy();
        return { data, closed };
    };
    for (let length = 2000000; length < 3000000; length += 130000) {
        const close = await run(length, [get('/close'), ...inRecords(Buffer.from(get('/more').repeat(20000)))]);
        report(`requests behind one that closes, after ${length} bytes`, close.closed && over && !behind, `  closed ${close.closed}, ${behind} handled`);
        const frames = await run(length, [upgrade, ...empty, last], 'last');
        report(`messages behind an upgrade, after ${length} bytes`, /^HTTP\/1\.1 200 OK[^]*HTTP\/1\.1 101 [^]*last$/.test(frames.data) && !frames.closed,
            `  ${JSON.stringify(frames.data.slice(0, 200))}… closed ${frames.closed}`);
    }
    for (let length = 2000000; length < 3000000; length += 130000) {
        over = false;
        behind = 0;
        const ws = await webSocket(port, { mode: 'one' });
        ws.wire.held = true;
        await writeRecords(ws.tlsSocket, [...inRecords(Buffer.alloc(length - length % 6, Buffer.from([0x82, 0x80]))), end, ...empty]);
        ws.wire.release();
        await ws.until(() => ws.closed, 10000);
        report(`messages behind end(), after ${length} bytes`, ws.closed && ws.closeFrame && ws.closeFrame.code === 4001 && !behind,
            `  closed ${ws.closed}, close frame ${JSON.stringify(ws.closeFrame)}, ${behind} handled`);
    }
    app.close();
}

/* The certificate the server showed, and what it answered */
async function ask(port, servername, request = get('/'), options = {}) {
    const { tlsSocket } = await connect(port, { servername, mode: 'direct', ...options });
    const subject = tlsSocket.getPeerCertificate().subject?.CN;
    return new Promise((resolve) => {
        let data = '';
        tlsSocket.on('data', (chunk) => {
            data += chunk;
            if (data.includes('\r\n\r\n')) {
                tlsSocket.destroy();
                resolve({ subject, body: data.slice(data.indexOf('\r\n\r\n') + 4) });
            }
        });
        tlsSocket.on('close', () => resolve({ subject, body: data && data.slice(data.indexOf('\r\n\r\n') + 4), closed: true }));
        tlsSocket.write(request);
    });
}

/* Server names: addServerName, domain(), missingServerName, removeServerName */
async function serverNames() {
    const missing = [];
    const app = uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT });
    const name = (n) => ({ key_file_name: fixture(`${n}-key`), cert_file_name: fixture(n) });
    app.addServerName('a.test', name('a.test'));
    app.domain('a.test').get('/*', (res) => res.end('routes of a.test'));
    app.domain('').get('/*', (res) => res.end('routes of the app'));
    app.missingServerName((hostname) => {
        missing.push(hostname);
        if (hostname === 'b.test') {
            app.addServerName('b.test', name('b.test')).domain('b.test').get('/*', (res) => res.end('routes of b.test')).domain('');
        }
    });
    const port = await listen(app);
    const expect = async (label, servername, subject, body) => {
        const got = await ask(port, servername);
        report(`server name: ${label}`, got.subject === subject && got.body === body, `  expected ${subject} "${body}", got ${got.subject} "${got.body}"`);
    };
    await expect('a.test', 'a.test', 'a.test', 'routes of a.test');
    await expect('none', undefined, undefined, 'routes of the app');
    await expect('one not known', 'c.test', undefined, 'routes of the app');
    await expect('added by missingServerName', 'b.test', 'b.test', 'routes of b.test');
    report('missingServerName was told', missing.includes('c.test') && missing.includes('b.test') && !missing.includes('a.test'), `  ${missing}`);

    /* removed while a connection of that name is open: new connections get the certificate and the routes of the app,
     * the open one keeps the routes of its name */
    const { tlsSocket } = await connect(port, { servername: 'a.test', mode: 'direct' });
    let data = '';
    let closed = false;
    tlsSocket.on('data', (chunk) => (data += chunk));
    tlsSocket.on('close', () => (closed = true));
    tlsSocket.on('error', () => {});
    tlsSocket.write(get('/'));
    await until(() => data.includes('routes of a.test'));
    app.removeServerName('a.test');
    await expect('a.test, removed', 'a.test', undefined, 'routes of the app');
    data = '';
    tlsSocket.write(get('/'));
    await until(() => closed || data.includes('\r\n\r\n'), 500);
    report('server name: a connection of a name that was removed', data.endsWith('routes of a.test') && !closed, `  ${JSON.stringify(data)} ${closed ? 'closed' : 'open'}`);
    tlsSocket.destroy();
    app.close();

    /* the handler writes to another connection, in the middle of the handshake of this one */
    let other = null;
    const writing = uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT });
    writing.ws('/ws', { open: (ws) => { other = ws; }, close: () => { other = null; } }).get('/*', (res) => res.end('ok'));
    writing.missingServerName((hostname) => other?.send(hostname));
    const second = await listen(writing);
    const ws = await webSocket(second);
    const answers = [];
    for (const hostname of ['c.test', 'd.test']) answers.push(await ask(second, hostname).then(({ body }) => body, (error) => error.code));
    await ws.until(() => ws.messages.length === 2, 500);
    report('a message sent by missingServerName', String(answers) === 'ok,ok' && String(ws.messages) === 'c.test,d.test' && !ws.closed,
        `  answers ${JSON.stringify(answers)}, messages ${JSON.stringify(String(ws.messages))}, ${ws.closed ? 'closed' : 'open'}`);
    ws.tlsSocket.destroy();
    writing.close();
}

/* Client certificates: with ca_file_name the server asks for one, and getX509Certificate() gives it */
async function clientCertificates() {
    const app = uWS.SSLApp({ key_file_name: KEY, cert_file_name: CERT, ca_file_name: fixture('ca') });
    app.get('/*', (res) => res.end(res.getX509Certificate()));
    const port = await listen(app);
    const normal = (text) => text.replace(/\s+/g, '');
    const withCert = await ask(port, undefined, get('/'), { cert: pem('client'), key: pem('client-key') });
    report('client certificate: getX509Certificate()', normal(withCert.body) === normal(pem('client').toString()), `  ${JSON.stringify(withCert.body.slice(0, 80))}`);
    const without = await ask(port, undefined);
    report('client certificate: none', without.body === '', `  ${JSON.stringify(without.body.slice(0, 80))}`);
    let refused = false;
    try {
        const stranger = await ask(port, undefined, get('/'), { cert: pem('stranger'), key: pem('stranger-key') });
        refused = stranger.closed && !stranger.body;
    } catch (error) {
        refused = true;
    }
    report('client certificate: one the CA did not sign is refused', refused, '  it was taken');
    app.close();
}

main();
