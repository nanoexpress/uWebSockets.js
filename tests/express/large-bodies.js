/* A body of a megabyte or more from end() and res.send(), to clients that take it at once, slowly, not at all, and to
 * ones that leave: what arrives, and when the response says it has finished. Buffers of 128 kB and more are sent from
 * where they are (writeKept() in src/express/http.js), so here they are changed and their connections ended while they
 * are on their way. Compared with Express on node:http by tests/express/compat and, for the events, by hand.
 * Run on Node or Bun, after the build copied src to dist: node large-bodies.js */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const tls = require('tls');
const express = require('../../dist/index.js');

const isBun = process.versions.bun !== undefined;
const host = '127.0.0.1';
const keys = { key_file_name: path.join(__dirname, '..', 'tls', 'a.test-key.pem'), cert_file_name: path.join(__dirname, '..', 'tls', 'a.test.pem') };
const MB = 1024 * 1024;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const md5 = (data) => crypto.createHash('md5').update(data).digest('hex');

async function until(condition, what) {
    for (let i = 0; i < 2000; i++) {
        if (condition()) return;
        await wait(5);
    }
    throw new Error('waited in vain for ' + what);
}

/* Bytes that are nowhere the same, so that a part sent twice, left out or out of order shows */
function bytes(length) {
    const body = Buffer.alloc(length);
    for (let i = 0; i + 4 <= length; i += 4) body.writeUInt32LE(i, i);
    return body;
}

/* What the requests of a test have seen of their response, in order */
let seen;

async function listening(define, secure) {
    const app = express();
    app.use((req, res, next) => {
        const mine = seen;
        for (const name of ['prefinish', 'finish', 'close', 'timeout']) {
            if (name !== 'timeout' || req.get('x-listens')) res.on(name, () => mine.push(name));
        }
        next();
    });
    define(app);
    const server = secure ? app.listen(express.SSLApp(keys), 0, host) : app.listen(0, host);
    await new Promise((resolve) => server.once('listening', resolve));
    return server;
}

/* A client that reads only when told: what it got, split into responses by their Content-Length */
function connect(server, secure) {
    const port = server.address().port;
    const socket = secure ? tls.connect({ port, host, rejectUnauthorized: false }) : net.connect(port, host);
    const client = { socket, closed: false, parts: [], size: 0, send: (text) => socket.write(text.replace(/\n/g, '\r\n') + '\r\n\r\n') };
    socket.on('error', () => {});
    socket.on('close', () => { client.closed = true; });
    client.read = () => {
        socket.on('data', (part) => {
            client.parts.push(part);
            client.size += part.length;
        });
        socket.resume();
    };
    client.responses = () => {
        const all = Buffer.concat(client.parts);
        const list = [];
        for (let at = 0; at < all.length;) {
            const end = all.indexOf('\r\n\r\n', at);
            if (end === -1) break;
            const head = all.toString('latin1', at, end);
            const length = Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1] ?? 0);
            list.push({ head, length, body: all.subarray(end + 4, end + 4 + length) });
            at = end + 4 + length;
        }
        return list;
    };
    socket.pause();
    return client;
}

const tests = {
    /* every way to send one, over both, to a client that begins to read late */
    async 'arrives whole'(secure) {
        const body = bytes(5 * MB + 1234);
        const sum = md5(body);
        const ways = {
            end: (req, res) => res.end(body),
            send: (req, res) => res.send(body),
            type: (req, res) => res.status(201).type('png').send(body),
            array: (req, res) => res.end(new Uint8Array(body)),
            later: (req, res) => setTimeout(() => res.send(body), 2),
            writeHead: (req, res) => { res.writeHead(200, { 'X-A': 'b' }); res.end(body); },
            length: (req, res) => { res.set('Content-Length', String(body.length)); res.end(body); },
            string: (req, res) => res.send(body.toString('latin1')),
            json: (req, res) => res.json(body.toString('latin1')),
            parts: (req, res) => { res.set('Content-Length', String(body.length)); res.write(body.subarray(0, 2 * MB)); res.end(body.subarray(2 * MB)); },
        };
        /* what comes in parts has no Content-Length under Bun, see docs/index.d.ts */
        if (isBun) delete ways.parts;
        const sums = { string: md5(body.toString('latin1')), json: md5(JSON.stringify(body.toString('latin1'))) };
        const server = await listening((app) => {
            for (const name of Object.keys(ways)) app.get('/' + name, ways[name]);
            app.get('/next', (req, res) => res.send('next'));
        }, secure);
        for (const name of Object.keys(ways)) {
            for (const late of [false, true]) {
                seen = [];
                const client = connect(server, secure);
                client.send(`GET /${name} HTTP/1.1\nHost: a`);
                /* Bun answers no request that comes before the answer to the last */
                if (!isBun) client.send('GET /next HTTP/1.1\nHost: a');
                if (late) await wait(60);
                client.read();
                if (isBun) {
                    await until(() => client.responses()[0]?.body.length === client.responses()[0]?.length && client.size !== 0, name);
                    client.send('GET /next HTTP/1.1\nHost: a');
                }
                await until(() => client.responses()[1]?.body.toString() === 'next', name);
                const [first] = client.responses();
                assert.strictEqual(md5(first.body), sums[name] ?? sum, name);
                assert.strictEqual(first.length, first.body.length);
                await until(() => seen.length >= 6, 'the events of ' + name);
                assert.deepStrictEqual(seen.slice(0, 3), ['prefinish', 'finish', 'close'], name);
                client.socket.destroy();
            }
        }
        server.close();
    },

    /* 'finish' is the sign that the bytes are no longer needed: until then they are read from where they are */
    async 'has finished when the bytes are gone'() {
        const body = bytes(24 * MB);
        const sum = md5(body);
        let response;
        const server = await listening((app) => app.get('/', (req, res) => {
            response = res;
            res.on('finish', () => body.fill(0));
            res.send(body);
            assert.ok(res.writableEnded && res.headersSent);
            assert.strictEqual(res.writableLength, 0);
            assert.strictEqual(res.writableNeedDrain, false);
        }));
        seen = [];
        const client = connect(server);
        client.send('GET / HTTP/1.1\nHost: a');
        if (!isBun) {
            await until(() => seen.length !== 0, 'the request');
            await wait(60);
            assert.deepStrictEqual(seen, ['prefinish']);
            assert.ok(!response.writableFinished && !response.destroyed);
        }
        client.read();
        await until(() => client.responses()[0]?.body.length === body.length, 'the body');
        if (!isBun) assert.strictEqual(md5(client.responses()[0].body), sum);
        await until(() => seen.length === 3, 'the events');
        assert.ok(response.writableFinished);
        client.socket.destroy();
        server.close();
    },

    async 'is given up when the client leaves'() {
        const body = bytes(24 * MB);
        const ways = {
            end: (res, done) => res.end(body, done),
            parts: (res, done) => { res.set('Content-Length', String(2 * body.length)); res.write(body); res.end(body, done); },
        };
        const server = await listening((app) => app.get('/:way', (req, res) => {
            const mine = seen;
            ways[req.params.way](res, (err) => mine.push(err ? `callback ${err.code} ${err.message}` : 'callback'));
        }));
        for (const way of ['end', 'parts']) {
            for (const leave of ['destroy', 'resetAndDestroy']) {
                seen = [];
                const client = connect(server);
                client.send(`GET /${way} HTTP/1.1\nHost: a`);
                await until(() => seen.length !== 0, 'the request');
                await wait(30);
                client.socket[leave]();
                await until(() => seen.includes('close'), 'close');
                assert.deepStrictEqual(seen, ['prefinish', 'callback ECANCELED write ECANCELED', 'close'], way);
            }
        }
        /* and the server has nothing left of them */
        await new Promise((resolve) => server.close(resolve));
    },

    /* with end() in more than one piece itself, after a write() that waited */
    async 'finishes after parts that wait'() {
        const first = bytes(8 * MB);
        const second = bytes(30 * MB);
        const server = await listening((app) => app.get('/', (req, res) => {
            const mine = seen;
            res.set('Content-Length', String(first.length + second.length));
            res.write(first);
            res.end(second, () => mine.push('callback'));
        }));
        seen = [];
        const client = connect(server);
        client.send('GET / HTTP/1.1\nHost: a');
        await wait(50);
        client.read();
        await until(() => seen.includes('close'), 'the events');
        assert.deepStrictEqual(seen, ['prefinish', 'finish', 'callback', 'close']);
        await until(() => client.responses()[0].body.length === first.length + second.length, 'the body');
        assert.strictEqual(md5(client.responses()[0].body), md5(Buffer.concat([first, second])));
        client.socket.destroy();
        server.close();
    },

    /* Parts of a declared length that are written faster than the client takes them, and an end() that comes only after
     * 'drain', as that of a stream that is piped comes: the body is out by then, and under Bun src/bun.js has ended the
     * response, which the end has to find so. With a request body that the application lets wait, too */
    async 'is ended after its last part has drained'(secure) {
        const body = bytes(24 * MB);
        const server = await listening((app) => app.all('/', (req, res) => {
            const mine = seen;
            if (req.method === 'POST') req.pause();
            res.set('Content-Length', String(body.length));
            let ok = true;
            for (let at = 0; at < body.length; at += MB) ok = res.write(body.subarray(at, at + MB));
            mine.push(`the last write() ${ok}`);
            res.once('drain', () => setTimeout(() => {
                mine.push('drain');
                res.end();
            }, 20));
        }), secure);
        for (const method of ['GET', 'POST']) {
            seen = [];
            let request;
            const got = await new Promise((resolve, reject) => {
                const headers = method === 'POST' ? { 'Content-Length': 4 * MB } : {};
                request = (secure ? https : http).request({ port: server.address().port, host, method, headers, rejectUnauthorized: false }, (response) => {
                    const parts = [];
                    response.on('data', (part) => parts.push(part)).on('end', () => resolve(Buffer.concat(parts))).on('error', reject);
                    /* nothing at first, so that the last part waits */
                    response.pause();
                    setTimeout(() => response.resume(), 60);
                });
                request.on('error', reject);
                /* half of its body: the request is not whole when the response ends */
                if (method === 'POST') request.write(Buffer.alloc(2 * MB));
                else request.end();
            });
            assert.strictEqual(md5(got), md5(body), method);
            await until(() => seen.includes('close'), 'the events of ' + method);
            assert.deepStrictEqual(seen, ['the last write() false', 'drain', 'prefinish', 'finish', 'close'], method);
            request.destroy();
        }
        server.close();
    },

    async 'goes out before the connection closes'(secure) {
        const body = bytes(12 * MB);
        const ways = {
            header: (req, res) => { res.set('Connection', 'close'); res.send(body); },
            asked: (req, res) => res.send(body),
            socketEnd: (req, res) => { res.send(body); res.socket.end(); },
            socketEndLater: (req, res) => { const { socket } = res; res.send(body); setTimeout(() => socket.end(), 30); },
        };
        const server = await listening((app) => { for (const name of Object.keys(ways)) app.get('/' + name, ways[name]); }, secure);
        for (const name of Object.keys(ways)) {
            seen = [];
            const client = connect(server, secure);
            client.send(`GET /${name} HTTP/1.1\nHost: a${name === 'asked' ? '\nConnection: close' : ''}`);
            await wait(80);
            client.read();
            await until(() => client.closed, 'the end of ' + name);
            assert.strictEqual(md5(client.responses()[0].body), md5(body), name);
        }
        server.close();
    },

    async 'is timed while it waits'() {
        const body = bytes(48 * MB);
        const server = await listening((app) => app.get('/', (req, res) => res.send(body)));
        server.timeout = 400;
        /* nothing is taken: told, or closed when no one listens */
        for (const listens of [false, true]) {
            seen = [];
            const client = connect(server);
            client.send(`GET / HTTP/1.1\nHost: a${listens ? '\nX-Listens: yes' : ''}`);
            await until(() => seen.length === 2, 'the timeout');
            assert.deepStrictEqual(seen, ['prefinish', listens ? 'timeout' : 'close']);
            client.socket.destroy();
            await until(() => seen.includes('close'), 'close');
        }
        /* a part now and then, which takes longer than the timeout in all */
        server.timeout = 1000;
        seen = [];
        const client = connect(server);
        const began = Date.now();
        let size = 0;
        client.send('GET / HTTP/1.1\nHost: a');
        client.socket.on('data', (part) => {
            size += part.length;
            client.socket.pause();
            setTimeout(() => client.socket.resume(), Date.now() - began < 2000 ? 5 : 0);
        });
        client.socket.resume();
        await until(() => seen.length === 3, 'the events');
        assert.deepStrictEqual(seen, ['prefinish', 'finish', 'close']);
        assert.ok(Date.now() - began > 1500);
        await until(() => size > body.length, 'the body');
        client.socket.destroy();
        server.close();
    },

    /* what has no body, a tag that matches, and the two sides of the limit */
    async 'has the head of a small one'() {
        const sizes = [128 * 1024 - 1, 128 * 1024, 128 * 1024 + 1];
        const server = await listening((app) => {
            app.get('/:size', (req, res) => res.send(bytes(Number(req.params.size))));
            app.get('/:size/coded', (req, res) => res.set('Transfer-Encoding', 'chunked').send(bytes(Number(req.params.size))));
            app.get('/:size/status/:code', (req, res) => res.status(Number(req.params.code)).end(bytes(Number(req.params.size))));
        });
        const heads = {};
        for (const size of sizes) {
            for (const [method, target, fields] of [['GET', '', ''], ['HEAD', '', ''], ['GET', '/coded', ''], ['GET', '/status/204', ''], ['GET', '/status/404', ''], ['GET', '', 'tag']]) {
                seen = [];
                const client = connect(server);
                const tag = heads['GET' + size]?.match(/etag: (.*)/i)?.[1];
                client.send(`${method} /${size}${target} HTTP/1.1\nHost: a\nConnection: close${fields ? `\nIf-None-Match: ${tag}` : ''}`);
                client.read();
                await until(() => client.closed, 'the answer');
                const all = Buffer.concat(client.parts);
                const end = all.indexOf('\r\n\r\n');
                const head = all.toString('latin1', 0, end);
                const name = method + target + fields;
                heads[name + size] = head;
                const body = all.subarray(end + 4);
                const bodiless = method === 'HEAD' || target === '/status/204' || fields === 'tag';
                if (target === '/coded') assert.ok(body.length > size && body.toString('latin1', body.length - 5) === '0\r\n\r\n');
                else assert.strictEqual(body.length, bodiless ? 0 : size, name);
                if (target === '' && !bodiless) assert.strictEqual(md5(body), md5(bytes(size)));
                if (fields === 'tag') assert.match(head, /^HTTP\/1.1 304 /);
                /* the same fields in the same order, whatever the size */
                const plain = (text) => text.replace(/(etag|date): .*/gi, '$1').replace(/13107\d|1ffff|2000\d/g, 'size');
                assert.strictEqual(plain(head), plain(heads[name + sizes[0]]), name);
            }
        }
        const { createHash } = crypto;
        for (const size of sizes) {
            const tag = `W/"${size.toString(16)}-${createHash('sha1').update(bytes(size)).digest('base64').slice(0, 27)}"`;
            assert.ok(heads['GET' + size].includes(tag) && heads['HEAD' + size].includes(tag));
        }
        server.close();
    },
};

/* Where Bun differs: src/bun.js takes all of a body at once, and tells of no client that takes none of it */
const ofNode = ['is given up when the client leaves', 'is timed while it waits', 'finishes after parts that wait', 'goes out before the connection closes'];

(async () => {
    assert.ok(fs.existsSync(keys.key_file_name));
    for (const name of Object.keys(tests)) {
        if (isBun && ofNode.includes(name)) continue;
        for (const secure of tests[name].length === 1 ? [false, true] : [false]) {
            if (isBun && secure) continue;
            await tests[name](secure);
            console.log(`Test passed: a large body ${name}${secure ? ', over TLS' : ''}`);
        }
    }
    console.log('All tests of large bodies passed');
    process.exit(0);
})().catch((err) => {
    console.error('Test failed:', err, 'seen:', seen);
    process.exit(1);
});
