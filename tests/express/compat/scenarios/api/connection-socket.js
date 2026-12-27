/* The socket of a connection where no response is in flight: ended or destroyed before the first request and between two, while another one stays; a timeout there, and one that was for a single request; its options */
const express = require('express');
const https = require('https');

module.exports = async (t) => {
    const app = express();
    const sockets = [];
    let onOpen = () => {};
    app.get('/', (req, res) => res.send('ok'));
    app.get('/times-out/:ms', (req, res) => {
        req.socket.setTimeout(Number(req.params.ms), () => t.record('timed out', req.socket._httpMessage === res));
    });
    app.get('/timeout-of-this-request', (req, res) => {
        req.socket.setTimeout(50);
        res.send('ok');
    });
    app.get('/after/:ms', (req, res) => setTimeout(() => res.json({ timeout: req.socket.timeout }), Number(req.params.ms)));
    const server = await t.listen(app);
    server.on(server instanceof https.Server ? 'secureConnection' : 'connection', (socket) => {
        sockets.push(socket);
        for (const name of ['timeout', 'close']) socket.on(name, () => t.record(`${name} of ${sockets.indexOf(socket)}`));
        onOpen(socket);
    });
    const connect = async (path = '/') => {
        const connection = t.connect();
        connection.send({ path });
        await connection.response();
        return connection;
    };

    const stays = await connect();
    for (const how of ['end', 'destroy']) {
        const connection = await connect();
        const socket = sockets[sockets.length - 1];
        t.record('the options return the socket', [socket.setNoDelay(true) === socket, socket.setKeepAlive(true, 1000) === socket, socket.setTimeout(0) === socket, socket[how]() === socket]);
        t.record(`${how}() between requests`, { writable: socket.writable });
        await connection.closed(500);
        await t.waitFor(`close of ${sockets.length - 1}`);
    }
    onOpen = (socket) => socket.destroy();
    const refused = t.connect();
    refused.send({ path: '/' });
    await refused.closed(500);
    onOpen = () => {};

    /* none of it was about the first one */
    stays.send({ path: '/' });
    await stays.response();
    sockets[0].setTimeout(50);
    await stays.closed(500);
    await t.waitFor('timeout of 0');
    t.record('after its timeout', { destroyed: sockets[0].destroyed });

    onOpen = (socket) => socket.setTimeout(50);
    const silent = t.connect();
    await silent.closed(500);
    onOpen = () => {};

    const single = await connect('/timeout-of-this-request');
    single.send({ path: '/after/100' });
    await single.response();
    single.send({ path: '/times-out/50' });
    await single.closed(500);
    await t.waitFor('timed out');

    server.on('timeout', (socket) => t.record('the server is told', sockets.indexOf(socket)));
    const told = await connect();
    sockets[sockets.length - 1].setTimeout(50);
    await t.waitFor('the server is told');
    told.send({ path: '/' });
    await told.response();
};
