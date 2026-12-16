/* express.compression() against Express with the npm package compression in its place: both get the same application and
 * the same requests, and what the client, the route and the middleware around it see is compared: the status, the
 * headers, the body after decoding, the events of the response and what its methods return. First the cases that are
 * written down, then random ones, over uWS, over node:http and without the addon; and what is this package's alone.
 * Run with each engine, after the build copied src to dist: node compression.js, bun compression.js (CASES=<how many
 * random responses>, SEED; a case that differs is printed with the seed that makes it alone) */
'use strict';

/* as on a machine where the addon does not load, see no-addon.js */
const NO_ADDON = process.argv.includes('--no-addon');
if (NO_ADDON) process.dlopen = (module, file) => { throw Object.assign(new Error(`${file}: none`), { code: 'ERR_DLOPEN_FAILED' }); };

const assert = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const { once } = require('events');
const fs = require('fs');
const http = require('http');
const http2 = require('http2');
const net = require('net');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { Worker } = require('worker_threads');
const zlib = require('zlib');
const morgan = require('morgan');
const onHeaders = require('on-headers');
const responseTime = require('response-time');
const session = require('express-session');
const own = require('../../dist/index.js');
const { random } = require('./lib/differential');

const isBun = process.versions.bun !== undefined;
const CASES = Number(process.env.CASES || 4000);
const SEED = Number(process.env.SEED || 1);
const PACKAGE = { name: 'package', express: require('express'), compression: require('compression') };
const OWN = { name: 'own', express: own, compression: own.compression };
const { BROTLI_PARAM_QUALITY, BROTLI_PARAM_LGWIN, BROTLI_PARAM_MODE, BROTLI_PARAM_SIZE_HINT } = zlib.constants;

const tests = [];
const test = (name, run) => tests.push({ name, run });

/* ---- bodies ---- */

const WORDS = ['compression', ' ', '{"id":', '42', ',"name":"Ada"}', 'lorem ipsum ', '\n', 'x'.repeat(9)];
const text = random(1);
const TEXT = Array.from({ length: 400000 }, () => text.pick(WORDS)).join('').slice(0, 1600000);
const BYTES = crypto.createHash('shake256', { outputLength: 400000 }).update('1').digest();
const BODIES = {
    text: (length) => TEXT.slice(0, length),
    utf8: (length) => ('naïve ☃ 😀 ' + TEXT.slice(0, 2000)).repeat(Math.ceil(length / 2000)).slice(0, length).toWellFormed(),
    buffer: (length) => Buffer.from(TEXT.slice(0, length)),
    bytes: (length) => BYTES.subarray(0, length),
    array: (length) => new Uint8Array(Buffer.from(TEXT.slice(0, length))),
    hex: (length) => Buffer.from(TEXT.slice(0, length)).toString('hex'),
};
const decode = (raw, encoding) => (encoding === 'br' ? zlib.brotliDecompressSync(raw) : encoding === 'gzip' ? zlib.gunzipSync(raw)
    : encoding === 'deflate' ? zlib.inflateSync(raw) : encoding === 'zstd' ? zlib.zstdDecompressSync(raw) : raw);
const digest = (bytes) => `${bytes.length} bytes, ${crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 12)}`;

/* A body that encoding does not decode was not compressed: who reads it behind the middleware gets it so */
function decoded(raw, encoding) {
    try {
        return digest(decode(raw, encoding));
    } catch {
        return `${digest(raw)}, as they are`;
    }
}

const files = fs.mkdtempSync(path.join(os.tmpdir(), 'compression-'));
process.on('exit', () => fs.rmSync(files, { recursive: true, force: true }));
const FILES = { 'short.txt': TEXT.slice(0, 100), 'page.html': TEXT.slice(0, 5000), 'long.css': TEXT.slice(0, 200000), 'short.png': BYTES.subarray(0, 2000), 'long.zip': BYTES.subarray(0, 200000) };
for (const [name, content] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(files, name), content);
    fs.utimesSync(path.join(files, name), 1e9, 1e9);
}

/* ---- an application and its client ---- */

/* Middleware that wraps the same methods or listens for the head: (side, log) */
const AROUND = {
    morgan: (side, log) => morgan(':status :res[content-encoding] :res[vary] :res[content-length] :res[etag]', { stream: { write: (line) => log('morgan', line) } }),
    responseTime: () => responseTime((req, res) => res.setHeader('X-Response-Time', 'some')),
    onHeaders: (side, log) => (req, res, next) => {
        onHeaders(res, function listener() {
            log('head', this.statusCode, { ...this.getHeaders() });
            this.setHeader('X-Head', 'seen');
        });
        next();
    },
    session: () => session({ secret: 'secret', resave: true, saveUninitialized: true, genid: () => 'id' }),
    body: (side, log) => (req, res, next) => {
        const { write, end } = res;
        const parts = [];
        res.write = function (chunk, encoding) {
            parts.push(Buffer.from(chunk, encoding));
            return write.call(this, chunk, encoding);
        };
        res.end = function (chunk, encoding) {
            if (chunk) parts.push(Buffer.from(chunk, encoding));
            return end.call(this, chunk, encoding);
        };
        res.on('finish', () => log('body', decoded(Buffer.concat(parts), res.getHeader('Content-Encoding'))));
        next();
    },
    status: () => (req, res, next) => {
        onHeaders(res, function () { if (this.statusCode === 200) this.statusCode = 203; });
        next();
    },
    compression: (side) => side.compression({ threshold: 0 }),
};

const FILTERS = {
    all: () => () => true,
    none: () => () => false,
    header: (side) => (req, res) => !req.headers['x-no-compression'] && side.compression.filter(req, res),
    sees: (side, log) => (req, res) => { log('filter', res.statusCode, res.headersSent, { ...res.getHeaders() }); return side.compression.filter(req, res); },
    status: () => (req, res) => { res.statusCode = 202; return true; },
};

const tick = () => new Promise(setImmediate);
/* For what hangs. A body that is piped in small pieces goes to the thread pool for each, which takes seconds on a busy machine */
const LIMIT = 60000;
function within(ms, promise, what) {
    let timer;
    return Promise.race([promise, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}

/* What a route does is data: a list of [name of a step, ...arguments]. A route that writes waits for 'drain' when it is told
 * to; over is kept when the response has closed */
const STEPS = {
    status: ({ res }, code) => { res.status(code); },
    set: ({ res }, name, value) => { res.set(name, value); },
    setHeader: ({ res }, name, value) => { res.setHeader(name, value); },
    vary: ({ res }, field) => { res.vary(field); },
    json: ({ res }, length) => { res.json({ text: TEXT.slice(0, length) }); },
    send: ({ res }, kind, length) => { res.send(BODIES[kind](length)); },
    sendStatus: ({ res }, code) => { res.sendStatus(code); },
    file: ({ res }, name) => new Promise((resolve, reject) => res.sendFile(name, { root: files }, (err) => (err && !res.headersSent ? reject(err) : resolve()))),
    writeHead: ({ res }, ...args) => { res.writeHead(...args); },
    write: async ({ res, over, log }, kind, length, encoding) => {
        const more = res.write(BODIES[kind](length), encoding);
        log('write', more);
        if (!more) await Promise.race([new Promise((resolve) => res.once('drain', resolve)), over]);
    },
    end: ({ res, log }, kind, length, encoding) => {
        const ended = kind === undefined ? res.end() : res.end(BODIES[kind](length), encoding);
        if (ended === false) log('end', false);
    },
    flush: ({ res }) => { res.flush(); },
    flushHeaders: ({ res }) => { res.flushHeaders(); },
    trailer: ({ res }) => { res.setHeader('Trailer', 'X-Sum'); res.addTrailers({ 'X-Sum': '42' }); },
    tick,
    pause: () => new Promise((resolve) => setTimeout(resolve, 3)),
    pipe: ({ res }, kind, length, size) => {
        const body = BODIES[kind](length);
        Readable.from((function* () { for (let at = 0; at < length; at += size) yield body.slice(at, at + size); })(), { objectMode: false }).pipe(res);
    },
    fail: () => { throw new Error('the route failed'); },
    destroy: ({ res, over }) => {
        res.destroy();
        return over;
    },
    gone: ({ over }) => over,
};

const context = new AsyncLocalStorage();
let served = 0;
/* One server of a side for all cases, by the header X-Case of the request */
function serve(side, createServer = (app) => app.listen(0, '127.0.0.1')) {
    const app = side.express();
    const cases = new Map();
    app.set('env', 'test');
    app.use((req, res, next) => cases.get(req.headers['x-case'])(req, res, next));
    app.use((err, req, res, next) => (res.headersSent ? next(err) : res.status(err.status || 500).type('text').send(`${err.code} ${err.message}`)));
    /* where that fails as well, the page of Express has the stack */
    app.use((err, req, res, next) => {
        err.stack = err.message;
        next(err);
    });
    const server = createServer(app);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });

    /* Answers with what there was to see */
    async function visit({ method = 'GET', accept, headers = {}, options = {}, before = [], behind = [], steps, abort }) {
        const id = String(served++);
        /* what fails may take the connection with it, which the next request must not get */
        const alone = abort || options.level === 12 || options.windowBits === 8 || steps.some(([name]) => name === 'fail' || name === 'destroy');
        const log = [];
        /* with whether it runs in the context of the request, but for what may come of the end of the socket */
        const note = (what, ...seen) => log.push(what === 'close' || what === 'unpipe' ? [what, ...seen] : [what, context.getStore() === id, ...seen]);
        const router = side.express.Router();
        for (const name of before) router.use(AROUND[name](side, note));
        router.use(side.compression({ ...options, ...(options.filter && { filter: FILTERS[options.filter](side, note) }) }));
        for (const name of behind) router.use(AROUND[name](side, note));
        let closed, done;
        const over = new Promise((resolve) => (closed = resolve)), ran = new Promise((resolve) => (done = resolve));
        router.use(async (req, res) => {
            /* (no stream is piped for a small file here, whoever compresses) */
            for (const event of ['error', 'finish', ...(steps.some(([name]) => name === 'pipe') ? ['pipe', 'unpipe'] : [])]) res.on(event, () => note(event));
            res.on('close', () => {
                note('close', res.statusCode, { ...res.getHeaders() });
                closed();
            });
            try {
                for (const [name, ...args] of steps) await STEPS[name]({ res, over, log: note }, ...args);
            } finally {
                done();
            }
        });
        cases.set(id, (req, res, next) => context.run(id, router, req, res, next));
        if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
        const seen = await within(LIMIT, new Promise((resolve, reject) => {
            const asked = { ...headers, 'X-Case': id, ...(accept !== undefined && { 'Accept-Encoding': accept }) };
            const req = http.request({ agent: alone ? false : agent, port: server.address().port, host: '127.0.0.1', method, path: '/', headers: asked }, (res) => {
                const parts = [];
                const done = () => {
                    const raw = Buffer.concat(parts);
                    resolve({ status: res.statusCode, message: res.statusMessage, headers: res.headers, trailers: res.trailers, raw, complete: res.complete });
                };
                res.on('data', (part) => {
                    parts.push(part);
                    if (abort) req.destroy();
                });
                res.on('end', done).on('error', done);
            });
            req.on('error', (error) => (abort || error.code === 'ECONNRESET' ? resolve({ error: 'no answer' }) : reject(error)));
            req.end();
        }), `${side.name} did not answer`);
        await within(LIMIT, Promise.all([over, ran]), `${side.name}: no 'close'`);
        cases.delete(id);
        return { ...seen, log };
    }
    return { visit, close: () => { agent.destroy(); server.close(); server.closeAllConnections?.(); } };
}

/* What both have to have the same of. Some of the rest is the transport's, whoever compresses: the fields that the server
 * adds; of a response that is not compressed, what write() returns, and whether a client that closes after its last byte is
 * gone before end(); of one that the route destroys, what arrives of it and what its methods do then; and when morgan hears
 * of one that is cut. Bun writes the reason that goes with the status code */
const ENCODINGS = ['br', 'gzip', 'deflate'];
const TRANSPORT = ['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length'];
function comparable({ status, message, headers, trailers, raw, complete, log, error }, { abort, steps }) {
    const closed = log.findIndex(([what]) => what === 'close');
    const compressed = ENCODINGS.includes(log[closed][2]['content-encoding']);
    const of = (...kinds) => log.filter(([what]) => kinds.includes(what));
    /* each in its order */
    log = { events: compressed ? of('head', 'filter', 'error', 'pipe', 'unpipe', 'finish', 'close') : of('head', 'filter', 'error', 'pipe', 'unpipe', 'close'), morgan: of('morgan'), ...(compressed && { returned: of('write', 'end'), body: of('body') }) };
    if (error || abort || !complete || steps.some(([name]) => name === 'destroy')) return { log };
    const fields = Object.entries(headers).filter(([name]) => !TRANSPORT.includes(name)).sort(([a], [b]) => (a < b ? -1 : 1));
    return { status, ...(!isBun && { message, trailers }), fields, body: decoded(raw, headers['content-encoding']), log };
}

async function compare(reference, mine, what) {
    const [a, b] = await Promise.all([reference.visit(what), mine.visit(what)]);
    /* Bun adds a type where there is none */
    if (isBun && a.headers && !a.headers['content-type']) delete b.headers?.['content-type'];
    assert.deepStrictEqual(comparable(b, what), comparable(a, what));
    /* a length that the package has is there (on Bun not with a 204, nor when a part of the body comes late). One that it
     * has not is that of a body compressed in one piece */
    if (a.complete && b.complete && !(isBun && a.status === 204)) {
        const [theirs, mine] = [a, b].map(({ headers }) => headers['content-length']);
        if ((theirs !== undefined && !(isBun && mine === undefined)) || what.method === 'HEAD') assert.strictEqual(mine, theirs, 'Content-Length');
        else if (mine !== undefined) assert.strictEqual(Number(mine), b.raw.length, 'Content-Length');
    }
    return b;
}

/* ---- which responses ---- */

/* The decision alone, on responses of node:http that no client waits for */
function decision(compression, { method = 'GET', accept, headers }) {
    const req = { method, httpVersionMajor: 1, httpVersionMinor: 1, headers: accept === undefined ? {} : { 'accept-encoding': accept } };
    const res = new http.ServerResponse(req);
    for (const [name, value] of headers) res.setHeader(name, value);
    let error = null;
    compression(req, res, () => {
        try {
            res.writeHead(200);
        } catch (err) {
            error = err.message;
        }
    });
    res.emit('close');
    return { error, ...res.getHeaders() };
}

const sameDecision = (options, what) => assert.deepStrictEqual(decision(OWN.compression(options), what), decision(PACKAGE.compression(options), what), JSON.stringify({ options, ...what }));

const WEIGHTS = ['', '', '', ';q=1', ';q=0', ';q=0.5', '; q=0.5', ';q=0.001', ';Q=0.3', ';q=x', ';q=', ';q="0.5"', ';level=5;q=0.2', ';q=0.9;level=5', ';q=1.5', ';q=-1', ' ; q = 0.4', ';q=0.5;q=0.7', ';'];
const CODINGS = ['gzip', 'gzip', 'br', 'br', 'deflate', 'identity', '*', 'zstd', 'x-gzip', 'GZIP', 'Br', 'sdch', '', 'g zip', 'gzip/br', 'compress'];
const randomAccept = (next) => Array.from({ length: next.int(6) }, () => next.pick(CODINGS) + next.pick(WEIGHTS)).join(next.pick([',', ', ', ' , ']));

test('every type of mime-db, and what is none', () => {
    const own = OWN.compression.filter, theirs = PACKAGE.compression.filter;
    const of = (type) => ({ getHeader: (name) => (name.toLowerCase() === 'content-type' ? type : undefined) });
    const types = Object.keys(require('mime-db'));
    let compressible = 0;
    for (const type of [...types, ...types.map((type) => `${type}; charset=utf-8`), ...types.map((type) => ` ${type.toUpperCase()} ;a=b`), undefined, '', ';', 'text', 'text/', 'text/x', 'TEXT/X;',
        'a/b+json', 'a/b+JSON ', 'a/b+xml;x', 'a/b+text', 'a/+xml', 'a/b+jsonx', 'x text/plain', 'application/json,text/plain', 'application/json x', '__proto__', 'constructor', 'application/vnd.x+xml+y']) {
        assert.strictEqual(own({}, of(type)), theirs({}, of(type)), type);
        if (own({}, of(type))) compressible++;
    }
    assert.ok(types.length > 2000 && compressible > 1000, `${types.length} types, ${compressible} compressible`);
});

const DECISIONS = CASES * 5;
test(`${DECISIONS} random decisions`, () => {
    const next = random(SEED);
    const OPTIONS = [undefined, {}, { threshold: 0 }, { threshold: '2kb' }, { threshold: 100 }, { threshold: 'no size' }, { threshold: null }, { threshold: -1 }, { enforceEncoding: 'gzip' }, { enforceEncoding: 'br' },
        { enforceEncoding: 'deflate' }, { enforceEncoding: 'identity' }, { enforceEncoding: '*' }, { enforceEncoding: 'constructor' }, { enforceEncoding: 'zstd' }];
    const middlewares = OPTIONS.map((options) => [PACKAGE.compression(options), OWN.compression(options)]);
    const FIELDS = [
        ['Content-Type', ['text/plain', 'application/json; charset=utf-8', 'image/png', 'image/svg+xml', 'application/octet-stream']],
        ['Cache-Control', ['no-transform', 'public, no-transform', 'NO-TRANSFORM,private', 'public', 'x-no-transform', 'no-transform=1', ['public', 'no-transform'], '']],
        ['Vary', ['*', 'Origin', 'accept-encoding', 'Accept-Encoding, Origin', 'Origin, Accept-Encoding', ['Origin', 'Cookie'], '']],
        ['Content-Length', ['0', '99', '100', '1023', '1024', 1024, 5000, '1e4', 'x']],
        ['Content-Encoding', ['identity', 'gzip', 'br', '', 'Identity', 'x']],
    ];
    const counts = { br: 0, gzip: 0, deflate: 0, undefined: 0 };
    for (let n = 0; n < DECISIONS; n++) {
        const which = next.int(OPTIONS.length);
        const what = { method: next.chance(0.05) ? 'HEAD' : 'GET', accept: next.chance(0.15) ? undefined : randomAccept(next), headers: FIELDS.filter(([name]) => next.chance(name === 'Content-Type' ? 0.95 : 0.2)).map(([name, values]) => [name, next.pick(values)]) };
        const [theirs, mine] = middlewares[which].map((middleware) => decision(middleware, what));
        assert.deepStrictEqual(mine, theirs, JSON.stringify({ options: OPTIONS[which], ...what }));
        counts[mine['content-encoding']]++;
    }
    if (DECISIONS >= 1000) assert.ok(counts.br > DECISIONS / 20 && counts.gzip > DECISIONS / 20 && counts.deflate > DECISIONS / 100, JSON.stringify(counts));
});

/* ---- whole responses ---- */

const BROWSER = 'gzip, deflate, br';
const type = ['set', 'Content-Type', 'text/plain'];
/* name, the encoding that has to come out, and the case */
const WRITTEN = [
    ['res.json(), as a browser asks', 'br', { accept: BROWSER, steps: [['json', 2000]] }],
    ['res.json(), gzip', 'gzip', { accept: 'gzip', steps: [['json', 2000]] }],
    ['res.json(), deflate', 'deflate', { accept: 'deflate', steps: [['json', 2000]] }],
    ['res.json(), nothing accepted', undefined, { steps: [['json', 2000]] }],
    ['res.json(), below the threshold', undefined, { accept: BROWSER, steps: [['json', 500]] }],
    ['the threshold counts bytes, not characters', 'gzip', { accept: 'gzip', options: { threshold: 2005 }, steps: [['send', 'utf8', 2000]] }],
    ['zstd is not answered', undefined, { accept: 'zstd', steps: [['json', 2000]] }],
    ['res.send() of a Buffer with a type', 'br', { accept: BROWSER, steps: [type, ['send', 'buffer', 5000]] }],
    ['res.send() of a Buffer without', 'br', { accept: BROWSER, steps: [['send', 'buffer', 5000]] }],
    ['a type that does not compress', undefined, { accept: BROWSER, steps: [['set', 'Content-Type', 'image/png'], ['send', 'bytes', 5000]] }],
    ['bytes that do not compress', 'gzip', { accept: 'gzip', steps: [type, ['send', 'bytes', 5000]] }],
    ['100 kB', 'gzip', { accept: 'gzip', steps: [['send', 'text', 100000]] }],
    ['100 kB that do not compress', 'br', { accept: BROWSER, steps: [type, ['send', 'bytes', 100000]] }],
    ['1.5 MB', 'br', { accept: BROWSER, steps: [['send', 'text', 1500000]] }],
    ['res.end() of text without a length', 'gzip', { accept: 'gzip', steps: [type, ['end', 'text', 2000]] }],
    ['res.end() of text in another encoding', 'gzip', { accept: 'gzip', steps: [type, ['end', 'hex', 2000, 'hex']] }],
    ['res.end() of a Uint8Array', 'br', { accept: 'br', steps: [type, ['end', 'array', 3000]] }],
    ['res.end() of less than the threshold', undefined, { accept: 'gzip', steps: [type, ['end', 'text', 1000]] }],
    ['res.end() without a body', undefined, { accept: 'gzip', steps: [type, ['end']] }],
    ['res.end() without a body, threshold 0', 'gzip', { accept: 'gzip', options: { threshold: 0 }, steps: [type, ['end']] }],
    ['res.end() twice', 'gzip', { accept: 'gzip', steps: [type, ['end', 'text', 2000], ['end', 'text', 10], ['write', 'text', 10], ['flush']] }],
    ['writeHead() with headers', 'gzip', { accept: 'gzip', steps: [['writeHead', 201, { 'Content-Type': 'text/plain', 'X-Y': 'z' }], ['end', 'text', 2000]] }],
    ['writeHead() with a reason and a list', 'br', { accept: 'br', steps: [['writeHead', 201, 'Made', ['Content-Type', 'text/plain', 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2']], ['end', 'text', 2000]] }],
    ['writeHead() before the length is known', 'gzip', { accept: 'gzip', steps: [type, ['writeHead', 200], ['end', 'text', 5]] }],
    ['a Content-Length of writeHead() below the threshold', undefined, { accept: 'gzip', steps: [['writeHead', 200, { 'Content-Type': 'text/plain', 'Content-Length': 5 }], ['end', 'text', 5]] }],
    ['a Content-Length that res.send() corrects', 'gzip', { accept: 'gzip', steps: [['set', 'Content-Length', '5'], ['json', 2000]] }],
    ['and one that it makes shorter', undefined, { accept: 'gzip', steps: [['set', 'Content-Length', '5000'], ['json', 500]] }],
    ['flushHeaders()', 'gzip', { accept: 'gzip', steps: [type, ['flushHeaders'], ['pause'], ['end', 'text', 500]] }],
    ['flushHeaders() and writes', 'br', { accept: 'br', steps: [type, ['flushHeaders'], ['write', 'text', 500], ['flush'], ['pause'], ['end', 'text', 500]] }],
    ['a trailer, in one piece', 'gzip', { accept: 'gzip', steps: [type, ['trailer'], ['end', 'text', 2000]] }],
    ['a trailer, in parts', 'gzip', { accept: 'gzip', steps: [type, ['trailer'], ['write', 'text', 2000], ['end', 'text', 2000]] }],
    ['no-transform', undefined, { accept: 'gzip', steps: [['set', 'Cache-Control', 'public, no-transform'], ['json', 2000]] }],
    ['a Content-Encoding of the application', 'x', { accept: 'gzip', steps: [['set', 'Content-Encoding', 'x'], ['json', 2000]] }],
    ['Vary: *', 'gzip', { accept: 'gzip', steps: [['vary', '*'], ['json', 2000]] }],
    ['Vary: Origin', 'gzip', { accept: 'gzip', steps: [['vary', 'Origin'], ['json', 2000]] }],
    ['HEAD', undefined, { method: 'HEAD', accept: 'gzip', steps: [['json', 2000]] }],
    ['POST', 'gzip', { method: 'POST', accept: 'gzip', steps: [['json', 2000]] }],
    ['204', undefined, { accept: 'gzip', steps: [['sendStatus', 204]] }],
    ['204 with a type and a body', 'gzip', { accept: 'gzip', steps: [['status', 204], type, ['end', 'text', 2000]] }],
    ['304', undefined, { accept: 'gzip', headers: { 'If-None-Match': '*' }, steps: [['json', 2000]] }],
    ['an ETag of the application', 'br', { accept: BROWSER, steps: [['set', 'ETag', '"mine"'], ['json', 2000]] }],
    ['enforceEncoding', 'br', { options: { enforceEncoding: 'br' }, steps: [['json', 2000]] }],
    ['enforceEncoding, and an Accept-Encoding', 'gzip', { accept: 'gzip', options: { enforceEncoding: 'br' }, steps: [['json', 2000]] }],
    ['options of zlib', 'gzip', { accept: 'gzip', options: { level: 9, windowBits: 9, memLevel: 1, strategy: zlib.constants.Z_HUFFMAN_ONLY, chunkSize: 100 }, steps: [['json', 2000]] }],
    ['options that only a stream has', 'deflate', { accept: 'deflate', options: { flush: zlib.constants.Z_SYNC_FLUSH, dictionary: undefined }, steps: [['json', 2000]] }],
    ['options of Brotli', 'br', { accept: 'br', options: { brotli: { params: { [BROTLI_PARAM_QUALITY]: 1, [BROTLI_PARAM_LGWIN]: 10, [BROTLI_PARAM_MODE]: 1 } } }, steps: [['json', 2000]] }],
    ['options of Brotli that only a stream has', 'br', { accept: 'br', options: { brotli: { params: { [BROTLI_PARAM_SIZE_HINT]: 2000 } } }, steps: [['json', 2000]] }],
    ['Brotli, quality 11', 'br', { accept: 'br', options: { brotli: { params: { [BROTLI_PARAM_QUALITY]: 11 } } }, steps: [['json', 2000]] }],
    ['a level that zlib does not have', undefined, { accept: 'gzip', options: { level: 10 }, steps: [['json', 2000]] }],
    ['windowBits that zlib does not have', undefined, { accept: 'gzip', options: { windowBits: 5 }, steps: [['json', 2000]] }],
    ['a chunkSize that zlib does not have', undefined, { accept: 'gzip', options: { chunkSize: 10 }, steps: [['json', 2000]] }],
    ['a level that is no number', undefined, { accept: 'deflate', options: { level: 'high' }, steps: [['json', 2000]] }],
    ['a quality that Brotli does not have', undefined, { accept: 'br', options: { brotli: { params: { [BROTLI_PARAM_QUALITY]: 'x' } } }, steps: [['json', 2000]] }],
    ['a filter that takes all', 'gzip', { accept: 'gzip', options: { filter: 'all' }, steps: [['set', 'Content-Type', 'image/png'], ['send', 'bytes', 2000]] }],
    ['a filter that takes none', undefined, { accept: 'gzip', options: { filter: 'none' }, steps: [['json', 2000]] }],
    ['a filter sees all headers of res.json()', 'gzip', { accept: 'gzip', options: { filter: 'sees' }, steps: [['json', 2000]] }],
    ['a filter with compression.filter', undefined, { accept: 'gzip', headers: { 'X-No-Compression': '1' }, options: { filter: 'header' }, steps: [['json', 2000]] }],
    ['a filter that sets the status', 'gzip', { accept: 'gzip', options: { filter: 'status' }, steps: [['json', 2000]] }],
    ['two writes', 'gzip', { accept: 'gzip', steps: [type, ['write', 'text', 3000], ['write', 'utf8', 3000], ['end']] }],
    ['a write and an end', 'br', { accept: 'br', steps: [type, ['write', 'text', 10], ['end', 'text', 10]] }],
    ['writes with a length', 'gzip', { accept: 'gzip', steps: [type, ['set', 'Content-Length', '3000'], ['write', 'text', 1000], ['tick'], ['write', 'text', 1000], ['tick'], ['end', 'text', 1000]] }],
    ['writes with a length below the threshold', undefined, { accept: 'gzip', steps: [type, ['set', 'Content-Length', '30'], ['write', 'text', 10], ['tick'], ['end', 'text', 20]] }],
    ['writes past the high water mark', 'gzip', { accept: 'gzip', steps: [type, ['write', 'text', 100000], ['write', 'buffer', 100000], ['write', 'text', 10], ['end', 'text', 100000]] }],
    ['writes and flushes', 'br', { accept: 'br', steps: [type, ['flush'], ['write', 'text', 100], ['flush'], ['pause'], ['write', 'text', 100], ['flush'], ['pause'], ['end']] }],
    ['a stream piped', 'gzip', { accept: 'gzip', steps: [type, ['pipe', 'buffer', 300000, 10000]] }],
    ['a stream piped that does not compress', undefined, { accept: 'gzip', steps: [['set', 'Content-Type', 'video/mp4'], ['pipe', 'bytes', 300000, 10000]] }],
    ['res.sendFile()', 'br', { accept: BROWSER, steps: [['file', 'page.html']] }],
    ['res.sendFile() of a short file', undefined, { accept: BROWSER, steps: [['file', 'short.txt']] }],
    ['res.sendFile() of a long file', 'gzip', { accept: 'gzip', steps: [['file', 'long.css']] }],
    ['res.sendFile() of a long file that does not compress', undefined, { accept: 'gzip', steps: [['file', 'long.zip']] }],
    ['res.sendFile() of a range', 'gzip', { accept: 'gzip', headers: { Range: 'bytes=0-2999' }, steps: [['file', 'long.css']] }],
    ['a route that fails before the head', undefined, { accept: 'gzip', steps: [['fail']] }],
    ['a route that fails in the middle', 'gzip', { accept: 'gzip', steps: [type, ['write', 'text', 3000], ['flush'], ['pause'], ['fail']] }],
    ['a route that destroys the response in the middle', 'gzip', { accept: 'gzip', steps: [type, ['write', 'text', 3000], ['flush'], ['pause'], ['destroy'], ['write', 'text', 10], ['end']] }],
    ['a route that writes a part to a response it destroyed', 'gzip', { accept: 'gzip', steps: [type, ['set', 'Content-Length', '3000'], ['writeHead', 200], ['destroy'], ['write', 'text', 1000], ['end', 'text', 2000]] }],
    ['a route that answers when the client is gone', 'gzip', { accept: 'gzip', abort: true, steps: [type, ['write', 'text', 3000], ['flush'], ['gone'], ['write', 'text', 10], ['end', 'text', 10]] }],
    ['express-session behind', 'gzip', { accept: 'gzip', behind: ['session'], steps: [['json', 2000]] }],
    ['express-session before', 'br', { accept: 'br', before: ['session'], steps: [['json', 2000]] }],
    ['morgan, response-time and on-headers before', 'gzip', { accept: 'gzip', before: ['morgan', 'responseTime', 'onHeaders'], steps: [['json', 2000]] }],
    ['morgan, response-time and on-headers behind', 'gzip', { accept: 'gzip', behind: ['morgan', 'responseTime', 'onHeaders'], steps: [['json', 2000]] }],
    ['who reads the body before', 'br', { accept: 'br', before: ['body'], steps: [['json', 2000]] }],
    ['who reads the body behind', 'br', { accept: 'br', behind: ['body'], steps: [['json', 2000]] }],
    ['who sets the status for the head', 'br', { accept: 'br', before: ['status'], behind: ['status'], steps: [['json', 2000]] }],
    ['a second compression behind', 'gzip', { accept: 'gzip', behind: ['compression'], steps: [['json', 500]] }],
    ['a second compression before', 'gzip', { accept: 'gzip', before: ['compression'], steps: [['json', 500]] }],
];

function randomCase(next) {
    const size = () => next.pick([0, 1, 10, 300, 1000, 1023, 1024, 1025, 2000, 3000, 4096, 4097, 16383, 16384, 16385, 40000, 65536, 100000, 250000]);
    const short = () => next.pick([0, 1, 10, 300, 1000, 2000, 5000]);
    const kind = () => next.pick(['text', 'text', 'utf8', 'buffer', 'bytes', 'array']);
    const around = () => (next.chance(0.6) ? [] : Array.from({ length: 1 + next.int(2) }, () => next.pick(Object.keys(AROUND))));
    const before = around(), behind = around();
    const way = next.int(10);
    const method = next.pick(['GET', 'GET', 'GET', 'GET', 'GET', 'GET', 'GET', 'GET', 'POST', 'HEAD']);
    const options = {
        threshold: next.pick([undefined, undefined, undefined, 0, 0, '1kb', 5000]),
        filter: next.pick([undefined, undefined, undefined, undefined, 'all', 'none', 'header', 'sees', 'status']),
        enforceEncoding: next.pick([undefined, undefined, undefined, 'gzip', 'br', 'deflate']),
        level: next.pick([undefined, undefined, undefined, 1, 9, 0, 12]),
        memLevel: next.pick([undefined, undefined, undefined, 1, 9]),
        windowBits: next.pick([undefined, undefined, undefined, 9, 15, 8]),
        chunkSize: next.pick([undefined, undefined, undefined, 1024, 100000]),
        brotli: next.pick([undefined, undefined, undefined, { params: { [BROTLI_PARAM_QUALITY]: 1 } }, { params: { [BROTLI_PARAM_QUALITY]: 9 } }, { chunkSize: 1024 }]),
    };
    /* With these the head fails. In a file that is piped that ends the process, on Express with Node.js before 24, and
     * express-session goes on with a response of which the route then says that it failed */
    if (way === 3 || way === 4 || behind.includes('session')) for (const [name, value] of [['level', 12], ['windowBits', 8]]) if (options[name] === value) options[name] = undefined;
    const steps = [];
    /* No flushHeaders() for a response that is destroyed, which Bun's node:http may throw for, nor where the head is all that
     * the client gets: it may leave before end() then, and the head for a HEAD request goes out with end() here */
    const goesOn = () => method !== 'HEAD' && !steps.some(([name, code]) => name === 'destroy' || (name === 'status' && (code === 204 || code === 304)));
    if (next.chance(0.9)) steps.push(['set', 'Content-Type', next.pick(['text/plain', 'text/html; charset=utf-8', 'application/json', 'image/svg+xml', 'image/png', 'text/event-stream', 'application/octet-stream'])]);
    if (next.chance(0.1)) steps.push(['set', 'Cache-Control', next.pick(['no-transform', 'public, max-age=3', 'no-store'])]);
    if (next.chance(0.1)) steps.push(['set', 'Content-Encoding', next.pick(['identity', 'x-custom'])]);
    if (next.chance(0.15)) steps.push(['vary', next.pick(['*', 'Origin', 'Accept-Encoding', 'Cookie'])]);
    if (next.chance(0.1)) steps.push(['set', 'ETag', '"mine"']);
    if (next.chance(0.1)) steps.push(['status', next.pick([201, 404, 500, 204, 304])]);
    if (way < 3) {
        steps.push(next.pick([['json', size()], ['send', kind(), size()]]));
    } else if (way === 3) {
        steps.push(['file', next.pick(Object.keys(FILES))]);
    } else if (way === 4) {
        steps.push(['pipe', next.pick(['buffer', 'bytes']), size(), next.pick([1000, 5000, 70000])]);
    } else if (way === 5) {
        steps.push(['end', kind(), size()]);
    } else {
        const parts = Array.from({ length: next.int(5) }, () => [kind(), next.chance(0.8) ? short() : size()]);
        const last = next.chance(0.3) ? undefined : [kind(), short()];
        const length = [...parts, ...(last ? [last] : [])].reduce((sum, [kind, length]) => sum + Buffer.byteLength(BODIES[kind](length)), 0);
        if (next.chance(0.3)) steps.push(['set', 'Content-Length', String(length)]);
        if (next.chance(0.2)) steps.push(['writeHead', 200, ...next.pick([[], [{ 'X-From': 'writeHead' }], ['Fine'], ['Fine', { 'X-From': 'writeHead', 'Cache-Control': 'private' }]])]);
        for (const part of parts) {
            /* no chunk may be empty that goes to the transport as it is */
            if (part[1] > 0) steps.push(['write', ...part]);
            if (next.chance(0.2)) steps.push(['flush']);
            if (next.chance(0.05) && goesOn()) steps.push(['flushHeaders']);
            if (next.chance(0.4)) steps.push([next.pick(['tick', 'tick', 'pause'])]);
            if (next.chance(0.02)) steps.push([next.pick(['fail', 'destroy'])]);
        }
        steps.push(['end', ...(last ?? [])]);
        if (next.chance(0.1)) steps.push(['end']);
    }
    const headers = {};
    if (next.chance(0.1)) headers['If-None-Match'] = '*';
    if (next.chance(0.1)) headers.Range = next.pick(['bytes=0-99', 'bytes=10-', 'bytes=-2000', 'bytes=0-1,5-9']);
    if (next.chance(0.1)) headers['X-No-Compression'] = '1';
    return {
        method,
        accept: next.chance(0.1) ? undefined : next.chance(0.6) ? next.pick(['gzip', 'br', 'deflate', BROWSER, 'gzip, deflate, br, zstd']) : randomAccept(next),
        headers, options: Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)), before, behind, steps,
    };
}

const servers = [['uWS', undefined], ['node:http', (app) => http.createServer(app).listen(0, '127.0.0.1')]].slice(NO_ADDON ? 1 : 0);
for (const [over, createServer] of servers) {
    test(`${WRITTEN.length} written responses over ${over}`, async () => {
        const reference = serve(PACKAGE), mine = serve(OWN, createServer);
        const failed = [];
        for (const [name, encoding, what] of WRITTEN) {
            try {
                const { headers } = await compare(reference, mine, what);
                /* (Bun drops the head of a response that is cut) */
                if (headers) assert.strictEqual(headers['content-encoding'], encoding);
            } catch (error) {
                failed.push(`${name}: ${error.message}`);
            }
        }
        reference.close();
        mine.close();
        assert.ok(failed.length === 0, failed.join('\n'));
    });

    const count = over === 'uWS' ? CASES : Math.ceil(CASES / 4);
    test(`${count} random responses over ${over}`, async () => {
        const reference = serve(PACKAGE), mine = serve(OWN, createServer);
        const counts = {}, failed = [];
        let n = 0;
        await Promise.all(Array.from({ length: 8 }, async () => {
            while (n < count && failed.length < 5) {
                const seed = SEED + n++;
                const what = randomCase(random(seed));
                try {
                    const { headers } = await compare(reference, mine, what);
                    counts[headers?.['content-encoding']] = (counts[headers?.['content-encoding']] ?? 0) + 1;
                } catch (error) {
                    failed.push(`SEED=${seed} CASES=1 ${JSON.stringify(what)}\n${error.message}`);
                }
            }
        }));
        reference.close();
        mine.close();
        assert.ok(failed.length === 0, failed.join('\n'));
        if (count >= 1000) for (const encoding of ['br', 'gzip', 'deflate', 'undefined']) assert.ok(counts[encoding] > count / 50, JSON.stringify(counts));
    });
}

/* ---- what is not in a response by itself, or of this package alone ---- */

async function listen(app) {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    return { port: server.address().port, close: () => { server.close(); server.closeAllConnections?.(); } };
}

test('the interface of the package', () => {
    for (const { compression } of [PACKAGE, OWN]) {
        const made = [compression(), compression(null), compression({ level: 99 })].map(({ name, length }) => [name, length]);
        assert.deepStrictEqual([compression.name, compression.length, typeof compression.filter, ...made], ['compression', 1, 'function', ['compression', 3], ['compression', 3], ['compression', 3]]);
    }
});

/* How many streams of node:zlib are made while run() runs */
async function streams(run) {
    const names = ['createGzip', 'createDeflate', 'createBrotliCompress'], makers = names.map((name) => zlib[name]);
    const set = (name, value) => Object.defineProperty(zlib, name, { configurable: true, enumerable: true, value });
    let made = 0;
    names.forEach((name, i) => set(name, (options) => { made++; return makers[i](options); }));
    try {
        await run();
    } finally {
        names.forEach((name, i) => set(name, makers[i]));
    }
    return made;
}

test('a body in one piece is compressed without a stream', async () => {
    const around = ['morgan', 'responseTime', 'onHeaders', 'body'];
    const declared = [type, ['set', 'Content-Length', '3000'], ['write', 'text', 2999], ['tick'], ['end', 'text', 1]];
    for (const [expected, what] of [
        [0, { steps: [['json', 2000]] }], [0, { steps: [['json', 100000]] }], [0, { steps: [type, ['end', 'buffer', 2000]] }], [0, { steps: [['file', 'page.html']] }],
        [0, { steps: [['json', 2000]], before: around }], [0, { steps: [['json', 2000]], behind: around }], [0, { steps: [['json', 2000]], before: ['session'] }], [0, { steps: [['json', 2000]], behind: ['session'] }],
        [0, { steps: declared }], [0, { steps: [['json', 100]] }], [1, { steps: [type, ['write', 'text', 2999], ['end', 'text', 1]] }], [1, { steps: [['send', 'text', 1200000]] }], [1, { steps: [['json', 2000]], options: { flush: 2 } }],
    ]) {
        for (const accept of ['gzip', 'deflate', 'br']) {
            const made = await streams(async () => {
                const mine = serve(OWN);
                const { headers, raw } = await mine.visit({ ...what, accept, options: { ...what.options, ...(what.options && { brotli: { flush: 1 } }) } });
                mine.close();
                /* (who wrapped end() before the middleware gets the two calls that the package makes) */
                if (expected === 0 && !what.before && !NO_ADDON) assert.strictEqual(Number(headers['content-length']), raw.length);
            });
            assert.strictEqual(made, expected, JSON.stringify({ accept, ...what }));
        }
    }
});

test('an event that is flushed arrives before the next one is written', async () => {
    for (const side of [PACKAGE, OWN]) {
        for (const [accept, decoder] of [['gzip', zlib.createGunzip], ['deflate', zlib.createInflate], ['br', zlib.createBrotliDecompress]]) {
            let write;
            const { port, close } = await listen(side.express().use(side.compression(), (req, res) => {
                let n = 0;
                res.type('text/event-stream');
                write = () => {
                    res.write(`data: ${++n}\n\n`);
                    res.flush();
                    if (n === 3) res.end();
                };
                write();
            }));
            const events = [];
            await within(5000, new Promise((resolve, reject) => http.get({ port, host: '127.0.0.1', agent: false, headers: { 'Accept-Encoding': accept } }, (res) => {
                res.pipe(decoder()).on('data', (data) => {
                    events.push(String(data));
                    if (events.length < 3) write();
                }).on('end', resolve).on('error', reject);
            }).on('error', reject)), `${side.name}, ${accept}: ${events.length} events`);
            close();
            assert.deepStrictEqual(events, ['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n']);
        }
    }
});

test('the callbacks of a response that is not compressed are called', async () => {
    for (const createServer of [undefined, (app) => http.createServer(app).listen(0, '127.0.0.1')]) {
        const called = [];
        const app = own().use(own.compression(), (req, res) => {
            res.type('png');
            res.write('a', 'utf8', () => called.push('first'));
            res.write('b', 'utf8', () => called.push('second'));
            res.end('c', 'utf8', () => called.push('end'));
        });
        const { port, close } = await listen(createServer === undefined ? app : { listen: () => createServer(app) });
        await within(5000, new Promise((resolve, reject) => http.get({ port, host: '127.0.0.1', agent: false, headers: { 'Accept-Encoding': 'gzip' } }, (res) => res.resume().on('end', resolve)).on('error', reject)), 'no answer');
        await tick();
        close();
        assert.deepStrictEqual(called, ['first', 'second', 'end']);
    }
});

test('a client that does not read holds the route back, and one that leaves ends it', async () => {
    for (const side of [PACKAGE, OWN]) {
        let read = 0, closed = false, finished = false;
        const { port, close } = await listen(side.express().use(side.compression(), (req, res) => {
            const source = new Readable({ read() { read += 65536; this.push(crypto.randomBytes(65536)); } });
            res.on('finish', () => (finished = true)).on('close', () => {
                closed = true;
                source.destroy();
            });
            source.pipe(res.type('text'));
        }));
        const client = net.connect(port, '127.0.0.1').on('error', () => {});
        client.pause();
        client.write('GET / HTTP/1.1\r\nHost: x\r\nAccept-Encoding: gzip\r\n\r\n');
        let last = -1;
        for (let i = 0; i < 40 && (read === 0 || read !== last); i++) {
            last = read;
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        assert.ok(read === last && read < 64 << 20, `${side.name}: ${read} bytes read for a client that takes none`);
        client.destroy();
        await within(5000, (async () => { while (!closed) await new Promise((resolve) => setTimeout(resolve, 10)); })(), `${side.name}: no 'close'`);
        close();
        assert.strictEqual(finished, false);
    }
});

test('a client that leaves while its body is compressed', async () => {
    let client, over;
    const seen = [];
    const { port, close } = await listen(own().use(own.compression({ brotli: { params: { [BROTLI_PARAM_QUALITY]: 9 } } }), (req, res) => {
        over = new Promise((resolve) => res.on('finish', () => seen.push('finish')).on('close', () => { seen.push('close'); resolve(); }));
        res.send(TEXT.slice(0, 1000000));
        client.destroy();
    }));
    for (let i = 0; i < 10; i++) {
        over = undefined;
        client = http.get({ port, host: '127.0.0.1', agent: false, headers: { 'Accept-Encoding': 'br' } }).on('error', () => {});
        await within(5000, (async () => { while (!over) await tick(); await over; })(), "no 'close'");
    }
    /* longer than it takes to compress one */
    await new Promise((resolve) => setTimeout(resolve, 500));
    close();
    assert.deepStrictEqual(seen, Array(10).fill('close'));
});

test('zstd, with the option', async () => {
    if (zlib.createZstdCompress === undefined) return;
    const mine = serve(OWN);
    const { ZSTD_c_compressionLevel: LEVEL } = zlib.constants;
    for (const [expected, what] of [
        ['zstd', { accept: 'gzip, deflate, br, zstd', options: { zstd: true } }],
        ['br', { accept: 'gzip, deflate, br', options: { zstd: true } }],
        ['gzip', { accept: 'gzip, zstd;q=0.5', options: { zstd: true } }],
        ['zstd', { accept: 'zstd', options: { zstd: { params: { [LEVEL]: 1 } } } }],
        ['zstd', { accept: 'zstd', options: { zstd: { params: { [LEVEL]: 19 } } } }],
        ['zstd', { options: { zstd: true, enforceEncoding: 'zstd' } }],
        ['br', { accept: 'gzip, deflate, br, zstd', options: { zstd: false } }],
        ['zstd', { accept: 'zstd', options: { zstd: true }, steps: [type, ['write', 'text', 3000], ['flush'], ['tick'], ['write', 'text', 100000], ['end']] }],
        ['zstd', { accept: 'zstd', options: { zstd: true }, steps: [['send', 'text', 100000]] }],
        ['zstd', { accept: 'zstd', options: { zstd: true }, steps: [['send', 'text', 1200000]] }],
    ]) {
        const plain = await mine.visit({ ...what, accept: undefined, options: {}, steps: what.steps ?? [['json', 2000]] });
        const { headers, raw } = await mine.visit({ steps: [['json', 2000]], ...what });
        assert.strictEqual(headers['content-encoding'], expected, JSON.stringify(what));
        assert.strictEqual(digest(decode(raw, expected)), digest(plain.raw), JSON.stringify(what));
    }
    mine.close();
});

test('responses of node:http2', async () => {
    for (const { name, compression } of [PACKAGE, OWN]) {
        const middleware = compression();
        const server = http2.createServer((req, res) => middleware(req, res, () => {
            res.setHeader('Content-Type', 'text/plain');
            if (req.url === '/parts') res.write(TEXT.slice(0, 3000));
            res.end(TEXT.slice(0, 3000));
        }));
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const session = http2.connect(`http://127.0.0.1:${server.address().port}`);
        for (const [path, length] of [['/', 3000], ['/parts', 6000]]) {
            const request = session.request({ ':path': path, 'accept-encoding': 'gzip' });
            const parts = [];
            let headers;
            await within(5000, new Promise((resolve, reject) => request.on('response', (fields) => (headers = fields)).on('data', (data) => parts.push(data)).on('end', resolve).on('error', reject)), `${name}: no answer`);
            assert.deepStrictEqual([headers['content-encoding'], headers.vary, zlib.gunzipSync(Buffer.concat(parts)).length], ['gzip', 'Accept-Encoding', length], name);
        }
        session.close();
        server.close();
    }
});

if (!NO_ADDON && !isBun) {
    test('the function of the addon given what it was not meant to get', async () => {
        const compress = own[Symbol.for('uWS.compress')];
        const VALUES = [undefined, null, true, 0, 1, 2, 3, 9, 15, 31, -1, 2 ** 31, 1.5, NaN, 'x', '', {}, [1], BYTES, new Uint8Array(0), new ArrayBuffer(8), new SharedArrayBuffer(8), new DataView(new ArrayBuffer(8)), Symbol('x'), 1n];
        const next = random(SEED);
        await within(LIMIT, Promise.all(Array.from({ length: 4000 }, () => new Promise((resolve) => {
            const job = next.chance(0.5);
            try {
                compress(next.pick(VALUES), job ? resolve : next.pick(VALUES), ...Array.from({ length: next.int(6) }, () => next.pick(VALUES)));
            } catch (error) {
                assert.match(error.message, /^Text and data can only be passed/);
                resolve();
            }
            if (!job) resolve();
        }))), 'a callback was not called');
    });

    test('a thread that ends while bodies are compressed', async () => {
        const jobs = `const compress = require(${JSON.stringify(require.resolve('../../dist/index.js'))})[Symbol.for('uWS.compress')];
            const text = 'a longer body '.repeat(50000);
            for (let i = 0; i < 40; i++) compress(i % 2 ? text : Buffer.from(text), () => {}, 0, 31, 9, 8, 0);`;
        for (const [end, code] of [['process.exit(0);', 0], ["require('worker_threads').parentPort.postMessage('terminate');", 1]]) {
            const worker = new Worker(jobs + end, { eval: true });
            worker.once('message', () => worker.terminate());
            assert.deepStrictEqual(await within(LIMIT, once(worker, 'exit'), `the thread did not end with ${end}`), [code]);
        }
    });

    test('all of it without the addon', () => {
        const { status, stdout, stderr } = spawnSync(process.execPath, [__filename, '--no-addon'], { encoding: 'utf8', env: { ...process.env, CASES: String(Math.ceil(CASES / 4)) }, timeout: 300000 });
        assert.strictEqual(status, 0, stdout + stderr);
    });
}

(async () => {
    let failures = 0;
    for (const { name, run } of tests) {
        try {
            await run();
            console.log(`Test passed: ${name}`);
        } catch (error) {
            failures++;
            console.error(`Test failed: ${name}\n  ${error.message}`);
        }
    }
    console.log(`${isBun ? 'bun ' + process.versions.bun : 'node ' + process.version}${NO_ADDON ? ', no addon' : ''}: ${tests.length - failures} passed, ${failures} failed`);
    process.exit(failures ? 1 : 0);
})();
