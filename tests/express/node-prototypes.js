/* The requests and responses of the Express layer inherit from node:http's IncomingMessage and
 * ServerResponse. Every property node:http has on IncomingMessage.prototype, ServerResponse.prototype
 * and OutgoingMessage.prototype is listed here with what it is on them: the layer's own (LAYER), set on
 * each object (OWN), Node's and checked here on a request of the layer (a function), or Node's and left
 * to another part, for the reason given (a string). A property the engine has that is not listed fails:
 * someone has to look at it. The lists cover Node 22, 24 and 26, and Bun.
 * Run with each engine, after the build copied src to dist: node node-prototypes.js, bun node-prototypes.js */
const express = require('../../dist/index.js');
const EventEmitter = require('events');
const http = require('http');
const assert = require('assert');

const LAYER = 'the layer has its own';
const OWN = 'set on each one';
const NODE_INTERNAL = "called by node:http's signal getter and server; the layer has a signal of its own";
const BUN_INTERNAL = "Bun's state and helpers for its own writing, which the layer does not use";

const REQUEST = {
    constructor: LAYER,
    httpVersion: LAYER,
    httpVersionMajor: LAYER,
    httpVersionMinor: LAYER,
    url: OWN,
    method: OWN,
    upgrade: OWN,
    aborted: OWN,
    statusCode: LAYER,
    statusMessage: LAYER,
    connection: LAYER,
    rawHeaders: LAYER,
    headers: LAYER,
    headersDistinct: LAYER,
    trailers: LAYER,
    signal: LAYER,
    setTimeout: LAYER,
    _read: LAYER,
    _destroy: LAYER,
    joinDuplicateHeaders: (req) => assert.strictEqual(req.joinDuplicateHeaders, false),
    trailersDistinct: LAYER,
    _addHeaderLines: (req) => {
        req._addHeaderLines(['X-Added', 'yes'], 2);
        assert.deepStrictEqual(req.rawHeaders, ['X-Added', 'yes']);
        assert.strictEqual(req.headers['x-added'], 'yes');
    },
    _addHeaderLine: (req) => {
        const headers = {};
        req._addHeaderLine('Accept', 'a', headers);
        req._addHeaderLine('Accept', 'b', headers);
        assert.deepStrictEqual(headers, { accept: 'a, b' });
    },
    _addHeaderLineDistinct: (req) => {
        const headers = {};
        req._addHeaderLineDistinct('X-A', '1', headers);
        req._addHeaderLineDistinct('X-A', '2', headers);
        assert.deepStrictEqual(headers, { 'x-a': ['1', '2'] });
    },
    _dump: (req) => new Promise((resolve) => {
        req.once('end', resolve);
        req._dump();
        assert.strictEqual(req._dumped, true);
    }),
    _dumpAndCloseReadable: (req) => {
        req._dumpAndCloseReadable();
        assert.strictEqual(req.readableEnded, true);
        assert.strictEqual(req.destroyed, true);
    },
    'Symbol(kAttachAbortSignal)': NODE_INTERNAL,
    'Symbol(kDetachAbortSignal)': NODE_INTERNAL,
};

/* ServerResponse.prototype and OutgoingMessage.prototype */
const RESPONSE = {
    constructor: LAYER,
    statusCode: OWN,
    statusMessage: OWN,
    _headers: (req, res) => {
        res.setHeader('X-Kept', 'k');
        assert.strictEqual(res._headers['x-kept'], 'k');
        assert.match(JSON.stringify(res._headers), /"x-kept":"k"/);
        res._headers = null;
        assert.deepStrictEqual(res.getHeaderNames(), []);
    },
    _headerNames: (req, res) => {
        res.setHeader('X-Named', 'n');
        assert.strictEqual(res._headerNames['x-named'], 'X-Named');
    },
    _ended: OWN,
    _finish: LAYER,
    _implicitHeader: LAYER,
    _isLenientHeaderValidation: LAYER,
    _hasBody: LAYER,
    writeHead: LAYER,
    writeHeader: LAYER,
    setHeader: LAYER,
    appendHeader: LAYER,
    getHeader: LAYER,
    getHeaderNames: LAYER,
    getRawHeaderNames: LAYER,
    getHeaders: LAYER,
    hasHeader: LAYER,
    removeHeader: LAYER,
    flushHeaders: LAYER,
    write: LAYER,
    end: LAYER,
    cork: LAYER,
    uncork: LAYER,
    setTimeout: LAYER,
    destroy: LAYER,
    socket: LAYER,
    connection: LAYER,
    headersSent: LAYER,
    writable: LAYER,
    writableEnded: LAYER,
    writableFinished: LAYER,
    writableNeedDrain: LAYER,
    writableLength: LAYER,
    writableHighWaterMark: LAYER,
    writableObjectMode: LAYER,
    writableCorked: LAYER,
    errored: LAYER,
    closed: LAYER,
    chunkedEncoding: LAYER,
    shouldKeepAlive: LAYER,
    /* node:http's own writing: ERR_METHOD_NOT_IMPLEMENTED */
    _send: LAYER,
    _writeRaw: LAYER,
    _storeHeader: LAYER,
    _flush: LAYER,
    _flushOutput: LAYER,
    assignSocket: LAYER,
    detachSocket: LAYER,
    setHeaders: (req, res) => {
        res.setHeaders(new Map([['X-Map', 'm']]));
        assert.strictEqual(res.getHeader('x-map'), 'm');
    },
    _renderHeaders: (req, res) => {
        res.setHeader('X-Rendered', 'r');
        assert.strictEqual(res._renderHeaders()['X-Rendered'], 'r');
    },
    pipe: (req, res) => {
        let code;
        res.once('error', (err) => {
            code = err.code;
        });
        res.pipe();
        assert.strictEqual(code, 'ERR_STREAM_CANNOT_PIPE');
    },
    'Symbol(nodejs.rejection)': (req, res) => {
        res[EventEmitter.captureRejectionSymbol](new Error('rejected'));
        assert.strictEqual(res.destroyed, true);
    },
    headers: (req, res) => {
        res.setHeader('X-Header', 'h');
        assert.strictEqual(res.headers['x-header'], 'h');
    },
    emit: (req, res) => {
        let calls = 0;
        res.once('x-event', () => calls++);
        assert.strictEqual(res.emit('x-event'), true);
        assert.strictEqual(calls, 1);
    },
    writeContinue: LAYER,
    writeProcessing: LAYER,
    writeEarlyHints: LAYER,
    writeInformation: LAYER,
    addTrailers: (req, res) => {
        res.addTrailers({ 'X-Trailer': 't' });
        assert.strictEqual(res._trailer, 'X-Trailer: t\r\n');
    },
    _removedConnection: BUN_INTERNAL,
    _removedContLen: BUN_INTERNAL,
    _callPendingCallbacks: BUN_INTERNAL,
    'Symbol(kPendingFinish)': BUN_INTERNAL,
    'Symbol(kRejectNonStandardBodyWrites)': BUN_INTERNAL,
};

let failures = 0;

function report(what, err) {
    if (err) {
        failures++;
        console.error(`Test failed: ${what}\n  ${String(err.message || err).split('\n').join('\n  ')}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

/* The prototypes of Node an object of this engine resolves its properties on */
function chainOf(prototype) {
    const chain = [];
    for (let p = prototype; p !== null; p = Object.getPrototypeOf(p)) chain.push(p);
    return chain;
}

/* Where key resolves from obj up: OWN, LAYER (a prototype in front of Node's), or 'node' */
function resolution(obj, key, nodePrototypes) {
    if (Object.hasOwn(obj, key)) return OWN;
    for (let p = Object.getPrototypeOf(obj); p !== null && !nodePrototypes.includes(p); p = Object.getPrototypeOf(p)) {
        if (Object.hasOwn(p, key)) return LAYER;
    }
    return 'node';
}

/* The checks to run on requests of their own, as [label, fn] */
const checks = [];

/* prototypes: [name, prototype] from the closest; a key one closer has too is not reached */
function classify(prototypes, table, obj) {
    const nodePrototypes = chainOf(prototypes[0][1]);
    const seen = new Set();
    for (const [label, prototype] of prototypes) {
        for (const key of Reflect.ownKeys(prototype)) {
            if (seen.has(key)) continue;
            seen.add(key);
            const name = String(key);
            const what = `${label}.${name}`;
            const expected = table[name];
            const actual = resolution(obj, key, nodePrototypes);
            if (expected === undefined) {
                report(what, new Error('this engine has it, and it is not listed: what is it on the objects of the layer?'));
            } else if (expected === LAYER || expected === OWN) {
                report(`${what}: ${expected}`, actual === expected ? null : new Error(`expected "${expected}", resolves to ${actual}`));
            } else if (typeof expected === 'function') {
                if (actual === 'node') checks.push([`${what}: Node's works`, expected]);
                else report(what, new Error(`listed as Node's, resolves to ${actual}`));
            } else {
                report(`${what}: ${expected}`, actual === 'node' ? null : new Error(`listed as left to another part, resolves to ${actual}`));
            }
        }
    }
}

const app = express();
let handle = null;
app.get('/', (req, res) => handle(req, res));

function request(port) {
    return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false }, (response) => {
            response.resume();
            response.on('end', resolve);
        });
        req.on('error', resolve);
    });
}

/* One request, handled by fn(req, res); resolves with what fn threw or rejected with */
function onRequest(port, fn) {
    const outcome = new Promise((resolve) => {
        handle = async (req, res) => {
            let error = null;
            try {
                await fn(req, res);
            } catch (err) {
                error = err;
            }
            if (!res.headersSent && !res.destroyed) res.end();
            resolve(error);
        };
    });
    return Promise.all([outcome, request(port)]).then(([error]) => error);
}

const server = app.listen(0, '127.0.0.1', async () => {
    const port = server.address().port;
    report('express.request inherits from http.IncomingMessage.prototype', http.IncomingMessage.prototype.isPrototypeOf(express.request) ? null : new Error('it does not'));
    report('express.response inherits from http.ServerResponse.prototype', http.ServerResponse.prototype.isPrototypeOf(express.response) ? null : new Error('it does not'));
    await onRequest(port, (req, res) => {
        report('req instanceof http.IncomingMessage', req instanceof http.IncomingMessage ? null : new Error('it is not'));
        report('res instanceof http.ServerResponse and http.OutgoingMessage',
            res instanceof http.ServerResponse && res instanceof http.OutgoingMessage ? null : new Error('it is not'));
        classify([['IncomingMessage.prototype', http.IncomingMessage.prototype]], REQUEST, req);
        classify([
            ['ServerResponse.prototype', http.ServerResponse.prototype],
            ['OutgoingMessage.prototype', http.OutgoingMessage.prototype],
        ], RESPONSE, res);
    });
    for (const [what, fn] of checks) report(what, await onRequest(port, fn));
    /* Stream's eventNames() of Node 26 goes through _events, which the layer makes with the first listener */
    report('eventNames() of a request and a response that nobody listens to', await onRequest(port, (req, res) => {
        assert.deepStrictEqual([req.eventNames(), res.eventNames()], [[], []]);
        req.on('close', () => {});
        res.on('finish', () => {});
        assert.deepStrictEqual([req.eventNames(), res.eventNames()], [['close'], ['finish']]);
    }));
    server.close();
    if (failures) {
        console.error(`${failures} failed`);
        process.exitCode = 1;
    } else {
        console.log('All properties of the prototypes of node:http are accounted for');
    }
});
