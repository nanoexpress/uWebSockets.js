/* The server closes with WebSockets of ws open: they go on, and 'close' comes after the last of them */
const express = require('express');
const { WebSocketServer, urlOf, connect } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    const wss = new WebSocketServer({ server });
    const sockets = [];
    wss.on('connection', (ws) => {
        sockets.push(ws);
        ws.on('message', (data) => ws.send(`echo of ${data}`));
    });
    const count = () => new Promise((resolve) => server.getConnections((err, connections) => resolve(connections)));
    const clients = [];
    for (let i = 0; i < 3; i++) {
        clients.push(connect(urlOf(t)));
        await clients[i].opened;
    }
    t.record('connections', await count());

    const closed = [];
    server.on('close', () => closed.push(`the server, with ${wss.clients.size} client, listening: ${server.listening}`));
    wss.on('close', () => closed.push('the WebSocketServer'));
    server.closeIdleConnections();
    server.closeAllConnections();
    server.close();
    /* which ends no WebSocket either */
    wss.close();
    await t.sleep(50);
    for (const client of clients) {
        client.send('still there');
        t.record('a message', await client.next());
    }
    t.record('another one', typeof await connect(urlOf(t)).opened);
    t.record('three are open', { closed: closed.length, connections: await count() });

    /* one is closed by each side, and one not at all */
    clients[0].close(1000, 'by the client');
    t.record('the first', await clients[0].closed);
    sockets[1].close(1001, 'by the server');
    t.record('the second', await clients[1].closed);
    await t.sleep(50);
    t.record('one is open', { closed: closed.length, connections: await count() });
    sockets[2].terminate();
    t.record('the third', await clients[2].closed);
    await t.sleep(50);
    t.record('none is open', { closed, connections: await count() });
};
