/* What ends a server by its connections, as stoppable and http-terminator do, gets the upgraded ones from the server too,
 * each to end by itself: one that is destroyed, or what is closed as idle, leaves the others open. And every request knows
 * its server: req.socket.server */
const express = require('express');
const { ANSWER, HEADERS } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    const open = new Set();
    app.get('/', (req, res) => res.json({ server: req.socket.server === server, known: open.has(req.socket) }));
    app.get('/slow', (req, res) => {
        /* stoppable ends the connection of each request that is answered while the server closes */
        res.on('finish', () => req.socket.end());
        setTimeout(() => res.send('a slow page'), 100);
    });
    const server = await t.listen(app);
    /* of https the sockets come with 'secureConnection' */
    for (const name of ['connection', 'secureConnection']) {
        server.on(name, (socket) => {
            open.add(socket);
            socket.on('close', () => open.delete(socket));
        });
    }
    const sockets = {};
    server.on('upgrade', (req, socket) => {
        t.record('upgrade', { url: req.url, server: req.socket.server === server, known: open.has(socket) });
        sockets[req.url] = socket;
        socket.on('data', (data) => socket.write(`echo:${data}`));
        socket.write(ANSWER);
    });
    const clients = {};
    for (const path of ['/one', '/two', '/three']) {
        clients[path] = t.connect();
        await clients[path].send({ path, headers: HEADERS });
        await clients[path].response();
    }
    const echo = async (path, text) => {
        clients[path].write(text);
        return clients[path].until(`echo:${text}`);
    };
    const idle = t.connect();
    await idle.send({ path: '/' });
    await idle.response();
    const busy = t.connect();
    await busy.send({ path: '/slow' });
    await t.sleep(30);

    let closed = false;
    server.close(() => {
        closed = true;
    });
    await idle.closed();
    await busy.response();
    await busy.closed();
    await t.sleep(30);
    for (const path of Object.keys(clients)) await echo(path, 'after the idle ones');

    sockets['/one'].destroy();
    await clients['/one'].closed();
    for (const path of ['/two', '/three']) await echo(path, 'after the first');
    t.record('the others are open', { closed, one: open.has(sockets['/one']), two: open.has(sockets['/two']) });

    for (const socket of open) socket.destroy();
    await clients['/two'].closed();
    await clients['/three'].closed();
    await t.sleep(50);
    t.record('all are ended', { closed, open: open.size });
};
