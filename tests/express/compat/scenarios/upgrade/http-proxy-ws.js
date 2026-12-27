/* http-proxy, proxy.ws() in the application's own 'upgrade' listener: to a ws server, to one that refuses, to none */
const http = require('http');
const express = require('express');
const httpProxy = require('http-proxy');
const { WebSocketServer, urlOf, connect, bytes } = require('../../lib/upgrade');

module.exports = async (t) => {
    const upstream = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => {
        if (req.url === '/refused') {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            ws.send(`upstream ${req.url}`);
            ws.on('message', (data, binary) => ws.send(data, { binary }));
        });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { port } = upstream.address();
    t.ports.server.push(port);

    const app = express();
    const server = await t.listen(app);
    const proxy = httpProxy.createProxyServer({ ws: true });
    proxy.on('error', (err, req, socket) => {
        t.record('proxy error', err.code);
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    server.on('upgrade', (req, socket, head) => proxy.ws(req, socket, head, { target: req.url === '/nobody' ? 'http://127.0.0.1:1' : `http://127.0.0.1:${port}` }));
    const url = urlOf(t);

    const ws = connect(`${url}/socket`);
    t.record('through the proxy', [await ws.opened, await ws.next()]);
    for (const length of [1, 65536, 2 << 20]) {
        ws.send(bytes(length), { binary: true });
        t.record(`echo of ${length}`, await ws.next());
    }
    ws.close(4000, 'done');
    t.record('closed', await ws.closed);
    t.record('refused', await connect(`${url}/refused`).opened);
    t.record('nobody', await connect(`${url}/nobody`).opened);
    upstream.close();
};
