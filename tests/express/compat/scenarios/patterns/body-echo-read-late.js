/* An upload sent back as it comes to a client that reads none of it at first, and longer than what the system holds of a
 * connection: the server has to make the client wait */
const net = require('net');
const tls = require('tls');
const express = require('express');
const { parseResponse } = require('../../lib/client');

module.exports = async (t) => {
    const app = express();
    app.post('/', (req, res) => {
        res.set('Content-Length', req.get('Content-Length'));
        req.pipe(res);
    });
    await t.listen(app);
    const body = Buffer.alloc(48 * 1024 * 1024);
    for (let i = 0; i < body.length; i += 1024) body.writeUInt32LE(i, i);
    const received = [];
    const socket = t.tls ? tls.connect({ port: t.port, host: '127.0.0.1', rejectUnauthorized: false }) : net.connect(t.port, '127.0.0.1');
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.on('error', () => {});
    socket.on('data', (data) => received.push(data));
    socket.pause();
    socket.write(`POST / HTTP/1.1\r\nHost: compat.test\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`);
    socket.write(body);
    await t.sleep(300);
    socket.resume();
    socket.setTimeout(5000, () => socket.destroy());
    await closed;
    const { response } = parseResponse(Buffer.concat(received), 'POST', true);
    t.record('the whole body came back', response.body !== undefined && response.body.equals(body));
};
