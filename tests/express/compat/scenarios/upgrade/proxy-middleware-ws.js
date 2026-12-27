/* http-proxy-middleware with ws: true in front of a ws server: through the 'upgrade' event of the server, which it
 * subscribes to itself with the first request it proxies, or is subscribed to by the application */
const http = require('http');
const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { WebSocketServer, urlOf, connect, bytes } = require('../../lib/upgrade');

async function behind(t) {
    const upstream = http.createServer((req, res) => res.end(`upstream ${req.url}`));
    const wss = new WebSocketServer({ server: upstream });
    wss.on('connection', (ws, req) => {
        ws.on('message', (data, binary) => (String(data) === 'close' ? ws.close(4003, 'from upstream') : ws.send(data, { binary })));
        ws.on('close', (code) => t.record('upstream closed', code));
        ws.send(`upstream ${req.url}, for ${req.headers['x-forwarded-for']}`);
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.ports.server.push(upstream.address().port);
    return { upstream, port: upstream.address().port };
}

module.exports = async (t) => {
    const { upstream, port } = await behind(t);
    const options = { target: `http://127.0.0.1:${port}`, pathFilter: '/api', ws: true, xfwd: true };
    const use = async (subscribe) => {
        const app = express();
        app.get('/', (req, res) => res.send('page'));
        const proxy = createProxyMiddleware(options);
        app.use(proxy);
        const server = await t.listen(app);
        if (subscribe) server.on('upgrade', proxy.upgrade);
        else await t.request({ path: '/api/first' });
        const url = urlOf(t);

        const ws = connect(`${url}/api/socket?x=1`, { maxPayload: 64 << 20 });
        t.record('through the proxy', [await ws.opened, await ws.next()]);
        for (const length of [0, 10, 70000, 3 << 20]) {
            ws.send(bytes(length), { binary: true });
            t.record(`echo of ${length}`, await ws.next());
        }
        ws.close(1000);
        t.record('closed', await ws.closed);
        const other = connect(`${url}/api/other`);
        await other.opened;
        other.send('close');
        t.record('closed by upstream', await other.closed);
        const gone = connect(`${url}/api/gone`);
        await gone.opened;
        gone.terminate();
        await t.waitFor('upstream closed', { count: subscribe ? 3 : 6 });
        await t.request({ path: '/' });
        await t.request({ path: '/api/page' });
        server.close();
    };
    await use(true);
    await use(false);
    upstream.close();
    upstream.closeAllConnections();
};
