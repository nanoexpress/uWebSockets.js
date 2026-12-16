/* The server's 'upgrade' event over TLS: the same cases with the same client on https.createServer(options, app) of an
 * Express application and on app.listen(SSLApp(options)) of this package, and both logs compared. compat/scenarios/upgrade
 * has more, for TCP and TLS.
 * Run with each Node, after the build copied src to dist: node upgrade-tls.js */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const tls = require('tls');
const { Duplex } = require('stream');
const expressWs = require('express-ws');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { Server } = require('socket.io');
const { io } = require('socket.io-client');
const { createsServer } = require('./compat/lib/create-server.js');
const target = require('../../dist/index.js');
const { ANSWER, event, connect, bytes, WebSocketServer } = require('./compat/lib/upgrade.js');

const misc = path.join(__dirname, '..', '..', 'uWebSockets', 'misc');
const fixture = (name) => path.join(__dirname, '..', 'tls', `${name}.pem`);
const certificate = { key: path.join(misc, 'key.pem'), cert: path.join(misc, 'cert.pem') };
const host = '127.0.0.1';
const REQUEST = 'GET /chat?room=1 HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n';
/* more than the system holds of a connection */
const LARGE = bytes(24 << 20);

/* With a ca the certificate of the client is asked for */
const createServer = (app, { key, cert, ca } = certificate) => https.createServer({
    key: fs.readFileSync(key),
    cert: fs.readFileSync(cert),
    ...(ca && { ca: fs.readFileSync(ca), requestCert: true, rejectUnauthorized: false }),
}, app).listen(0, host);
const listen = (app, { key, cert, ca } = certificate) => app.listen(target.SSLApp({ key_file_name: key, cert_file_name: cert, ca_file_name: ca }), 0, host);
const sides = [
    { express: require('express'), listen: createServer },
    { express: target, listen: createsServer ? createServer : listen },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (data) => ({ length: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });

/* The next bytes of a stream, as many as asked for */
async function read(stream, length) {
    let text = '';
    while (text.length < length) {
        const data = stream.read(Math.min(length - text.length, stream.readableLength));
        if (data === null) await event(stream, 'readable');
        else text += data;
    }
    return text;
}

/* All that comes of a stream until it ends */
async function readAll(stream) {
    const chunks = [];
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) chunks.push(chunk);
    return digest(Buffer.concat(chunks));
}

/* An upgraded connection: both its ends, what the listener was given, and what it sees happen from then on */
async function open(server, { behind = '', answer = true, identity = {} } = {}) {
    const given = event(server, 'upgrade');
    const tcp = net.connect({ port: server.address().port, host, allowHalfOpen: true });
    const client = tls.connect({ socket: tcp, rejectUnauthorized: false, ...identity });
    client.on('error', () => {});
    client.write(REQUEST + behind);
    const [req, socket, head] = await given;
    const seen = [];
    for (const name of ['end', 'finish', 'timeout', 'close']) socket.on(name, (...args) => seen.push([name, ...args]));
    socket.on('error', (err) => seen.push(['error', err.code ?? err.message]));
    if (answer) {
        socket.write(ANSWER);
        await read(client, ANSWER.length);
    }
    return { tcp, client, req, socket, head, seen };
}

const cases = {
    async 'what a listener is given'({ server, log }) {
        const { client, req, socket, head } = await open(server, { behind: 'early', answer: false });
        log({ head: String(head), method: req.method, url: req.url, upgrade: req.upgrade, own: req.socket === socket, server: socket.server === server });
        log([tls.TLSSocket, net.Socket, Duplex].map((type) => socket instanceof type));
        log(Object.fromEntries(['encrypted', 'authorized', 'allowHalfOpen', 'readyState', 'readable', 'writable', 'connecting', 'pending', 'remoteAddress',
            'remoteFamily', 'localAddress', 'localFamily', 'writableHighWaterMark', 'bytesWritten'].map((name) => [name, socket[name]])));
        log([socket.localPort === server.address().port, socket.remotePort === client.localPort]);
        client.destroy();
    },

    async 'the certificate of the client'({ express, listen, log }) {
        const server = listen(express(), { key: fixture('a.test-key'), cert: fixture('a.test'), ca: fixture('ca') });
        await event(server, 'listening');
        for (const identity of [{ key: fs.readFileSync(fixture('client-key')), cert: fs.readFileSync(fixture('client')) }, {}]) {
            const { client, socket } = await open(server, { identity });
            const { subject, issuer, fingerprint256 } = socket.getPeerCertificate();
            log(socket.authorized, subject, issuer, fingerprint256);
            client.destroy();
            await event(socket, 'close');
        }
        server.close();
    },

    async 'bytes both ways, none of them read as HTTP'({ server, log }) {
        const { client, socket, head } = await open(server, { behind: REQUEST });
        log(String(head) === REQUEST);
        socket.pipe(socket);
        for (const text of ['hello', REQUEST, 'x']) {
            client.write(text);
            log(await read(client, text.length));
        }
        const data = bytes(300000);
        for (let i = 0; i < data.length; i += 1 + (i % 20000)) client.write(data.subarray(i, i + 1 + (i % 20000)));
        log(digest(Buffer.from(await read(client, data.length))));
        client.destroy();
        await event(socket, 'close');
    },

    async 'the client ends first'({ server, log }) {
        const { client, socket, seen } = await open(server);
        socket.on('data', (data) => seen.push(String(data)));
        client.end('last words');
        await event(socket, 'close');
        log(seen, await readAll(client));
    },

    async 'a client that ends right behind its request, in one read'({ server, port, log }) {
        for (const behind of ['', 'last words']) {
            const given = event(server, 'upgrade');
            const client = tls.connect({ port, host, rejectUnauthorized: false });
            await event(client, 'secureConnect');
            client.end(REQUEST + behind);
            const [, socket, head] = await given;
            const seen = [];
            for (const name of ['end', 'finish', 'error', 'close']) socket.on(name, () => seen.push(name));
            const closed = event(socket, 'close');
            socket.resume().on('end', () => socket.end('answer'));
            log(String(head), await read(client, 6));
            client.resume();
            await closed;
            log(seen);
        }
    },

    async 'the server ends first'({ server, log }) {
        const { client, socket, seen } = await open(server);
        socket.on('data', (data) => seen.push(String(data)));
        socket.end('bye');
        log(await read(client, 3));
        if (!client.readableEnded) {
            client.resume();
            await event(client, 'end');
        }
        client.write('late');
        await event(socket, 'data');
        client.end();
        await event(socket, 'close');
        log(seen);
    },

    async 'much data before the end, each way'({ server, log }) {
        const up = await open(server);
        const received = readAll(up.socket);
        up.client.end(LARGE);
        log(await received);
        const down = await open(server);
        down.socket.end(LARGE);
        log(await readAll(down.client));
        down.client.destroy();
    },

    async 'ended by destroy()'({ server, log }) {
        for (const err of [undefined, new Error('of the application')]) {
            const { client, socket, seen } = await open(server);
            const closed = event(socket, 'close');
            socket.destroy(err);
            await closed;
            client.resume();
            await event(client, 'end');
            socket.write('late', (late) => seen.push(['written late', late.code]));
            await sleep(10);
            log(seen, [socket.readyState, socket.destroyed]);
        }
    },

    async 'ended by a client that vanishes'({ server, log }) {
        const idle = await open(server);
        idle.tcp.resetAndDestroy();
        await event(idle.socket, 'close');
        log(idle.seen);
        const busy = await open(server);
        busy.socket.write(LARGE, (err) => busy.seen.push(['written', err?.syscall]));
        await sleep(50);
        busy.tcp.resetAndDestroy();
        await event(busy.socket, 'close');
        log(busy.seen.map(([name]) => name));
    },

    async 'a client that reads late'({ server, log }) {
        const { client, socket } = await open(server);
        let sent = 0;
        const writeOn = () => {
            while (sent < LARGE.length) {
                const chunk = LARGE.subarray(sent, sent + 65536);
                sent += chunk.length;
                if (!socket.write(chunk)) {
                    socket.once('drain', writeOn);
                    return;
                }
            }
            socket.end();
        };
        writeOn();
        await sleep(200);
        log({ some: sent > 0, all: sent === LARGE.length, needDrain: socket.writableNeedDrain });
        log(await readAll(client));
        client.destroy();
    },

    async 'a server that reads late, and writes meanwhile'({ server, log }) {
        const { client, socket } = await open(server);
        socket.pause();
        client.end(LARGE);
        await sleep(200);
        log({ held: client.writableLength > 0, paused: socket.isPaused() });
        socket.write('while paused');
        log(await read(client, 12));
        log(await readAll(socket));
    },

    async 'timeouts'({ server, log }) {
        server.setTimeout(100);
        const { client, socket, seen } = await open(server);
        log(socket.timeout);
        await event(socket, 'timeout');
        socket.setTimeout(0);
        await sleep(150);
        log(seen, socket.destroyed);
        client.destroy();
    },

    async 'no answer, and nobody to answer'({ server, port, log }) {
        const silent = await open(server, { answer: false });
        silent.socket.resume();
        silent.client.end();
        await event(silent.socket, 'close');
        log(silent.seen);
        const client = tls.connect({ port, host, rejectUnauthorized: false });
        client.write(REQUEST.replace('/chat?room=1', '/'));
        log((await read(client, 15)));
        client.destroy();
    },

    async 'ws: sizes, with and without compression'({ server, url, log }) {
        const wss = new WebSocketServer({ server, perMessageDeflate: { threshold: 0 } });
        wss.on('connection', (ws) => ws.on('message', (data, binary) => ws.send(data, { binary })));
        for (const perMessageDeflate of [true, false]) {
            const ws = connect(url, { rejectUnauthorized: false, perMessageDeflate });
            log(await ws.opened, ws.extensions);
            for (const length of [0, 1, 125, 126, 16383, 16384, 65535, 65536, 1 << 20, 5 << 20]) {
                ws.send(bytes(length), { binary: true });
                ws.send(String(bytes(length)));
                log(length, await ws.next(), await ws.next());
            }
            ws.close(1000, 'done');
            log(await ws.closed);
        }
    },

    async 'ws: fragments, pings, close codes'({ server, url, log }) {
        const wss = new WebSocketServer({ server, maxPayload: 1000 });
        const seen = [];
        wss.on('connection', (ws) => {
            ws.on('message', (data) => (String(data) === 'close' ? ws.close(4002, 'as you wish') : ws.send(String(data))));
            ws.on('ping', (data) => seen.push(['ping', String(data)]));
            ws.on('error', (err) => seen.push(['error', err.code]));
            ws.on('close', (code, reason) => seen.push([code, String(reason)]));
        });
        const options = { rejectUnauthorized: false };
        const ws = connect(url, options);
        await ws.opened;
        ws.send('one ', { fin: false });
        ws.ping('between');
        ws.send('two', { fin: true });
        log(await ws.next());
        ws.send('close');
        log(await ws.closed);
        const large = connect(url, options);
        await large.opened;
        large.send(bytes(1001));
        log(await large.closed);
        const gone = connect(url, options);
        await gone.opened;
        gone._socket.write(Buffer.from([0x82, 0xfe, 0x10, 0x00, 1, 2]));
        gone.terminate();
        for (let i = 0; i < 100 && wss.clients.size; i++) await sleep(10);
        log(seen);
    },

    async 'ws: a client that reads slowly'({ server, url, log }) {
        const wss = new WebSocketServer({ server });
        const given = event(wss, 'connection');
        const client = connect(url, { rejectUnauthorized: false });
        await client.opened;
        const [ws] = await given;
        client.pause();
        for (let i = 0; i < 400; i++) ws.send(bytes(65536));
        await sleep(200);
        log(ws.bufferedAmount > 0);
        client.resume();
        const answers = new Set();
        for (let i = 0; i < 400; i++) answers.add(JSON.stringify(await client.next()));
        log([...answers], ws.bufferedAmount);
        client.close();
        await client.closed;
    },

    async 'ws without a server, many clients at once'({ server, url, log }) {
        const wss = new WebSocketServer({ noServer: true });
        server.on('upgrade', (req, socket, head) => {
            if (req.url === '/refused') socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            else wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', (data) => ws.send(`${req.url} ${data}`)));
        });
        const clients = Array.from({ length: 100 }, (_, i) => connect(`${url}/${i}`, { rejectUnauthorized: false }));
        const echoes = await Promise.all(clients.map(async (ws, i) => {
            await ws.opened;
            for (let n = 0; n < 20; n++) {
                ws.send(String(n));
                if ((await ws.next()) !== `/${i} ${n}`) return false;
            }
            return true;
        }));
        log(echoes.filter(Boolean).length, wss.clients.size);
        log(await connect(`${url}/refused`, { rejectUnauthorized: false }).opened);
        for (const ws of clients) ws.close();
        await Promise.all(clients.map((ws) => ws.closed));
        for (let i = 0; i < 100 && wss.clients.size; i++) await sleep(10);
        log(wss.clients.size, await new Promise((resolve) => server.getConnections((err, count) => resolve(count))));
    },

    async 'socket.io'({ server, url, log }) {
        const sockets = new Server(server);
        const left = [];
        sockets.on('connection', (socket) => {
            socket.on('add', (a, b, answer) => answer(a + b, socket.handshake.secure));
            socket.on('everyone', (text) => sockets.emit('news', text));
            socket.on('leave me', () => socket.disconnect(true));
            socket.on('disconnect', (reason) => left.push(reason));
        });
        const join = async (transports) => {
            const socket = io(url.replace('wss', 'https'), { transports, forceNew: true, reconnection: false, rejectUnauthorized: false });
            await event(socket, 'connect');
            return socket;
        };
        const both = await join(['polling', 'websocket']);
        if (both.io.engine.transport.name !== 'websocket') await event(both.io.engine, 'upgrade');
        const clients = [both, await join(['websocket']), await join(['polling'])];
        for (const socket of clients) {
            log(socket.io.engine.transport.name, await new Promise((resolve) => socket.emit('add', 2, 3, (...answer) => resolve(answer))));
        }
        const news = clients.map((socket) => event(socket, 'news'));
        clients[2].emit('everyone', 'hello');
        log(await Promise.all(news));
        const away = event(clients[1], 'disconnect');
        clients[1].emit('leave me');
        log((await away)[0]);
        clients[0].disconnect();
        clients[2].disconnect();
        for (let i = 0; i < 100 && left.length < 3; i++) await sleep(10);
        log(left.sort());
        const closed = event(server, 'close');
        sockets.close();
        await closed;
    },

    async 'express-ws'({ express, app, server, url, log }) {
        const { applyTo } = expressWs(app, server);
        const router = express.Router();
        applyTo(router);
        router.ws('/:id', (ws, req) => ws.on('message', (data) => ws.send(`${req.protocol} ${req.secure} ${req.params.id} ${data}`)));
        app.use('/room', router);
        const ws = connect(`${url}/room/7`, { rejectUnauthorized: false });
        await ws.opened;
        ws.send('hello');
        log(await ws.next());
        ws.close();
        log(await ws.closed);
    },

    async 'http-proxy-middleware'({ app, server, url, log }) {
        const upstream = http.createServer();
        new WebSocketServer({ server: upstream }).on('connection', (ws, req) => {
            ws.send(`${req.url} ${req.headers['x-forwarded-proto']} ${req.headers['x-forwarded-for']}`);
            ws.on('message', (data, binary) => ws.send(data, { binary }));
        });
        upstream.listen(0, host);
        await event(upstream, 'listening');
        const proxy = createProxyMiddleware({ target: `http://${host}:${upstream.address().port}`, ws: true, xfwd: true });
        app.use('/api', proxy);
        server.on('upgrade', proxy.upgrade);
        const ws = connect(`${url}/api/socket`, { rejectUnauthorized: false });
        log(await ws.opened, await ws.next());
        ws.send(bytes(2 << 20), { binary: true });
        log(await ws.next());
        ws.close(4000, 'bye');
        log(await ws.closed);
        upstream.close();
    },
};

/* The log of a case on one side */
async function run({ express, listen }, body) {
    const lines = [];
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = listen(app);
    await event(server, 'listening');
    const { port } = server.address();
    let timer;
    const late = new Promise((resolve, reject) => {
        timer = setTimeout(reject, 20000, new Error('not finished within 20 s'));
    });
    const work = body({ express, listen, app, server, port, url: `wss://${host}:${port}`, log: (...values) => lines.push(JSON.stringify(values)) });
    await Promise.race([work, late]).catch((err) => lines.push(`failed: ${err.stack}`));
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    return lines;
}

(async () => {
    let failures = 0;
    for (const [name, body] of Object.entries(cases)) {
        if (process.argv[2] !== undefined && !name.includes(process.argv[2])) continue;
        const [expected, actual] = [await run(sides[0], body), await run(sides[1], body)];
        try {
            assert.deepStrictEqual(actual, expected);
            assert(!expected.some((line) => line.startsWith('failed')), expected.join('\n'));
            console.log(`Test passed: ${name}`);
        } catch (err) {
            failures++;
            console.error(`Test failed: ${name}\n${err.message}`);
        }
    }
    console.log(failures ? `${failures} tests of 'upgrade' over TLS failed` : "All tests of 'upgrade' over TLS passed");
    process.exit(failures ? 1 : 0);
})();
