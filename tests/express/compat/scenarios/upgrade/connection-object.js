/* The socket of 'upgrade' is the one 'connection' gave and the requests before it on that connection had: with what is kept on it, its listeners, its bytes and its timeout */
const express = require('express');
const https = require('https');
const net = require('net');
const { ANSWER, HEADERS } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    const sockets = [];
    app.get('/', (req, res) => {
        req.socket.requests = (req.socket.requests ?? 0) + 1;
        t.record('request', { connection: sockets.indexOf(req.socket), bytesRead: req.socket.bytesRead });
        res.send('ok');
    });
    const server = await t.listen(app);
    server.on(server instanceof https.Server ? 'secureConnection' : 'connection', (socket) => {
        const n = sockets.push(socket) - 1;
        t.record('opened', { n });
        socket.on('close', (hadError) => t.record('closed', { n, hadError, requests: socket.requests, destroyed: socket.destroyed }));
        if (n === 1) socket.setTimeout(100, () => t.record('timed out', n));
    });
    server.on('upgrade', (req, socket, head) => {
        t.record('upgrade', {
            connection: sockets.indexOf(socket), same: req.socket === socket, requests: socket.requests, head: String(head), bytesRead: socket.bytesRead,
            kind: socket instanceof net.Socket, writable: socket.writable, closeListeners: socket.listeners('close').length > 0, timeout: socket.timeout,
        });
        const before = socket.bytesWritten;
        socket.write(ANSWER);
        t.record('written', socket.bytesWritten - before);
        socket.on('data', (data) => {
            t.record('data', { text: String(data), bytesRead: socket.bytesRead });
            socket.end('bye');
        });
    });

    const after = t.connect();
    for (let i = 0; i < 2; i++) {
        after.send({ path: '/' });
        await after.response();
    }
    after.send({ path: '/', headers: HEADERS });
    await after.response();
    after.write('hello');
    await after.until('bye');
    after.end();
    await t.waitFor('closed');

    const first = t.connect();
    first.send({ path: '/', headers: HEADERS });
    await first.response();
    await t.waitFor('timed out');
    first.abort();
    await t.waitFor('closed', { count: 2 });
};
