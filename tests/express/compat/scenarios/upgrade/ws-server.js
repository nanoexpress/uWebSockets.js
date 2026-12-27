/* ws on the server of app.listen(), new WebSocketServer({ server }): text and binary messages of all sizes, beside the
 * routes of the application */
const express = require('express');
const { WebSocketServer, urlOf, connect, bytes } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    app.get('/chat', (req, res) => res.send('the page of the chat'));
    const server = await t.listen(app);
    const wss = new WebSocketServer({
        server,
        path: '/chat',
        handleProtocols: (protocols) => (protocols.has('json') ? 'json' : false),
    });
    wss.on('connection', (ws, req) => {
        t.record('connection', { url: req.url, origin: req.headers.origin, protocol: ws.protocol, address: req.socket.remoteAddress, clients: wss.clients.size });
        ws.on('message', (data, binary) => ws.send(data, { binary }));
        ws.on('close', (code, reason) => t.record('closed', [code, String(reason)]));
        ws.send('welcome');
    });
    const url = urlOf(t);

    const client = connect(`${url}/chat?room=1`, { protocols: ['xml', 'json'], origin: 'http://compat.test', maxPayload: 64 << 20 });
    t.record('opened', [await client.opened, client.protocol, await client.next()]);
    for (const length of [0, 1, 125, 126, 127, 65535, 65536, 70000, 1 << 20, 7 << 20]) {
        const data = bytes(length);
        client.send(data, { binary: true });
        client.send(String(data));
        t.record(`echo of ${length}`, [await client.next(), await client.next()]);
    }
    /* many at once */
    for (let i = 0; i < 2000; i++) client.send(`message ${i}`);
    let inOrder = true;
    for (let i = 0; i < 2000; i++) inOrder = (await client.next()) === `message ${i}` && inOrder;
    t.record('2000 at once, in order', inOrder);
    client.close(1000, 'done');
    t.record('client closed', await client.closed);
    await t.waitFor('closed');

    await t.request({ path: '/chat' });
    t.record('another path', await connect(`${url}/other`).opened);
    await t.request({ path: '/chat', headers: { Connection: 'Upgrade', Upgrade: 'something else' } });
};
