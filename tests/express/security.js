/* Attacks on small applications built on this package, each with the behaviour that is safe: what a security
 * review of src/express and uWS.json found, and every advisory published for Express and for the modules it
 * depends on, which src/express replaces.
 *
 *   node tests/express/security.js [--only <text>] [--known] [--target <file>]     or with bun
 *     --only    the cases whose name contains the text
 *     --known   the known weaknesses as well: they need a change outside src/express and src/Json.h,
 *               and are listed with the reason and skipped otherwise
 *     --target  the package's main (default dist/index.js, the package as built); "express" attacks
 *               express@5.3.0 itself, where every case must pass too (those of uWS.json are left out)
 *
 * Install Express first: cd tests/express && npm install --ignore-scripts. One line per failing case, then a
 * summary; the exit code is 1 when one failed. */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pipeline, Readable } = require('stream');
const { Worker } = require('worker_threads');

const CASE_TIMEOUT_MS = 15000;
const MB = 1024 * 1024;

const options = { only: '', known: false, target: path.join(__dirname, '..', '..', 'dist', 'index.js') };
for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--only') options.only = process.argv[++i];
    else if (arg === '--known') options.known = true;
    else if (arg === '--target') options.target = process.argv[++i];
    else throw new Error(`unknown argument ${arg}`);
}

/* the head of a request may be as long as with Node, so that a value that takes long to read can be long */
const HEAD_SIZE = 16384;
process.env.UWS_HTTP_MAX_HEADERS_SIZE = String(HEAD_SIZE);

const isBun = Boolean(process.versions.bun);
const original = options.target === 'express';
const express = require(original ? 'express' : path.resolve(options.target));
/* a module Express depends on, or what stands in for it here */
const lib = (name) => require(original ? require.resolve(name, { paths: [require.resolve('express')] }) : path.join(path.dirname(path.resolve(options.target)), 'express', 'lib', name));

/* ---- the cases, and what they are written with ---- */

const cases = [];
/* known: why the case fails for now, with Node and with Bun */
const test = (name, run, known = {}) => cases.push({ name, run, known: original ? undefined : known[isBun ? 'bun' : 'node'] });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* An application with the routes of build, on a port of its own until the case ends */
const servers = [];
async function listen(build) {
    const app = express();
    build(app);
    const server = await new Promise((resolve) => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    return { server, port: server.address().port };
}

/* Sends the parts, a number being a pause in ms, and resolves with what came back (as latin1) once the
 * server has closed the connection, or has been silent for a while */
function exchange(port, parts, silence = 1500) {
    return new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        let received = '';
        let timer = setTimeout(() => socket.destroy(), silence);
        socket.on('data', (data) => {
            received += data.toString('latin1');
            clearTimeout(timer);
            timer = setTimeout(() => socket.destroy(), silence);
        });
        socket.on('error', () => {});
        socket.on('close', () => {
            clearTimeout(timer);
            resolve(received);
        });
        (async () => {
            for (const part of parts) {
                if (typeof part === 'number') await sleep(part);
                else if (!socket.destroyed) socket.write(part, 'latin1');
            }
        })();
    });
}

function head(method, target, headers = {}) {
    const lines = Object.entries({ Host: 'localhost', ...headers }).map(([name, value]) => `${name}: ${value}\r\n`);
    return `${method} ${target} HTTP/1.1\r\n${lines.join('')}\r\n`;
}

function parse(received) {
    const end = received.indexOf('\r\n\r\n');
    const [line, ...fields] = received.slice(0, end).split('\r\n');
    const headers = Object.create(null);
    for (const field of fields) {
        const name = field.slice(0, field.indexOf(':')).toLowerCase();
        headers[name] = (name in headers ? headers[name] + ', ' : '') + field.slice(name.length + 1).trim();
    }
    return { status: Number(line.split(' ')[1]), headers, body: received.slice(end + 4), received };
}

/* One request on a connection of its own */
async function request(port, target, { method = 'GET', headers = {}, body, later = [] } = {}) {
    if (body !== undefined) headers = { 'Content-Length': Buffer.byteLength(body), ...headers };
    return parse(await exchange(port, [head(method, target, { Connection: 'close', ...headers }), ...(body === undefined ? [] : [body]), ...later]));
}

/* run must take less than limit ms; it has three tries, as one may meet a pause of the machine */
async function quick(what, limit, run) {
    let best = Infinity;
    for (let left = 3; left > 0 && best >= limit; left--) {
        const start = performance.now();
        await run();
        best = Math.min(best, performance.now() - start);
    }
    assert.ok(best < limit, `${what} took ${best.toFixed(0)} ms`);
}

/* Uploads size bytes, reading the answer after some ms, until all are sent, the server closes or has taken
 * none for a while; resolves with the socket and how much went each way */
async function upload(port, target, size, { readsAfter = 0, patience = 300 } = {}) {
    const socket = net.connect(port, '127.0.0.1');
    const state = { socket, sent: 0, received: 0, tail: '' };
    let goOn;
    socket.on('error', () => {});
    socket.on('close', () => goOn?.(false));
    socket.on('drain', () => goOn?.(true));
    socket.on('data', (data) => {
        state.received += data.length;
        state.tail = (state.tail + data.toString('latin1')).slice(-200);
    });
    if (readsAfter !== 0) {
        socket.pause();
        if (readsAfter !== Infinity) setTimeout(() => socket.resume(), readsAfter);
    }
    socket.write(head('POST', target, { 'Content-Length': size }));
    const block = Buffer.alloc(65536, 'x');
    while (state.sent < size && !socket.destroyed) {
        const part = block.subarray(0, Math.min(block.length, size - state.sent));
        state.sent += part.length;
        if (!socket.write(part)) {
            const timer = setTimeout(() => goOn(false), patience);
            const drained = await new Promise((resolve) => { goOn = resolve; });
            clearTimeout(timer);
            if (!drained) break;
        }
    }
    return state;
}

/* The same from a thread of its own, where the client is as fast as a proxy on the same machine: resolves once the
 * server has closed the connection, or after 4 s */
async function uploadFast(port, target, size) {
    const client = new Worker(`const socket = require('net').connect(${port}, '127.0.0.1');
        socket.on('error', () => {}).on('data', () => {});
        const block = Buffer.alloc(1048576, 'x');
        socket.write(${JSON.stringify(head('POST', target, { 'Content-Length': size, Connection: 'close' }))});
        let left = ${size / MB};
        const send = () => { while (left-- > 0) if (!socket.write(block)) return socket.once('drain', send); };
        send();`, { eval: true });
    await Promise.race([new Promise((resolve) => client.once('exit', resolve)), sleep(4000)]);
    await client.terminate();
}

async function until(what, condition, limit = 5000) {
    for (const end = Date.now() + limit; !condition(); await sleep(5)) {
        if (Date.now() > end) assert.fail(`${what}: not after ${limit} ms`);
    }
}

/* What the heap and the buffers hold once the garbage is gone */
const collect = isBun ? () => Bun.gc(true) : (() => {
    require('v8').setFlagsFromString('--expose_gc');
    return require('vm').runInNewContext('gc');
})();
function held() {
    collect();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
}

/* a directory to serve, and one next to it with a name that starts the same */
const files = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-security-'));
const root = path.join(files, 'public');
fs.mkdirSync(path.join(root, 'dir'), { recursive: true });
fs.mkdirSync(path.join(files, 'public-restricted'));
fs.writeFileSync(path.join(root, 'file.txt'), 'public');
fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(MB));
fs.writeFileSync(path.join(files, 'public-restricted', 'secret.txt'), 'SECRET');
process.on('exit', () => fs.rmSync(files, { recursive: true, force: true }));

/* ---- requests ---- */

test('a method in other case does not pass where its name is checked', async () => {
    const { port } = await listen((app) => {
        app.use((req, res, next) => (req.method === 'POST' && req.headers.authorization === undefined ? res.sendStatus(401) : next()));
        app.post('/admin', (req, res) => res.send('done'));
    });
    for (const method of ['POST', 'post', 'Post', 'posT']) {
        const { status } = await request(port, '/admin', { method, body: '' });
        assert.ok(status === 400 || status === 401, `${method} gives ${status}`);
    }
}, { bun: 'Bun.serve takes only the methods it knows, in upper case, and closes the connection on any other without an answer' });

test('a header named as a property of every object has its own value', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.json([req.headers.constructor, req.get('toString'), req.headers.polluted === undefined])));
    const { body } = await request(port, '/', { headers: { constructor: 'a', tostring: 'b', __proto__: null, ['__proto__']: 'polluted' } });
    assert.strictEqual(body, '["a","b",true]');
});

/* what a proxy that lets only some paths through has seen is what must be served */
const pathsTo = async (targets, host) => {
    const { port } = await listen((app) => {
        app.get('/admin', (req, res) => res.send('ADMIN'));
        app.use((req, res) => res.send(req.url));
    });
    for (const target of targets) {
        const { body } = await request(port, target, { headers: { Host: host } });
        assert.notStrictEqual(body, 'ADMIN', `GET ${target} with Host: ${host}`);
    }
};

test('a Host header does not change the path', async () => {
    for (const host of ['?', 'a b', 'localhost/', '/admin?', 'localhost/admin?', 'a@b', '']) await pathsTo(['/public', '/public/xx/admin', '/admins/admin'], host);
});

test('a path is served as it was sent', () => pathsTo(['/public/../admin', '/%2e%2e/admin', '/public/%2E%2e/admin', '/public\\..\\admin', '/./admin', '/admin/x/..'], 'localhost'), { bun: 'Bun gives the URL with ".." and "\\" resolved' });

test('a head without end is refused', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.send('ok')));
    const received = await exchange(port, [`GET / HTTP/1.1\r\nHost: localhost\r\nX: ${'x'.repeat(4 * HEAD_SIZE)}`]);
    assert.match(received, /^(HTTP\/1\.1 4\d\d |$)/);
});

/* Where Express has Node's parser this package has that of uWS, and with Bun that of Bun. A request that a proxy
 * reads differently is how another one is smuggled past it */
const reached = async (bytes) => {
    const seen = [];
    const { port } = await listen((app) => app.use((req, res) => {
        seen.push(req.url);
        req.resume().on('end', () => res.send('ok'));
    }));
    const received = await exchange(port, [].concat(bytes), 300);
    return { seen, received };
};

test('a Content-Length that is no number does not reach a handler', async () => {
    for (const length of ['5a', '+5', '5,5', '5\r\nContent-Length: 6', '0x5', '-5']) {
        const { seen } = await reached(`POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${length}\r\n\r\nhello`);
        assert.deepStrictEqual(seen, [], `Content-Length: ${JSON.stringify(length)}`);
    }
});

test('a Transfer-Encoding that does not end in one chunked is refused', async () => {
    for (const coding of ['xchunked', 'chunked, chunked', 'identity', 'chunked\r\nTransfer-Encoding: identity', 'chunked, identity']) {
        const { received } = await reached(`POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: ${coding}\r\n\r\n5\r\nhello\r\n0\r\n\r\n`);
        /* Node gives such a request to the handler and refuses its body: no answer but 400 */
        assert.ok(!received.includes(' 200 '), `Transfer-Encoding: ${JSON.stringify(coding)} was answered`);
    }
});

test('a chunked body is framed by CRLF and by sizes alone', async () => {
    for (const body of ['5\nhello\r\n0\r\n\r\n', '5\r\nhello\n0\r\n\r\n', '\r\n\r\n', '0\n\n', '5\rhello\r\n0\r\n\r\n', 'g\r\nhello\r\n0\r\n\r\n', '-5\r\nhello\r\n0\r\n\r\n']) {
        const { received } = await reached(`POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n${body}`);
        assert.ok(!received.includes(' 200 '), `${JSON.stringify(body)} was taken`);
    }
});

test('what follows the last chunk is headers', async () => {
    for (const trailer of ['no colon', 'a: \0', 'a b: c']) {
        const { received } = await reached(`POST / HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n${trailer}\r\n\r\n`);
        assert.ok(!received.includes(' 200 '), `${JSON.stringify(trailer)} was taken`);
    }
}, { bun: 'the parser of Bun skips it unread' });

test('nothing is served after a request that closes the connection', async () => {
    const { seen } = await reached('GET /first HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\nGET /second HTTP/1.1\r\nHost: localhost\r\n\r\n');
    assert.deepStrictEqual(seen, ['/first']);
});

test('a PROXY protocol header of a client is refused', async () => {
    const header = Buffer.concat([Buffer.from('0d0a0d0a000d0a515549540a2111000c', 'hex'), Buffer.from([1, 2, 3, 4, 127, 0, 0, 1, 0, 80, 0, 80])]);
    const { seen } = await reached([Buffer.concat([header, Buffer.from(head('GET', '/'))])]);
    assert.deepStrictEqual(seen, []);
}, { node: 'uWebSockets/src/HttpParser.h takes it from anyone, as build.c has UWS_WITH_PROXY' });

test('the bytes of a header are read one by one', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.send(Buffer.from(req.get('x'), 'latin1').toString('hex'))));
    const { body } = await request(port, '/', { headers: { X: 'caf\xe9\xff' } });
    assert.strictEqual(body, '636166e9ff');
});

/* ---- bodies ---- */

test('GHSA-27r3-jxmh-p828 body-parser: bytes after a compressed body do not end the process', async () => {
    const { port } = await listen((app) => {
        app.use(express.json(), express.urlencoded(), express.text(), express.raw());
        app.post('/', (req, res) => res.json(req.body));
    });
    const trailing = Buffer.from('bytes after the end');
    for (const [coding, compress] of [['gzip', zlib.gzipSync], ['deflate', zlib.deflateSync], ['br', zlib.brotliCompressSync]]) {
        for (const [type, text] of [['application/json', '{"a":1}'], ['text/plain', 'abc'], ['application/octet-stream', 'abc'], ['application/x-www-form-urlencoded', 'a=1']]) {
            const body = compress(text);
            const headers = { 'Content-Type': type, 'Content-Encoding': coding };
            await request(port, '/', { method: 'POST', headers, body: Buffer.concat([body, trailing]) });
            await request(port, '/', { method: 'POST', headers: { ...headers, 'Content-Length': body.length + trailing.length }, body, later: [10, trailing] });
            const { status } = await request(port, '/', { method: 'POST', headers, body });
            assert.strictEqual(status, 200, `${coding} of ${type}`);
        }
    }
});

test('GHSA-v422-hmwv-36x6 body-parser: a limit that is no size is an error, not no limit', async () => {
    for (const parser of ['json', 'raw', 'text', 'urlencoded']) {
        for (const limit of ['a lot', '', NaN]) assert.throws(() => express[parser]({ limit }), TypeError, `${parser}, limit ${limit}`);
    }
});

test('GHSA-wqch-xfxh-vrr4 body-parser: a form of very many parameters is refused at once', async () => {
    const { port } = await listen((app) => {
        app.post('/simple', express.urlencoded());
        app.post('/extended', express.urlencoded({ extended: true }));
    });
    for (const target of ['/simple', '/extended']) {
        for (const piece of ['a&', '&', 'a[]=&', '=&', '%&']) {
            await quick(`${target} of ${piece}`, 100, async () => {
                const { status } = await request(port, target, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: piece.repeat(100000 / piece.length) });
                assert.strictEqual(status, 413);
            });
        }
    }
});

test('GHSA-qwcr-r2fm-qrc7 body-parser: a form nested very deep is refused at once', async () => {
    const { port } = await listen((app) => app.post('/', express.urlencoded({ extended: true })));
    for (const body of ['a' + '[b]'.repeat(33000) + '=1', 'a' + '['.repeat(99000), 'a' + '[]'.repeat(49000), `a${'[b]'.repeat(33)}=1&`.repeat(900)]) {
        await quick(body.slice(0, 12), 100, async () => {
            const { status } = await request(port, '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
            assert.ok(status === 400 || status === 404, `${body.slice(0, 12)} gives ${status}`);
        });
    }
});

test('a compressed body is limited by its size unpacked', async () => {
    const { port } = await listen((app) => app.post('/', express.text({ limit: '100kb' }), (req, res) => res.send('taken')));
    const bomb = Buffer.alloc(50 * MB, 'x');
    for (const [coding, body] of [['gzip', zlib.gzipSync(bomb, { level: 1 })], ['deflate', zlib.deflateSync(bomb, { level: 1 })], ['br', zlib.brotliCompressSync(bomb, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } })]]) {
        await quick(coding, 100, async () => {
            const { status } = await request(port, '/', { method: 'POST', headers: { 'Content-Type': 'text/plain', 'Content-Encoding': coding }, body });
            assert.strictEqual(status, 413, coding);
        });
    }
});

test('a body that goes on after the response is not kept', async () => {
    let req;
    const { port } = await listen((app) => {
        app.post('/', (request, res) => {
            req = request;
            setTimeout(() => res.end('early'), 5);
        });
        app.get('/', (req, res) => res.end('next'));
    });
    const client = await upload(port, '/', 32 * MB);
    /* the next request is read after all of the body */
    client.socket.write(head('GET', '/'));
    await until('the next answer', () => client.tail.includes('next'));
    client.socket.destroy();
    assert.strictEqual(client.sent, 32 * MB);
    assert.ok(req.readableLength < 8 * MB, `${req.readableLength} bytes are kept`);
});

/* Uploads of size bytes to a handler that answers at once, and reads the body from before that on, or from after it */
async function accepted(size) {
    for (const when of ['before', 'after']) {
        let got = 0, ended = false;
        const { port } = await listen((app) => app.post('/', (req, res) => {
            const read = () => req.on('data', (chunk) => { got += chunk.length; }).on('end', () => { ended = true; });
            if (when === 'before') read();
            res.status(202).end();
            if (when === 'after') read();
        }));
        const client = await upload(port, '/', size);
        await until(`the end of an upload read from ${when} its answer on`, () => ended);
        client.socket.destroy();
        assert.strictEqual(got, size);
    }
}

test('an upload that is answered at once comes whole', async () => {
    for (const size of [1, 5000, MB]) await accepted(size);
});

test('a long upload that is answered at once comes whole', () => accepted(32 * MB), { bun: 'Bun.serve gives no more of a body once its response is complete' });

test('a body that is read slowly after its answer comes whole, and does not pile up', async () => {
    let most = 0, got = 0;
    const { port } = await listen((app) => app.post('/', async (req, res) => {
        res.status(202).end();
        for await (const chunk of req) {
            got += chunk.length;
            most = Math.max(most, req.readableLength);
            if (chunk.length > 1000) await sleep(2);
        }
    }));
    const client = await upload(port, '/', 64 * MB);
    await until('the end of the body', () => got === 64 * MB);
    client.socket.destroy();
    assert.ok(most < 4 * MB, `${(most / MB).toFixed(0)} MB wait to be read`);
}, { bun: 'Bun.serve gives no more of a body once its response is complete' });

test('a request that is destroyed while it is read has no end', async () => {
    const events = [];
    const { port } = await listen((app) => app.post('/', (req) => {
        for (const name of ['aborted', 'end', 'close']) req.on(name, () => events.push(name));
        req.on('data', () => req.destroy());
    }));
    const client = await upload(port, '/', 1000);
    await until('the close of the request', () => events.includes('close'));
    client.socket.destroy();
    assert.deepStrictEqual(events, ['aborted', 'close']);
});

test('a body in pieces of one byte is held in little more than its size', async () => {
    const { port } = await listen((app) => app.post('/', express.text({ limit: MB })));
    const PIECES = 100000;
    const before = held();
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(head('POST', '/', { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' }));
    /* the last of them never comes */
    for (let sent = 0; sent < PIECES; sent += 1000) {
        if (!socket.write('1\r\nx\r\n'.repeat(1000))) await new Promise((resolve) => socket.once('drain', resolve));
    }
    await sleep(100);
    const perPiece = (held() - before) / PIECES;
    socket.destroy();
    assert.ok(perPiece < 60, `${perPiece.toFixed(0)} bytes are held for each`);
});

test('an upload that is echoed arrives whole, also if the client begins to read late', async () => {
    const { port } = await listen((app) => app.post('/', (req, res) => req.pipe(res)));
    for (const [size, readsAfter] of [[8 * MB, 100], [64 * MB, 0]]) {
        const client = await upload(port, '/', size, { readsAfter });
        await until(`the end of an echo of ${size / MB} MB`, () => client.tail.endsWith('0\r\n\r\n'));
        client.socket.destroy();
        assert.ok(client.received > size);
    }
});

test('a client that uploads and never reads does not have all of it kept', async () => {
    let most = 0;
    const { port } = await listen((app) => app.post('/', (req, res) => {
        const look = setInterval(() => { most = Math.max(most, req.readableLength + res.writableLength); }, 1);
        req.pipe(res);
        res.on('close', () => clearInterval(look));
    }));
    const client = await upload(port, '/', 64 * MB, { readsAfter: Infinity });
    client.socket.destroy();
    assert.ok(most < 4 * MB, `${(most / MB).toFixed(0)} MB are kept`);
});

test('a long upload that is echoed to a client that begins to read late arrives whole', async () => {
    const { port } = await listen((app) => app.post('/', (req, res) => req.pipe(res)));
    const client = await upload(port, '/', 64 * MB, { readsAfter: 100 });
    await until('the end of the echo', () => client.tail.endsWith('0\r\n\r\n'));
    client.socket.destroy();
    assert.ok(client.received > 64 * MB);
});

test('a handler that reads slowly holds back a fast client', async () => {
    let most = 0;
    const { port } = await listen((app) => app.post('/', async (req, res) => {
        for await (const chunk of req) {
            most = Math.max(most, req.readableLength);
            if (chunk.length > 1000) await sleep(2);
        }
        res.end();
    }));
    await uploadFast(port, '/', 64 * MB);
    assert.ok(most < 4 * MB, `${(most / MB).toFixed(0)} MB wait to be read`);
});

test('a body that is read slowly does not pile up once the response is out', async () => {
    let most = 0;
    const { port } = await listen((app) => app.post('/', async (req, res) => {
        setTimeout(() => res.end('early'), 5);
        try {
            for await (const chunk of req) {
                most = Math.max(most, req.readableLength);
                if (chunk.length > 1000) await sleep(2);
            }
        } catch (error) {
            /* the request may be given up, see MAX_UNPAUSED_BODY in src/express/http.js */
            assert.strictEqual(error.code, 'ECONNRESET');
        }
    }));
    await uploadFast(port, '/', 64 * MB);
    assert.ok(most < 24 * MB, `${(most / MB).toFixed(0)} MB wait to be read`);
});

test('a body that the handler paused waits while a file is sent', async () => {
    const file = path.join(files, 'long.bin');
    fs.writeFileSync(file, Buffer.alloc(32 * MB));
    let most = 0;
    const { port } = await listen((app) => app.post('/', (req, res) => {
        req.pause();
        const look = setInterval(() => { most = Math.max(most, req.readableLength); }, 5);
        res.sendFile(file, () => clearInterval(look));
    }));
    const client = await upload(port, '/', 64 * MB, { readsAfter: 500 });
    await until('the end of the file', () => client.received > 32 * MB);
    client.socket.destroy();
    assert.ok(most < 4 * MB, `${(most / MB).toFixed(0)} MB wait to be read`);
});

test('a client that leaves while its whole body waits to be read is noticed', async () => {
    let left = false;
    const { port } = await listen((app) => app.post('/', (req, res) => {
        req.once('readable', () => {});
        res.on('close', () => { left = true; });
    }));
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    /* in one read of the server, more than a request holds before its reader is waited for, and then the end */
    socket.write(`${head('POST', '/', { 'Transfer-Encoding': 'chunked' })}${(70000).toString(16)}\r\n${'x'.repeat(70000)}\r\n1\r\nx\r\n0\r\n\r\n`);
    await sleep(50);
    assert.strictEqual(left, false);
    socket.destroy();
    await until('the close of the response', () => left);
});

/* ---- the life of a request ---- */

test('a stream that fails ends the response, not the process', async () => {
    const { port } = await listen((app) => {
        app.get('/pipeline', (req, res) => pipeline(new Readable({ read() { this.destroy(new Error('no such file')); } }), res, () => {}));
        app.get('/response', (req, res) => res.destroy(new Error('over')));
        app.get('/socket', (req, res) => req.socket.destroy(new Error('over')));
        app.get('/request', (req, res) => req.destroy(new Error('over')));
        app.get('/', (req, res) => res.send('alive'));
    });
    for (const target of ['/pipeline', '/response', '/socket', '/request']) {
        const start = performance.now();
        const received = await exchange(port, [head('GET', target)]);
        assert.ok(performance.now() - start < 1000, `${target}: the connection stays open`);
        assert.strictEqual(received, '', target);
    }
    assert.strictEqual((await request(port, '/')).body, 'alive');
});

test('a write after the end is no uncaught error once the client has gone', async () => {
    const done = [];
    const { port } = await listen((app) => {
        app.get('/gone', (req, res) => {
            res.write('a');
            res.on('close', () => setTimeout(() => {
                res.end('b');
                res.write('c', (error) => done.push(error.code));
            }, 5));
        });
        app.get('/sent', (req, res) => {
            res.end('a');
            setTimeout(() => res.write('b', (error) => done.push(error.code)), 20);
        });
    });
    const socket = net.connect(port, '127.0.0.1', () => socket.write(head('GET', '/gone')));
    socket.once('data', () => socket.destroy());
    await request(port, '/sent');
    await until('both writes', () => done.length === 2);
    assert.deepStrictEqual(done, ['ERR_STREAM_WRITE_AFTER_END', 'ERR_STREAM_WRITE_AFTER_END']);
});

test('an encoding there is not is an error in the handler, not the end of the process', async () => {
    const { port } = await listen((app) => {
        app.get('/', (req, res) => {
            res.write('a');
            res.end('b', req.query.encoding);
        });
    });
    await request(port, '/?encoding=latin2');
    assert.match((await request(port, '/?encoding=latin1')).received, /^HTTP\/1.1 200 /);
});

test('a request after one with an unread body is answered', async () => {
    const { port } = await listen((app) => {
        app.use(express.static(root));
        app.post('/length', (req, res) => setTimeout(() => {
            res.set('Content-Length', '5');
            res.write('12345');
            res.end();
        }, 10));
        app.get('/next', (req, res) => res.send('second'));
    });
    for (const [method, target] of [['GET', '/big.bin'], ['POST', '/length']]) {
        const received = await exchange(port, [head(method, target, { 'Content-Length': MB }), Buffer.alloc(MB), 100, head('GET', '/next', { Connection: 'close' })]);
        assert.ok(received.endsWith('second'), `after ${method} ${target}`);
    }
});

test('a handler can tell that the client has gone', async () => {
    let state;
    const { port } = await listen((app) => app.get('/', (req, res) => {
        res.on('close', () => setTimeout(() => { state = [req.destroyed, req.socket.destroyed, res.destroyed]; }, 5));
    }));
    const socket = net.connect(port, '127.0.0.1', () => socket.write(head('GET', '/'), () => setTimeout(() => socket.destroy(), 20)));
    await until('the close', () => state !== undefined);
    assert.deepStrictEqual(state, [true, true, true]);
});

test('a server closes after closeAllConnections()', async () => {
    const { server, port } = await listen((app) => app.get('/', (req, res) => res.write('a')));
    await new Promise((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write(head('GET', '/')));
        socket.on('error', () => {}).once('data', () => resolve());
    });
    servers.length = 0;
    server.closeAllConnections();
    await sleep(20);
    await new Promise((resolve) => server.close(resolve));
    assert.strictEqual(server.listening, false);
});

test('a connection past maxConnections is closed', async () => {
    const { server, port } = await listen((app) => app.get('/', (req, res) => res.send('ok')));
    server.maxConnections = 2;
    const answers = await Promise.all([1, 2, 3, 4].map(() => exchange(port, [50, head('GET', '/')], 200)));
    assert.strictEqual(answers.filter((answer) => answer.includes(' 200 ')).length, 2);
    assert.strictEqual((await request(port, '/')).body, 'ok');
}, { bun: 'Bun does not tell of connections' });

test('answers that a client does not read are not kept without end', async () => {
    let served = 0;
    const { port } = await listen((app) => app.get('/', (req, res) => {
        served++;
        res.send('x'.repeat(5000));
    }));
    /* some 28,000 requests in 1 MB, pipelined: each answer would wait in memory */
    const one = head('GET', '/');
    const socket = net.connect(port, '127.0.0.1').on('error', () => {});
    socket.pause();
    socket.write(one.repeat(Math.floor(MB / one.length)));
    for (let last = -1; last !== served; await sleep(200)) last = served;
    socket.destroy();
    assert.ok(served < 8000, `${served} answers wait to be read`);
});

test('connections for which there is no descriptor do not keep the processor busy', async () => {
    const main = original ? require.resolve('express') : path.resolve(options.target);
    const code = `const server = require(${JSON.stringify(main)})().get('/', (req, res) => res.json(process.cpuUsage()))
        .listen(0, '127.0.0.1', () => console.log(server.address().port));`;
    const child = spawn('sh', ['-c', 'ulimit -n 120; exec "$0" -e "$1"', process.execPath, code], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = Number(await new Promise((resolve) => child.stdout.once('data', resolve)));
    const connect = () => net.connect(port, '127.0.0.1').on('error', () => {});
    const first = connect();
    const processorTime = () => new Promise((resolve) => {
        first.write(head('GET', '/'));
        first.once('data', (data) => {
            const { user, system } = JSON.parse(parse(data.toString('latin1')).body);
            resolve((user + system) / 1000);
        });
    });
    await processorTime();
    const others = Array.from({ length: 300 }, connect);
    /* with Bun it takes a second to begin */
    await sleep(2000);
    const before = await processorTime();
    await sleep(500);
    const spent = await processorTime() - before;
    /* those that have one are served, and others once these are gone */
    let served = 0;
    for (const socket of others) socket.once('data', () => served++).write(head('GET', '/'));
    await sleep(300);
    for (const socket of others) socket.destroy();
    await sleep(100);
    const { status } = await request(port, '/');
    child.kill();
    first.destroy();
    assert.ok(spent < 250, `${spent.toFixed(0)} ms of processor time in 500 ms`);
    assert.ok(served > 50, `${served} of the connections were served`);
    assert.strictEqual(status, 200);
}, { bun: 'Bun polls the listen socket again and again' });

test('servers without a free descriptor and without a connection go on, and serve once there is one', async () => {
    const main = original ? require.resolve('express') : path.resolve(options.target);
    /* a file that is only open does not keep the process going */
    const code = `const express = require(${JSON.stringify(main)}), fs = require('fs'), files = [];
        process.on('SIGUSR2', () => files.forEach((fd) => fs.closeSync(fd)));
        let left = 2;
        const servers = [1, 2].map(() => express().get('/', (req, res) => res.send('ok')).listen(0, '127.0.0.1', () => {
            if (--left) return;
            try { for (;;) files.push(fs.openSync(process.execPath)); } catch {}
            console.log(servers.map((server) => server.address().port).join());
        }));`;
    const child = spawn('sh', ['-c', 'ulimit -n 60; exec "$0" -e "$1"', process.execPath, code], { stdio: ['ignore', 'pipe', 'inherit'] });
    const ports = String(await new Promise((resolve) => child.stdout.once('data', resolve))).split(',').map(Number);
    const others = ports.map((port) => net.connect(port, '127.0.0.1').on('error', () => {}));
    await sleep(500);
    const { exitCode } = child;
    child.kill('SIGUSR2');
    await sleep(100);
    const answers = exitCode === null ? await Promise.all(ports.map((port) => request(port, '/'))) : [];
    child.kill();
    for (const socket of others) socket.destroy();
    assert.strictEqual(exitCode, null);
    assert.deepStrictEqual(answers.map((answer) => answer.body), ['ok', 'ok']);
});

/* ---- responses ---- */

/* what Node's http refuses in a header */
const BREAKS = ['\r\n', '\n', '\r', '\0'];

test('nothing an application passes on can begin another header', async () => {
    const setters = {
        set: (res, value) => res.set('X-Value', value),
        'set name': (res, value) => res.set(value, '1'),
        append: (res, value) => res.append('X-Value', value),
        type: (res, value) => res.type(value),
        'type with a slash': (res, value) => res.type('text/' + value),
        attachment: (res, value) => res.attachment(value),
        location: (res, value) => res.location(value),
        redirect: (res, value) => res.redirect(value),
        links: (res, value) => res.links({ next: value }),
        'links relation': (res, value) => res.links({ [value]: 'a' }),
        vary: (res, value) => res.vary(value),
        cookie: (res, value) => res.cookie('a', value),
        'cookie encoded by the application': (res, value) => res.cookie('a', value, { encode: String }),
        'cookie name': (res, value) => res.cookie(value, 'a'),
        'cookie path': (res, value) => res.cookie('a', 'b', { path: value }),
        'cookie domain': (res, value) => res.cookie('a', 'b', { domain: value }),
        'cookie priority': (res, value) => res.cookie('a', 'b', { priority: value }),
        clearCookie: (res, value) => res.clearCookie(value),
        download: (res, value) => res.download('file.txt', value, { root }),
        status: (res, value) => { res.statusMessage = value; },
        writeHead: (res, value) => res.writeHead(200, value),
        'writeHead headers': (res, value) => res.writeHead(200, { 'X-Value': value }),
        setHeader: (res, value) => res.setHeader('X-Value', [value, value]),
        jsonp: (res, value) => res.jsonp({ [value]: value })
    };
    const { port } = await listen((app) => app.get('/:setter', (req, res) => {
        setters[req.params.setter](res, req.query.value);
        if (!res.headersSent && req.params.setter !== 'download') res.end();
    }));
    for (const setter of Object.keys(setters)) {
        for (const line of BREAKS) {
            const { received } = await request(port, `/${encodeURIComponent(setter)}?value=${encodeURIComponent(`a${line}X-Injected: 1${line}${line}b`)}`);
            assert.match(received, /^HTTP\/1\.1 \d{3} /, `${setter} is not answered`);
            const fields = received.slice(0, received.indexOf('\r\n\r\n'));
            assert.ok(!/[\r\n\0]X-Injected/i.test(fields) && !/[^\r]\n|\r[^\n]|\0/.test(fields), `${setter} with ${JSON.stringify(line)} sends ${JSON.stringify(fields)}`);
        }
    }
});

test('a status line changed after writeHead() adds no header', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => {
        res.writeHead(200);
        res.statusMessage = 'OK\r\nX-Injected: 1';
        res.end();
    }));
    assert.doesNotMatch((await request(port, '/')).received, /X-Injected/);
});

test('the page of an error is plain, and tells nothing in production', async () => {
    const { port } = await listen((app) => {
        app.set('env', 'production');
        app.get('/client', () => { throw Object.assign(new Error('<script>alert(1)</script>'), { status: 400 }); });
        app.get('/server', () => { throw new Error('the password is SECRET'); });
    });
    for (const target of ['/client', '/server', '/%3Cscript%3Ealert(1)%3C/script%3E', '/"><script>alert(1)</script>', '/%']) {
        const { received, headers } = await request(port, target);
        assert.doesNotMatch(received, /<script|SECRET|security\.js/, target);
        assert.strictEqual(headers['content-security-policy'], "default-src 'none'", target);
        assert.strictEqual(headers['x-content-type-options'], 'nosniff', target);
    }
});

test('half of a surrogate pair is sent as U+FFFD', async () => {
    /* res.send() makes a Buffer of the text, for the ETag */
    const { port } = await listen((app) => {
        app.get('/end', (req, res) => res.end('a\ud800b'));
        app.get('/write', (req, res) => {
            res.write('a\ud800b');
            res.end();
        });
    });
    assert.strictEqual((await request(port, '/end')).body, 'a\xef\xbf\xbdb');
    assert.match((await request(port, '/write')).body, /a\xef\xbf\xbdb/);
});

test('GHSA-gpvr-g6gh-9mc2 express: the page of an error names its charset', async () => {
    const { port } = await listen((app) => app.get('/400', (req, res, next) => next(Object.assign(new Error('+ADw-script+AD4-'), { status: 400 }))));
    for (const target of ['/400', '/+ADw-script+AD4-']) {
        assert.strictEqual((await request(port, target)).headers['content-type'], 'text/html; charset=utf-8', target);
    }
});

test('a JSONP callback is a name, and no page', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.jsonp({ a: '  ' })));
    const { body, headers } = await request(port, '/?callback=' + encodeURIComponent('alert(1);//<script> '));
    assert.strictEqual(body, `/**/ typeof alert1script === 'function' && alert1script({"a":"\\u2028\\u2029"});`);
    assert.strictEqual(headers['x-content-type-options'], 'nosniff');
});

test('GHSA-qw6h-vgh9-j6wx express: the page of a redirect has no link and no markup of the URL', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.redirect(req.query.url)));
    for (const url of ['javascript:alert(1)', 'http://example.com/"><script>alert(1)</script>', "http://example.com/'><img src=x onerror=alert(1)>", '//example.com/&#x3C;b>']) {
        const { status, body } = await request(port, '/?url=' + encodeURIComponent(url), { headers: { Accept: 'text/html' } });
        assert.strictEqual(status, 302);
        assert.doesNotMatch(body, /<(a|script|img|b)\b/i, url);
    }
});

test('GHSA-rv95-896h-c2vc express: a redirect goes to the host the application saw', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.redirect(req.query.url)));
    for (const url of ['http://google.com\\@apple.com', 'http://google.com\\\\@apple.com', 'https://google.com#@apple.com', 'http://google.com%5c@apple.com', 'http:\\\\google.com/a', 'http://user:p%40ss@google.com:80/a?b#c', '/a//b', '\\\\google.com']) {
        const { location } = (await request(port, '/?url=' + encodeURIComponent(url))).headers;
        assert.strictEqual(new URL(location, 'http://localhost').host, new URL(url, 'http://localhost').host, url);
    }
});

test('GHSA-jj78-5fmv-mv28 express: a relative redirect does not take the host of the URL asked for', async () => {
    const { port } = await listen((app) => app.use((req, res) => res.redirect('./login')));
    for (const target of ['//example.com', '//example.com/a/', '/\\example.com/']) {
        assert.strictEqual((await request(port, target)).headers.location, './login', target);
    }
});

test('GHSA-cm5g-3pgc-8rg4 express: res.links() writes one header, with the URLs as they are given', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.links({ next: req.query.url }).end()));
    const url = 'http://example.com/a>; rel="preload", <http://evil.example/b';
    /* Express 5 leaves it to the application to encode them */
    assert.strictEqual((await request(port, '/?url=' + encodeURIComponent(url))).headers.link, `<${url}>; rel="next"`);
});

test('GHSA-pxg6-pf52-xh8x cookie: name, path and domain cannot set another attribute', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => {
        const { name = 'a', path, domain } = req.query;
        res.cookie(name, 'value', { path, domain }).end();
    }));
    for (const query of ['name=userName=x; Max-Age=2592000; a', 'name=a=b', 'name=a b', 'name=a,b', 'path=/; Domain=example.com', 'domain=example.com; Path=/', 'domain=a=b', 'name=']) {
        const { status, headers } = await request(port, '/?' + encodeURI(query).replace(/;/g, '%3B').replace(/(=.*)=/, '$1%3D'));
        assert.strictEqual(status, 500, `${query} sends ${headers['set-cookie']}`);
        assert.strictEqual(headers['set-cookie'], undefined);
    }
});

test('GHSA-92vm-wfm5-mxvv cookie-signature: signatures are compared in constant time', async () => {
    const { sign, unsign } = lib('cookie-signature');
    const signed = sign('value', 'secret');
    const { timingSafeEqual } = crypto;
    let compared = 0;
    crypto.timingSafeEqual = (a, b) => {
        compared++;
        return timingSafeEqual(a, b);
    };
    try {
        assert.strictEqual(unsign(signed, 'secret'), 'value');
        assert.strictEqual(unsign(signed.slice(0, -1) + (signed.endsWith('a') ? 'b' : 'a'), 'secret'), false);
        assert.strictEqual(compared, 2);
    } finally {
        crypto.timingSafeEqual = timingSafeEqual;
    }
    for (const value of ['', '.', 'value', 'value.', signed + 'a', 'value.€' + signed.slice(7), signed.slice(0, -1), 'valuf' + signed.slice(5)]) assert.strictEqual(unsign(value, 'secret'), false, value);
});

/* ---- files ---- */

const serveFiles = (app) => {
    app.set('env', 'production');
    app.use('/static', express.static(root));
    app.get('/send', (req, res) => res.sendFile(req.query.file, { root }));
    app.get('/download/*file', (req, res) => res.download(req.params.file.join('/'), { root }));
    app.use(express.static(root));
};

test('GHSA-xwg4-93c6-3h42 send: no path leaves the root, also for a directory whose name begins the same', async () => {
    const { port } = await listen(serveFiles);
    const ups = ['..', '%2e%2e', '%2E.', '.%2e', '%252e%252e', '..%00', '....', '..%5c', '%c0%ae%c0%ae', '%uff0e%uff0e'];
    for (const up of ups) {
        for (const slash of ['/', '%2f', '%5c', '//', '/./']) {
            for (const start of ['/', '/static/', '/static/dir/' + up + slash, '/send?file=', '/send?file=dir/' + up + slash, '/download/']) {
                const target = `${start}${up}${slash}public-restricted${slash}secret.txt`;
                assert.doesNotMatch((await request(port, target)).received, /SECRET/, target);
            }
        }
    }
    for (const target of ['/static../public-restricted/secret.txt', '/static/..%2f..%2f' + files.slice(1) + '/public-restricted/secret.txt', '/send?file=' + path.join(files, 'public-restricted', 'secret.txt')]) {
        assert.doesNotMatch((await request(port, target)).received, /SECRET/, target);
    }
    assert.strictEqual((await request(port, '/static/file.txt')).body, 'public');
});

test('GHSA-jgqf-hwc5-hh37 send: an answer tells nothing about the directories above the root', async () => {
    const { port } = await listen(serveFiles);
    for (const start of ['/static', '/send?file=']) {
        /* a path that leads back into the root, and one that does not */
        const back = await request(port, `${start}/../public/file.txt`);
        const not = await request(port, `${start}/../private/file.txt`);
        assert.deepStrictEqual([back.status, back.body.replace('/public/', '/private/')], [not.status, not.body], start);
        for (const file of ['/none', '/%00', '/dir%2f', '/file.txt%2f', '/' + 'a'.repeat(5000)]) {
            const { received } = await request(port, start + file);
            assert.ok(!received.includes(path.basename(files)), `${start}${file.slice(0, 20)} answers ${received.slice(0, 600)}`);
        }
    }
});

test('GHSA-m6fv-jmcg-4jfg, GHSA-cm22-4g7w-348p send, serve-static: the redirect to a directory has no markup of the URL', async () => {
    const { port } = await listen(serveFiles);
    for (const query of ['?"><script>alert(1)</script>', "?'><img/src=x/onerror=alert(1)>", '?&lt;b>']) {
        const { status, body, headers } = await request(port, '/static/dir' + query);
        assert.strictEqual(status, 301);
        assert.doesNotMatch(body, /<(a|script|img|b)\b/i, query);
        assert.strictEqual(headers['content-security-policy'], "default-src 'none'");
    }
});

test('GHSA-c3x7-gjmx-r2ff serve-static: the redirect to a directory stays on the host', async () => {
    const { port } = await listen((app) => app.use(express.static(root)));
    for (const target of ['//www.google.com/%2e%2e', '//dir', '///dir', '/\\dir', '//www.google.com/..%2fdir', '/%5cdir', '/%2fdir', '//example.com/%2e%2e/dir', '//dir?a', '//example.com@localhost/dir/..%2f..%2fdir']) {
        const { location } = (await request(port, target)).headers;
        if (location !== undefined) assert.strictEqual(new URL(location, 'http://localhost/').host, 'localhost', `${target} leads to ${location}`);
    }
});

test('a range asks for no more than the file', async () => {
    const { port } = await listen(serveFiles);
    for (const range of ['0-,'.repeat(4000) + '0-', '0-0,' + '1-1,'.repeat(3000) + '2-2', '-99999999999999999999', '0-99999999999999999999', '99999999999999999999-', '5-2', '-0', '0x0-0x1', '1e1-']) {
        await quick(`Range: bytes=${range.slice(0, 20)}`, 100, async () => {
            const { status, body } = await request(port, '/static/file.txt', { headers: { Range: 'bytes=' + range } });
            assert.ok([200, 206, 416].includes(status) && body.length < 2000, `Range: bytes=${range.slice(0, 20)} gives ${status} and ${body.length} bytes`);
        });
    }
});

/* ---- what it costs to read a request ---- */

/* Values of a head's length that take a regular expression with nested or adjacent quantifiers very long */
const pieces = ['a', '1', ' ', '\t', ',', ';', '-', '"', '\\', '=', '/', '.', ':', '%', '*', '[', 'a,', 'a ', ' ,', ', ', '; ', ';a', ';a=', 'a;q=', ';q=1', 'a=" ', '\\"', '"a" ,', 'W/"', 'a/b;', 'a/', 'a-', '1.', '::', '0-,'];
const hostile = pieces.flatMap((piece) => ['', 'a', ' !', '"'].map((end) => 'a' + piece.repeat(15000 / piece.length) + end));

async function quickHeaders(names) {
    const { port } = await listen((app) => {
        app.set('trust proxy', () => true);
        app.use(express.json());
        app.use((req, res) => {
            res.set('ETag', '"a"').set('Last-Modified', new Date(0).toUTCString());
            const read = [req.accepts('html', 'json'), req.acceptsCharsets('utf-8'), req.acceptsEncodings('gzip'), req.acceptsLanguages('en'), req.is('json', 'text/*'), req.fresh, req.range(1000), req.ips.length, req.ip, req.hostname, req.host, req.protocol, req.subdomains];
            res.attachment(String(read.length)).send('read');
        });
    });
    for (const name of names) {
        for (const value of hostile) {
            await quick(`${name}: ${JSON.stringify(value.slice(0, 8))}`, 50, () => request(port, '/', { headers: { [name]: value } }));
        }
    }
}

for (const [name, headers] of [
    ['GHSA-mpcf-4gmh-23w8 forwarded', ['X-Forwarded-For']],
    ['GHSA-9qj9-36jm-prpv fresh', ['If-None-Match', 'If-Modified-Since', 'Cache-Control']],
    ['GHSA-7mc5-chhp-fmc3 negotiator', ['Accept', 'Accept-Charset', 'Accept-Encoding', 'Accept-Language']],
    ['content-type, range-parser and the host names', ['Content-Type', 'Range', 'X-Forwarded-Host', 'X-Forwarded-Proto']]
]) test(`${name}: no value takes long to read`, () => quickHeaders(headers));

test('GHSA-wrvr-8mpx-r7pp mime: no name takes long to look up', async () => {
    const { port } = await listen((app) => {
        app.use(express.static(root));
        app.use((req, res) => res.type(req.url).end());
    });
    for (const piece of ['.', 'a', '/', '/.', '.a', '\\', '%2e']) {
        for (const end of ['', '.html', '/']) await quick(piece, 50, () => request(port, '/' + piece.repeat(15000 / piece.length) + end));
    }
});

test('GHSA-w9mr-4mfr-499f, GHSA-3fx5-fwvr-xrjg ms: no duration takes long to read', async () => {
    const { port } = await listen((app) => app.get('/', (req, res) => res.sendFile('file.txt', { root, maxAge: req.query.age })));
    for (const age of ['5'.repeat(15000) + ' minutea', '.5'.repeat(7000), '5' + ' '.repeat(5000) + 'x']) {
        await quick(age.slice(0, 8), 50, async () => assert.strictEqual((await request(port, '/?age=' + encodeURIComponent(age))).headers['cache-control'], 'public, max-age=0'));
    }
});

for (const [name, routes] of [
    ['GHSA-9wv6-86v2-598j, GHSA-rhx6-c78j-4q9w path-to-regexp: two parameters in a segment', ['/:a-:b', '/:a-:b.html', '/flights/:from-:to/x']],
    ['GHSA-37ch-88jc-xwx2 path-to-regexp: more parameters in a segment', ['/:a-:b-:c', '/:a-:b-:c-:d', '/:a-:b-:c-:d-:e-:f-:g/x']],
    ['GHSA-27v5-c462-wpq7 path-to-regexp: several wildcards', ['/*foo-*bar-:baz', '/*a-:b-*c-:d', '/x/*a-:b/*c/y', '/*a/b/*c/b/*d/b']]
]) {
    test(name, async () => {
        const { port } = await listen((app) => {
            for (const route of routes) app.get(route, (req, res) => res.json(req.params));
        });
        for (const piece of ['-', 'a-', '-a', '--a', '/b', '/-', 'b/', '%2d', '-%61', '.']) {
            for (const start of ['/', '/x/', '/flights/']) {
                for (const end of ['', '/', '/a', '/y', '-', '\\']) {
                    /* Express needs the square of the length for some of these */
                    await quick(start + piece, original ? 1000 : 100, () => request(port, start + piece.repeat(15000 / piece.length) + end));
                }
            }
        }
    });
}

test('GHSA-j3q9-mxjg-w52f path-to-regexp: sequential optional groups', async () => {
    const { port } = await listen((app) => {
        app.get(`/${'{a}'.repeat(8)}:z`, (req, res) => res.send('found'));
        assert.throws(() => app.get(`/${'{a}'.repeat(30)}:z`, () => {}), /Too many path combinations/);
    });
    assert.strictEqual((await request(port, '/aaaaaaaaa')).body, 'found');
    await quick('a long path', 100, () => request(port, '/' + 'a'.repeat(15000) + '/'));
});

/* ---- who the client is ---- */

test('GHSA-jqcg-44mw-7w3h proxy-addr: an IPv6 subnet that begins with zeros does not trust every IPv4 address', async () => {
    for (const trust of ['::ffff:10.0.0.0/8', '::/1', '::ffff:0:0/80', '10.0.0.0/8', '::ffff:10.0.0.0/104']) {
        const { port } = await listen((app) => {
            app.set('trust proxy', trust);
            app.get('/', (req, res) => res.json([req.ip, req.ips, req.protocol, req.hostname]));
        });
        const { body } = await request(port, '/', { headers: { 'X-Forwarded-For': '1.2.3.4', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'evil.example' } });
        assert.strictEqual(body, '["127.0.0.1",[],"http","localhost"]', trust);
    }
});

/* ---- query strings and objects ---- */

test('no request reaches Object.prototype', async () => {
    const { port } = await listen((app) => {
        app.set('query parser', 'extended');
        app.use(express.json(), express.urlencoded({ extended: true }));
        app.all('/*rest', (req, res) => res.json({ ...req.query, ...req.body, ...req.params }));
    });
    const before = Object.getOwnPropertyNames(Object.prototype).join();
    const forms = ['__proto__[polluted]=1', '__proto__.polluted=1', 'a[__proto__][polluted]=1', 'a[constructor][prototype][polluted]=1', 'constructor[prototype][polluted]=1', '[__proto__][polluted]=1', '__proto__[]=1', 'a[]=1&a[__proto__][polluted]=1', '__proto__[__proto__][polluted]=1', 'a[toString]=1&a[valueOf]=2'];
    for (const form of forms) {
        await request(port, '/a?' + form);
        await request(port, '/' + form, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
    }
    for (const body of ['{"__proto__":{"polluted":1}}', '{"constructor":{"prototype":{"polluted":1}}}', '{"a":{"__proto__":{"polluted":1}}}']) {
        await request(port, '/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    }
    assert.strictEqual({}.polluted, undefined);
    assert.strictEqual([].polluted, undefined);
    assert.strictEqual(Object.getOwnPropertyNames(Object.prototype).join(), before);
});

test('GHSA-hrpp-h998-j3pp qs: __proto__ and a length do not make a huge array', async () => {
    const { port } = await listen((app) => {
        app.set('query parser', 'extended');
        app.get('/', (req, res) => res.json([Array.isArray(req.query.a), [].concat(req.query.a).length]));
    });
    await quick('the query', 100, async () => {
        const { body } = await request(port, '/?a[__proto__]=b&a[__proto__]&a[length]=100000000');
        assert.strictEqual(body, '[false,1]');
    });
});

test('GHSA-gqgv-6jq5-jjj9 qs: brackets do not get a property of Object.prototype past the check', async () => {
    const { parse } = lib('qs');
    for (const query of [']=toString', ']]=toString', ']hello]=toString', 'toString=x', '[toString]=x', 'a[toString]=x', 'a[hasOwnProperty]=x']) {
        const parsed = parse(query, { allowPrototypes: false });
        assert.strictEqual(parsed.toString, Object.prototype.toString, query);
        assert.strictEqual((parsed.a || {}).hasOwnProperty, Object.prototype.hasOwnProperty, query);
        assert.strictEqual(Object.getPrototypeOf(parse(query, { plainObjects: true })), null, query);
    }
});

test('GHSA-f9cm-p3w6-xvr3, GHSA-jjv7-qpx3-h62q qs: depth and indexes cost no more than the query', async () => {
    const { parse } = lib('qs');
    await quick('a deep query', 50, () => parse('a' + '[b]'.repeat(300000) + '=c'));
    await quick('a sparse array', 50, () => assert.strictEqual(Array.isArray(parse('a[0]=b&a[100000000]=c&a[4294967294]=d').a), false));
    await quick('many sparse arrays', 50, () => parse(Array.from({ length: 1000 }, (_, i) => `a${i}[99999999]=b`).join('&')));
});

test('GHSA-6rw7-vpxm-498p, GHSA-w7fw-mjwx-w883, GHSA-x5fp-wj9c-mxmx qs: an array is limited however it is written', async () => {
    const { parse } = lib('qs');
    const limit = { comma: true, arrayLimit: 3 };
    for (const query of ['a[]=1&a[]=2&a[]=3&a[]=4', 'a[0]=1&a[1]=2&a[2]=3&a[3]=4', 'a=1&a=2&a=3&a=4', 'a=1,2,3,4', 'a[]=1,2,3,4', 'a[]=' + '1,'.repeat(100000)]) {
        assert.throws(() => parse(query, { ...limit, throwOnLimitExceeded: true }), RangeError, query.slice(0, 40));
        /* the original makes an array of "a[]=1,2,3,4" unless it is to throw */
        if (!query.startsWith('a[]=1,')) assert.deepStrictEqual(parse(query, limit), { a: { 0: '1', 1: '2', 2: '3', 3: '4' } }, query);
    }
});

test('GHSA-q8mj-m7cp-5q26, GHSA-4mjr-xmp4-gh2g, GHSA-6pq8-jhm2-2vcw qs: what parse() makes can be written again', async () => {
    const { parse, stringify } = lib('qs');
    for (const settings of [{ arrayFormat: 'comma' }, { arrayFormat: 'comma', encodeValuesOnly: true }, { arrayFormat: 'comma', encode: false }, {}]) {
        for (const value of [{ a: [null, 'b'] }, { a: [undefined, 'b'] }, { a: [null] }]) stringify(value, settings);
        for (const query of ['x[constructor][isBuffer]=y', 'a[0][toString]=x', 'a[][b]=c', 'a[0][valueOf]=x&a[0][toString]=y']) {
            for (const parsing of [{ allowPrototypes: true }, { plainObjects: true }]) stringify(parse(query, parsing), settings);
        }
        for (const text of ['{"a":{"constructor":{"isBuffer":"x"}}}', '{"a":[{"toString":"x"}]}', '{"a":[{"toString":null,"valueOf":1}]}']) stringify(JSON.parse(text), settings);
    }
});

/* ---- uWS.json ---- */

if (!original) {
    const { compile, get } = express.json;
    const verdict = (validate, text) => (validate(text) ? 'valid' : validate.errors[0].keyword);

    /* std::hash of libstdc++ for 64 bits, to choose keys that fall into one part of a hash table */
    const MASK = (1n << 64n) - 1n;
    const FACTOR = 0xc6a4a7935bd1e995n;
    const mix = (value) => value ^ value >> 47n;
    const hash = (key) => {
        const bytes = Buffer.from(key);
        let h = 0xc70f6907n ^ BigInt(bytes.length) * FACTOR & MASK;
        let i = 0;
        for (; i + 8 <= bytes.length; i += 8) h = (h ^ mix(bytes.readBigUInt64LE(i) * FACTOR & MASK) * FACTOR & MASK) * FACTOR & MASK;
        if (i < bytes.length) h = (h ^ BigInt('0x' + Buffer.from(bytes.subarray(i)).reverse().toString('hex'))) * FACTOR & MASK;
        return mix(mix(h) * FACTOR & MASK);
    };

    test('uWS.json: keys chosen to collide are told apart as fast as others', async () => {
        const COUNT = 8000;
        const keys = [];
        for (let i = 0; keys.length < COUNT; i++) if ((hash('k' + i) & 16383n) < 512n) keys.push(`"k${i}":1`);
        const text = `{${keys.join()}}`;
        for (const schema of [{ additionalProperties: { type: 'number' } }, { maxProperties: COUNT }, { minProperties: COUNT }]) {
            const validate = compile(schema);
            await quick(JSON.stringify(schema), 100, () => assert.strictEqual(verdict(validate, text), 'valid'));
        }
    });

    test('uWS.json: a schema that refers to itself ends with the step limit', async () => {
        const branch = (name) => ({ allOf: [{ properties: { n: { $ref: '#/$defs/a' } } }, { type: 'object', required: [name] }] });
        const items = { items: { $ref: '#/$defs/a' } };
        for (const [anyOf, text] of [
            [[branch('x'), branch('y'), { required: ['never'] }], '{"n":'.repeat(40) + `{${Array.from({ length: 2000 }, (_, i) => `"k${i}":1`).join()}}` + '}'.repeat(40)],
            [[branch('x'), branch('y'), { const: 'y' }], '{"n":'.repeat(40) + `"${'\\n'.repeat(50000)}"` + '}'.repeat(40)],
            [[{ ...items, minItems: 2 }, items], '['.repeat(250) + ']'.repeat(250)]
        ]) {
            const validate = compile({ $defs: { a: { anyOf } }, $ref: '#/$defs/a' });
            await quick(text.slice(0, 5), 3000, () => assert.strictEqual(verdict(validate, text), 'maxSteps'));
        }
    });

    test('uWS.json: a long value is compared with many constants at once', async () => {
        const list = (constant) => ({ enum: Array.from({ length: 2000 }, (_, i) => constant(i)) });
        const wide = `{${Array.from({ length: 20000 }, (_, i) => `"k${i}":1`).join()}}`;
        for (const [what, schema, text] of [
            ['a number', list((i) => i), '1'.repeat(MB)],
            ['a string', list((i) => 's' + i), `"\\n${'x'.repeat(MB)}"`],
            ['an object', list((i) => ({ a: 1, b: i })), wide],
            ['a value with space after it', list((i) => i), `[1${' '.repeat(MB)}]`],
            ['keys', { propertyNames: list((i) => 's' + i) }, `{"\\n${'x'.repeat(MB)}":1}`]
        ]) {
            const validate = compile(what.endsWith('it') ? { items: schema } : schema);
            await quick(what, 300, () => validate(text));
        }
    });

    test('uWS.json: get() can be called while it reads its pointers', async () => {
        const text = JSON.stringify({ a: 1, b: [2, 3], pad: 'x'.repeat(2000) });
        const pointers = ['/a', '/b/0', '/b/1', '/pad'];
        for (const index of [0, 1, 3]) {
            const list = [...pointers];
            Object.defineProperty(list, index, { get: () => (get(text, []), get(text, ['/pad', '/b/1/2/3/4']), pointers[index]) });
            assert.deepStrictEqual(get(text, list), [1, 2, 3, 'x'.repeat(2000)]);
        }
    });

    test('uWS.json: a chain of references is refused when it is too long', async () => {
        const $defs = { a0: { type: 'number' } };
        for (let i = 1; i <= 2000; i++) $defs['a' + i] = { $ref: '#/$defs/a' + (i - 1) };
        assert.throws(() => compile({ $defs, $ref: '#/$defs/a2000' }), /nested too deep/);
    });

    test('uWS.json: an error has the text of a key with half of a surrogate pair', async () => {
        const validate = compile({ additionalProperties: false });
        validate('{"\\ud800":1}');
        assert.strictEqual(validate.errors[0].instancePath + validate.errors[0].params.additionalProperty, '\ud800');
    });
}

/* ---- run them ---- */

/* what would have ended the process */
let uncaught = null;
process.on('uncaughtException', (error) => { uncaught ??= error; });
process.on('unhandledRejection', (error) => { uncaught ??= error; });

/* the applications print the errors they answer with a page */
const { error: print } = console;
console.error = () => {};

(async () => {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const { name, run, known } of cases) {
        if (!name.includes(options.only)) continue;
        if (known !== undefined && !options.known) {
            console.log(`known, skipped: ${name} (${known})`);
            skipped++;
            continue;
        }
        uncaught = null;
        let timer;
        const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`no end after ${CASE_TIMEOUT_MS} ms`)), CASE_TIMEOUT_MS); });
        try {
            await Promise.race([run(), timeout]);
            await sleep(0);
            if (uncaught !== null) throw new Error(`uncaught: ${uncaught.stack}`);
            passed++;
        } catch (error) {
            failed++;
            print(`FAILED ${name}: ${error.message}`);
        }
        clearTimeout(timer);
        for (const server of servers.splice(0)) {
            server.closeAllConnections();
            server.close();
        }
    }
    console.log(`security of ${original ? 'express' : 'this package'} on ${isBun ? 'bun ' + Bun.version : 'node ' + process.version}: ${passed} passed, ${failed} failed, ${skipped} known and skipped`);
    process.exit(failed ? 1 : 0);
})();
