/* CONNECT on the server's 'connect' event, as a proxy takes it: the target as it came, the head, and a tunnel to another
 * server through the socket. The application and the 'upgrade' listeners do not see it, and without a listener the
 * connection is closed */
const express = require('express');
const net = require('net');

const ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n';
const connect = (target, more = '', version = '1.1') => `CONNECT ${target} HTTP/${version}\r\nHost: compat.test\r\n${more}\r\n`;

module.exports = async (t) => {
    const app = express();
    app.use((req, res) => res.send(`${req.method} ${req.url}`));
    const server = await t.listen(app);

    const closed = t.connect();
    closed.write(connect('compat.test:443'));
    await closed.response();
    await closed.closed();

    const upstream = net.createServer((socket) => socket.on('data', (data) => socket.write(`upstream:${data}`)).on('end', () => socket.end()).on('error', () => {}));
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    server.on('upgrade', () => t.record('upgrade'));
    server.on('connect', (req, socket, head) => {
        let body = '';
        req.on('data', (data) => { body += data; }).on('end', () => t.record('body', body));
        t.record('connect', { method: req.method, url: req.url, version: req.httpVersion, host: req.headers.host, upgrade: req.upgrade, complete: req.complete,
            head: head.toString(), own: req.socket === socket });
        if (req.url === 'refused:1') return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        const tunnel = net.connect(upstream.address().port, '127.0.0.1', () => {
            socket.write(ESTABLISHED);
            tunnel.write(head);
            tunnel.pipe(socket).pipe(tunnel);
        });
        tunnel.on('error', () => socket.destroy());
        socket.on('error', () => tunnel.destroy());
    });

    const open = t.connect();
    open.write(connect('compat.test:443'));
    await open.until(ESTABLISHED);
    open.write(connect('not.parsed:1'));
    await open.until(`upstream:${connect('not.parsed:1')}`);
    open.end();
    await open.closed();

    /* with bytes behind it, also a body, behind a request that is answered, and in pieces */
    for (const [target, more, behind] of [['[::1]:80', '', 'early'], ['a:1', 'Content-Length: 4\r\n', 'bodybehind'], ['a:1', 'Transfer-Encoding: chunked\r\n', '4\r\nbody\r\n0\r\n\r\n'],
        ['a:1', 'Connection: Upgrade\r\nUpgrade: echo\r\n', 'x']]) {
        const c = t.connect();
        await c.send({ path: '/page' });
        await c.response();
        const bytes = connect(target, more) + behind;
        c.write(bytes.slice(0, 11));
        await t.sleep(5);
        c.write(bytes.slice(11));
        await c.until(`${ESTABLISHED}upstream:${behind}`);
        c.abort();
    }

    const refused = t.connect();
    refused.write(connect('refused:1', '', '1.0'));
    await refused.response();
    await refused.closed();

    /* no target of it, and one of CONNECT alone */
    for (const bytes of [connect('a<b:1'), connect('a:1').replace('CONNECT', 'GET'), connect('a:1').replace('CONNECT', 'OPTIONS')]) {
        const c = t.connect();
        c.write(bytes);
        await c.response();
        await c.closed();
    }
    upstream.close();
};
