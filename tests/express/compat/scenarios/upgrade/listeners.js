/* What 'upgrade' listeners may do with the socket: destroy it, refuse in HTTP, never answer, throw, be several */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    const headers = { Connection: 'Upgrade', Upgrade: 'x' };

    server.once('upgrade', (req, socket) => {
        socket.on('close', (hadError) => t.record('destroyed', { hadError, destroyed: socket.destroyed, readyState: socket.readyState }));
        socket.destroy();
    });
    await t.request({ path: '/destroyed', headers });
    await t.waitFor('destroyed');

    server.once('upgrade', (req, socket) => socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 4\r\n\r\nnope'));
    const refused = t.connect();
    await refused.send({ path: '/refused', headers });
    await refused.response();
    await refused.closed();

    /* nobody reads, writes or ends it: it stays until the client goes, and 'end' says that it did */
    let silent;
    server.once('upgrade', (req, socket) => {
        silent = socket;
        socket.on('end', () => t.record('the client ended', { readyState: socket.readyState, destroyed: socket.destroyed }));
        socket.on('close', (hadError) => t.record('silent closed', hadError));
    });
    const waiting = t.connect();
    await waiting.send({ path: '/silent', headers });
    await waiting.response({ timeout: 200 });
    waiting.end();
    await t.waitFor('the client ended');
    silent.destroy();
    await t.waitFor('silent closed');
    await waiting.closed();

    server.once('upgrade', () => {
        throw new Error('from the listener');
    });
    const thrown = t.connect();
    await thrown.send({ path: '/thrown', headers });
    await thrown.response({ timeout: 200 });
    thrown.abort();

    const sockets = [];
    server.once('upgrade', (req, socket) => sockets.push(socket));
    server.once('upgrade', (req, socket) => {
        sockets.push(socket);
        t.record('two listeners, one socket', sockets[0] === sockets[1]);
        socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
    });
    await t.request({ path: '/two', headers });
    await t.request({ path: '/' });
};
