/* One socket for all requests of a connection, the one 'connection' gave before the first of them: what is kept on it, its bytes, its one 'close'. A logger that asks for the client only when a response has finished */
const express = require('express');
const https = require('https');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'test');
    const sockets = [];
    app.use((req, res, next) => {
        const { socket } = req;
        socket.requests = (socket.requests ?? 0) + 1;
        t.record(`${req.method} ${req.url}`, {
            connection: sockets.indexOf(socket), requests: socket.requests,
            same: res.socket === socket && req.connection === socket, response: socket._httpMessage === res,
            remotePort: typeof socket.remotePort, localPort: socket.localPort === server.address().port,
        });
        next();
    });
    app.get('/', (req, res) => res.send('ok'));
    app.get('/later', (req, res) => setTimeout(() => res.json({ requests: req.socket.requests }), 10));
    app.post('/echo', express.json(), (req, res) => res.json({ ...req.body, bytesRead: req.socket.bytesRead }));
    app.get('/fails', () => { throw new Error('nope'); });
    const server = await t.listen(app);
    const opening = server instanceof https.Server ? 'secureConnection' : 'connection';
    server.on(opening, (socket) => {
        const n = sockets.push(socket) - 1;
        t.record('opened', { n, requests: socket.requests, bytesRead: socket.bytesRead, destroyed: socket.destroyed, server: socket.server === server, response: socket._httpMessage });
        socket.on('close', (hadError) => t.record('closed', { n, hadError, requests: socket.requests, destroyed: socket.destroyed, response: socket._httpMessage }));
    });

    const clients = [];
    for (const [client, spec] of [
        [0, { path: '/' }],
        [1, { path: '/' }],
        [0, { path: '/later' }],
        [0, { method: 'POST', path: '/echo', headers: { 'Content-Type': 'application/json' }, body: '{"x":1}' }],
        [1, { method: 'POST', path: '/echo', headers: { 'Content-Type': 'application/json' }, body: '{"x":' }],
        [0, { path: '/missing' }],
        [0, { path: '/fails' }],
        [0, { method: 'HEAD', path: '/' }],
    ]) {
        clients[client] ??= t.connect();
        clients[client].send(spec);
        await clients[client].response();
    }
    t.record('between requests', sockets.map((socket) => [socket._httpMessage, socket.destroyed, socket.readable, socket.writable, socket.bytesRead]));
    clients[0].abort();
    await t.waitFor('closed');
    clients[1].abort();
    await t.waitFor('closed', { count: 2 });

    const logged = express();
    const asked = [];
    logged.use((req, res, next) => {
        res.on('finish', () => {
            asked.push(req.socket);
            t.record('finished', { ip: req.ip, sameAsBefore: req.socket === asked[asked.length - 2] });
        });
        next();
    });
    logged.get('/', (req, res) => res.send('ok'));
    logged.get('/later', (req, res) => setTimeout(() => res.send('ok'), 10));
    await t.listen(logged);
    const kept = t.connect();
    for (const [i, path] of ['/', '/later', '/'].entries()) {
        kept.send({ path });
        await kept.response();
        await t.waitFor('finished', { count: i + 1 });
    }
    await t.request({ path: '/' });
    await t.waitFor('finished', { count: 4 });
};
