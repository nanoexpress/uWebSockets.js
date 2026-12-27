/* server.close() and closeAllConnections() leave upgraded connections alone; 'close' waits for them */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    const sockets = [];
    server.on('upgrade', (req, socket) => {
        sockets.push(socket);
        socket.on('data', (data) => socket.write(`echo:${data}`));
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
    });
    const count = () => new Promise((resolve) => server.getConnections((err, connections) => resolve(connections)));
    const clients = [t.connect(), t.connect()];
    for (const c of clients) {
        await c.send({ path: '/', headers: { Connection: 'Upgrade', Upgrade: 'x' } });
        await c.response();
    }
    t.record('connections', await count());

    server.closeAllConnections();
    server.closeIdleConnections();
    clients[0].write('one');
    await clients[0].until('echo:one');
    await t.request({ path: '/' });

    let closed = false;
    server.on('close', () => {
        closed = true;
        t.record('close event', { listening: server.listening, open: sockets.filter((socket) => !socket.destroyed).length });
    });
    server.close((err) => t.record('close callback', err ?? null));
    await t.sleep(100);
    clients[0].write('two');
    await clients[0].until('echo:two');
    t.record('while they are open', { closed, listening: server.listening, connections: await count() });
    sockets[0].end();
    clients[0].end();
    await clients[0].closed();
    await t.sleep(50);
    t.record('one is left', { closed, connections: await count() });
    clients[1].abort();
    await t.waitFor('close event');
    t.record('none is left', await count());
};
