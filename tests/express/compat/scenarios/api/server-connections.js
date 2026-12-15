/* 'connection' of the server: before the request, with a socket whose 'close' comes once the client is gone; a listener that ends those in flight, one that refuses; two requests on one connection */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const open = new Set();
    let refuse = false;
    app.get('/', (req, res) => {
        t.record('request', { open: open.size, answerOfSocket: req.socket._httpMessage === res });
        res.send('ok');
    });
    app.get('/waits', () => t.record('waits', { open: open.size }));
    const server = await t.listen(app);
    const connected = (socket) => {
        if (refuse) {
            socket.destroy();
            return;
        }
        open.add(socket);
        t.record('opened', { remoteAddress: socket.remoteAddress, destroyed: socket.destroyed });
        socket.on('close', (hadError) => {
            open.delete(socket);
            t.record('closed', { hadError, destroyed: socket.destroyed, writable: socket.writable });
        });
    };
    server.on('connection', connected);

    await t.request({ path: '/' });
    await t.waitFor('closed');
    const waiting = t.connect();
    waiting.send({ path: '/waits' });
    await t.waitFor('waits');
    for (const socket of open) socket.destroy();
    await waiting.closed(500);
    await t.waitFor('closed', { count: 2 });
    refuse = true;
    const refused = t.connect();
    refused.send({ path: '/' });
    await refused.closed(500);
    server.off('connection', connected);
    await t.request({ path: '/' });
    t.record('open at the end', open.size);

    let connections = 0;
    server.on('connection', () => connections++);
    const kept = t.connect();
    for (let i = 0; i < 2; i++) {
        kept.send({ path: '/' });
        await kept.response();
    }
    t.record("'connection' events of two requests on one", connections);
};
