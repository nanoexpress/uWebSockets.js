/* An upgrade whose request has a body, which Node 26 reads as the body of the request, and earlier versions leave to the
 * listener, in front of the rest */
const express = require('express');

module.exports = async (t) => {
    const server = await t.listen(express());
    server.on('upgrade', (req, socket, head) => {
        let body = '';
        req.on('data', (data) => {
            body += data;
        });
        req.on('end', () => {
            t.record('request', { body, head: String(head) });
            socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
        });
    });
    const c = t.connect();
    c.write('POST / HTTP/1.1\r\nHost: compat.test\r\nConnection: Upgrade\r\nUpgrade: x\r\nContent-Length: 4\r\n\r\nbodybehind');
    await c.response();
    await c.closed();
};
