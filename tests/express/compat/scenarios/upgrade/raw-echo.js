/* A protocol of the application's own on the server's 'upgrade' event: the answer written by hand, then bytes both
 * ways. What the client sent behind its request is the head, and nothing after it is read as HTTP */
const express = require('express');

const ANSWER = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n';
const REQUEST = 'GET /chat?room=1 HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n';

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('page'));
    const server = await t.listen(app);
    server.on('upgrade', (req, socket, head) => {
        t.record('upgrade', { method: req.method, url: req.url, upgrade: req.upgrade, to: req.headers.upgrade, head: head.toString(), buffer: Buffer.isBuffer(head), own: req.socket === socket });
        socket.write(ANSWER);
        if (head.length) socket.write(`head:${head}`);
        socket.on('data', (data) => socket.write(`echo:${data}`));
    });

    const plain = t.connect();
    await plain.send({ path: '/chat?room=1', headers: { Connection: 'Upgrade', Upgrade: 'echo' } });
    await plain.response();
    plain.write('hello');
    await plain.until('echo:hello');
    plain.write('GET / HTTP/1.1\r\nHost: compat.test\r\n\r\n');
    await plain.until('echo:GET / HTTP/1.1\r\nHost: compat.test\r\n\r\n');
    plain.end();
    await plain.closed();

    const early = t.connect();
    early.write(REQUEST + 'GET / HTTP/1.1\r\nHost: compat.test\r\n\r\n');
    await early.until('head:GET / HTTP/1.1\r\nHost: compat.test\r\n\r\n');
    early.write('more');
    await early.until('echo:more');
    early.abort();

    /* in pieces, the last of them with a piece of what follows */
    const pieces = t.connect();
    await pieces.connected;
    pieces.socket.setNoDelay(true);
    for (let i = 0; i < REQUEST.length - 10; i += 20) {
        pieces.write(REQUEST.slice(i, Math.min(i + 20, REQUEST.length - 10)));
        await t.sleep(2);
    }
    pieces.write(REQUEST.slice(-10) + 'behind');
    await pieces.until('head:behind');
    pieces.abort();

    /* behind a request that is answered, on the same connection */
    const second = t.connect();
    await second.send({ path: '/' });
    await second.response();
    second.write(REQUEST);
    await second.until(ANSWER);
    second.write('after a page');
    await second.until('echo:after a page');
    second.abort();

    await t.request({ path: '/' });
};
