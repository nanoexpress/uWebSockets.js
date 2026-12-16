/* socket.io beside an application, in the two ways that are not new Server(app.listen()), which is in
 * compat/scenarios/upgrade/socket-io.js: its own support for uWebSockets.js, io.attachApp(uwsApp), on the app that the
 * application listens on, where it serves its transports through the raw API (app.any(), app.ws(), res.onData(),
 * res.cork()), with the WebSockets of uWS and without ws; and new Server(http.createServer(app)), as it documents its
 * start: engine.io takes the place of the application among the listeners of the server then, and uWS has the connections
 * that come after the first request of the application, so this is tried with and without one before all else.
 * Run with each engine, after the build copied src to dist: node socket-io.js, bun socket-io.js */
const express = require('../../dist/index.js');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { isTakenOver } = require('./compat/lib/create-server.js');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');

const key = path.join(__dirname, '..', '..', 'uWebSockets', 'misc', 'key.pem');
const cert = path.join(__dirname, '..', '..', 'uWebSockets', 'misc', 'cert.pem');
const host = '127.0.0.1';
let failures = 0;

function check(what, actual, expected) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failures++;
        console.error(`Test failed: ${what}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
    } else {
        console.log(`Test passed: ${what}`);
    }
}

/* The arguments of the next event of that name, or that it did not come */
function event(emitter, name) {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000, `no ${name}`);
        emitter.once(name, (...args) => {
            clearTimeout(timer);
            resolve(args);
        });
    });
}

function get(secure, port, pathname) {
    return new Promise((resolve) => {
        (secure ? https : http).get({ host, port, path: pathname, agent: false, rejectUnauthorized: false }, (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => { text += chunk; });
            response.on('end', () => resolve(`${response.statusCode} ${text}`));
        }).on('error', (err) => resolve(err.code));
    });
}

/* The server that io and app listen on, and what closes it */
const ways = {
    'io.attachApp(uwsApp)'(secure, io, app) {
        const uwsApp = secure ? express.SSLApp({ key_file_name: key, cert_file_name: cert }) : express.App();
        io.attachApp(uwsApp);
        const server = app.listen(uwsApp, 0, host);
        server.once('close', () => {
            io.close();
            uwsApp.close();
        });
        return { server, close: () => server.close() };
    },
    'http.createServer(app)'(secure, io, app) {
        const server = secure ? https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, app) : http.createServer(app);
        io.attach(server);
        return { server: server.listen(0, host), close: () => io.close() };
    },
    async 'http.createServer(app) that has served a page'(secure, io, app) {
        const { server, close } = ways['http.createServer(app)'](secure, io, app);
        await event(server, 'listening');
        await get(secure, server.address().port, '/');
        if (process.versions.bun === undefined) check(`uWS has its connections over ${secure ? 'TLS' : 'TCP'}`, isTakenOver(server), !secure);
        return { server, close };
    },
};

async function run(way, secure) {
    const name = `${way} over ${secure ? 'TLS' : 'TCP'}`;
    const io = new Server();
    const left = [];
    io.on('connection', (socket) => {
        socket.on('add', (a, b, answer) => answer(a + b));
        socket.on('bytes', (data, answer) => answer(Buffer.from(data).reverse()));
        socket.on('everyone', (text) => io.emit('news', text));
        socket.on('room', (answer) => {
            socket.join('room');
            answer();
        });
        socket.on('to the room', (text) => socket.to('room').emit('said', text));
        socket.on('send me away', () => socket.disconnect(true));
        socket.on('disconnect', (reason) => left.push(reason));
    });

    const app = express();
    app.get('/', (req, res) => res.send('page'));
    app.get('/count', (req, res) => res.json({ clients: io.engine.clientsCount }));
    const { server, close } = await ways[way](secure, io, app);
    if (!server.listening) await event(server, 'listening');
    const { port } = server.address();

    const open = async (transports) => {
        const socket = connect(`${secure ? 'https' : 'http'}://${host}:${port}`, { transports, forceNew: true, reconnection: false, rejectUnauthorized: false });
        const refused = event(socket, 'connect_error');
        await Promise.race([event(socket, 'connect'), refused]);
        return socket;
    };
    const both = await open(['polling', 'websocket']);
    if (both.io.engine.transport.name !== 'websocket') await event(both.io.engine, 'upgrade');
    const clients = [both, await open(['websocket']), await open(['polling'])];
    check(`${name}: the transports`, clients.map((socket) => [socket.connected, socket.io.engine.transport.name]), [[true, 'websocket'], [true, 'websocket'], [true, 'polling']]);

    const kinds = ['polling, upgraded', 'WebSocket only', 'polling only'];
    for (let i = 0; i < clients.length; i++) {
        const data = Buffer.alloc(200000, 'abc');
        check(`${name}: an event and its answer, ${kinds[i]}`, await clients[i].timeout(3000).emitWithAck('add', 2, 3).catch(String), 5);
        const answer = await clients[i].timeout(3000).emitWithAck('bytes', data).catch(String);
        check(`${name}: 200 kB and back, ${kinds[i]}`, Buffer.from(answer).equals(Buffer.from(data).reverse()), true);
        await clients[i].timeout(3000).emitWithAck('room').catch(String);
    }
    const news = clients.map((socket) => event(socket, 'news'));
    clients[2].emit('everyone', 'hello');
    check(`${name}: a broadcast`, await Promise.all(news), [['hello'], ['hello'], ['hello']]);
    const said = [event(clients[1], 'said'), event(clients[2], 'said')];
    clients[0].emit('to the room', 'hi');
    check(`${name}: a room`, await Promise.all(said), [['hi'], ['hi']]);
    check(`${name}: the routes of the application`, [await get(secure, port, '/'), await get(secure, port, '/count'), (await get(secure, port, '/nothing')).slice(0, 3)], ['200 page', '200 {"clients":3}', '404']);

    const away = event(clients[1], 'disconnect');
    clients[1].emit('send me away');
    check(`${name}: disconnected by the server`, (await away)[0], 'io server disconnect');
    clients[0].disconnect();
    clients[2].disconnect();
    /* the connection of a client closes after its 'disconnect' */
    for (let i = 0; i < 100 && (left.length < 3 || io.engine.clientsCount > 0); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    check(`${name}: what the server saw of it`, left.sort(), ['client namespace disconnect', 'client namespace disconnect', 'server namespace disconnect']);
    check(`${name}: nobody is left`, await get(secure, port, '/count'), '200 {"clients":0}');

    const closed = event(server, 'close');
    close();
    check(`${name}: closed`, await closed, []);
}

setTimeout(() => {
    console.error('Test failed: socket-io.js did not finish');
    process.exit(1);
}, 40000).unref();

(async () => {
    for (const way of Object.keys(ways)) for (const secure of [false, true]) await run(way, secure);
    console.log(failures ? `${failures} socket.io tests failed` : 'All socket.io tests passed');
    process.exit(failures ? 1 : 0);
})();
