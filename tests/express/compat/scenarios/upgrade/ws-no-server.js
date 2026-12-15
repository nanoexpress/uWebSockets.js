/* ws without a server: the application's own 'upgrade' listener chooses, by path and by cookie, and refuses in HTTP */
const express = require('express');
const { WebSocketServer, urlOf, connect } = require('../../lib/upgrade');

module.exports = async (t) => {
    const app = express();
    app.get('/login', (req, res) => res.cookie('user', 'ann').send('hello ann'));
    const server = await t.listen(app);
    const rooms = { '/one': new WebSocketServer({ noServer: true }), '/two': new WebSocketServer({ noServer: true }) };
    for (const [name, wss] of Object.entries(rooms)) {
        wss.on('connection', (ws, req, user) => {
            ws.send(`${user} in ${name}`);
            ws.on('message', (data) => wss.clients.forEach((each) => each.send(`${user}: ${data}`)));
        });
    }
    server.on('upgrade', (req, socket, head) => {
        const onError = (err) => t.record('socket error', err.code);
        socket.on('error', onError);
        const user = /user=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
        const wss = rooms[req.url];
        if (user === undefined) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
        }
        if (wss === undefined) {
            socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
        }
        socket.removeListener('error', onError);
        t.record('head', head.length);
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, user));
    });
    const url = urlOf(t);
    const { cookies } = await t.request({ path: '/login' });

    const ann = connect(`${url}/one`, { headers: { cookie: cookies } });
    const bob = connect(`${url}/one`, { headers: { cookie: 'user=bob' } });
    const eve = connect(`${url}/two`, { headers: { cookie: 'user=eve' } });
    t.record('welcomed', [await ann.next(), await bob.next(), await eve.next()]);
    ann.send('hi bob');
    t.record('in the room', [await ann.next(), await bob.next()]);
    eve.send('alone');
    t.record('in the other', await eve.next());
    t.record('refused', [await connect(`${url}/one`).opened, await connect(`${url}/three`, { headers: { cookie: cookies } }).opened]);

    /* a client that does not wait for the answer: its first frame comes with its request, as the head. "early", masked */
    const hasty = t.connect();
    hasty.write(Buffer.concat([
        Buffer.from(`GET /one HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nCookie: user=joe\r\n\r\n`),
        Buffer.from([0x81, 0x85, 1, 2, 3, 4, 101 ^ 1, 97 ^ 2, 114 ^ 3, 108 ^ 4, 121 ^ 1]),
    ]));
    await hasty.until('joe: early');
    t.record('the others', [await ann.next(), await bob.next()]);
    hasty.abort();
    for (const each of [ann, bob, eve]) each.terminate();
};
