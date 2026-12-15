/* Upgraded connections count towards maxConnections as long as they are open */
const express = require('express');
const { ANSWER, HEADERS } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    const sockets = [];
    server.on('upgrade', (req, socket) => {
        sockets.push(socket);
        socket.write(ANSWER);
    });
    server.maxConnections = 2;

    const upgraded = [t.connect(), t.connect()];
    for (const client of upgraded) {
        client.send({ path: '/', headers: HEADERS });
        await client.response();
    }
    const refused = t.connect();
    t.record('a third connection is closed', await refused.closed(500));
    upgraded[0].write('still open');
    sockets[0].once('data', (data) => t.record('the first', String(data)));
    await t.waitFor('the first');

    /* one leaves, and there is room for one */
    sockets[1].destroy();
    await upgraded[1].closed();
    await t.sleep(20);
    const client = t.connect();
    client.send({ path: '/' });
    await client.response();
    t.record('and the next again', await t.connect().closed(500));
};
