/* http-proxy used directly in Express routes: web() with its options, the answer rewritten by hand, its events, an upstream that is down, slow or cut off */
const httpProxy = require('http-proxy');
const express = require('express');

module.exports = async (t) => {
    const port = await t.upstream(async ({ method, url, headers, body }) => {
        if (url.startsWith('/slow')) await t.sleep(200);
        if (url.startsWith('/redirect')) return { status: 302, reason: 'Found', headers: { Location: `http://127.0.0.1:${port}/target`, 'Set-Cookie': 'a=1; Domain=upstream.test; Path=/' } };
        if (url.startsWith('/chunked')) return { headers: { 'Transfer-Encoding': 'chunked', 'Content-Type': 'text/plain' }, body: '5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n' };
        if (url.startsWith('/empty')) return { status: 204, reason: 'No Content', headers: { 'X-Empty': 'yes' } };
        if (url.startsWith('/multiple')) return { headers: [['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2'], ['X-Case', 'Kept'], ['Connection', 'keep-alive'], ['Keep-Alive', 'timeout=5']], body: 'cookies' };
        if (method === 'HEAD') return { headers: { 'Content-Length': '12', 'X-Upstream': 'yes' } };
        return { headers: { 'Content-Type': 'application/json', 'X-Upstream': 'yes' }, body: JSON.stringify({ method, url, headers: Object.fromEntries(headers.map(([name, value]) => [name.toLowerCase(), value]).sort()), length: body.length, start: body.slice(0, 20) }) };
    });
    const target = `http://127.0.0.1:${port}`;
    const proxy = httpProxy.createProxyServer({ target });
    proxy.on('proxyReq', (proxyReq, req) => proxyReq.setHeader('X-Added', req.ip));
    proxy.on('proxyRes', (proxyRes, req, res) => {
        res.setHeader('X-Seen', String(proxyRes.statusCode));
        if (req.query.rewrite) {
            const pieces = [];
            proxyRes.on('data', (piece) => pieces.push(piece)).on('end', () => res.json({ rewritten: JSON.parse(Buffer.concat(pieces)).url }));
        }
    });
    proxy.on('end', (req) => t.record('end', req.originalUrl));
    proxy.on('error', (err, req, res) => {
        t.record('error', { code: err.code, url: req.originalUrl });
        if (!res.headersSent) res.status(502).json({ error: 'bad gateway' });
    });
    const app = express();
    app.use((req, res, next) => {
        res.set('X-Front', 'express');
        next();
    });
    app.use('/api', (req, res) => proxy.web(req, res));
    app.use('/forwarded', (req, res) => proxy.web(req, res, { xfwd: true, changeOrigin: true, autoRewrite: true, cookieDomainRewrite: 'front.test', hostRewrite: 'front.test', headers: { 'X-Option': '1' } }));
    app.use('/rewritten', (req, res) => proxy.web(req, res, { selfHandleResponse: true }));
    app.use('/whole', (req, res) => {
        req.url = '/path?b=2';
        proxy.web(req, res, { target: `${target}/base/`, prependPath: true });
    });
    app.use('/down', (req, res) => proxy.web(req, res, { target: 'http://127.0.0.1:1' }));
    app.use('/hurried', (req, res) => proxy.web(req, res, { proxyTimeout: 50 }));
    app.post('/parsed', express.json(), (req, res) => {
        const { Readable } = require('stream');
        const body = JSON.stringify({ ...req.body, by: 'front' });
        req.headers['content-length'] = String(Buffer.byteLength(body));
        proxy.web(req, res, { buffer: Readable.from([body]) });
    });
    await t.listen(app);
    for (const path of ['/api/items?a=1', '/api/redirect', '/api/chunked', '/api/empty', '/api/multiple', '/forwarded/items', '/forwarded/redirect', '/rewritten/x?rewrite=1', '/whole', '/down', '/hurried/slow']) await t.request({ path });
    await t.request({ method: 'POST', path: '/api/upload', headers: { 'Content-Type': 'text/plain' }, body: [Buffer.alloc(100000, 'a'), { delay: 10 }, Buffer.alloc(100000, 'b')] });
    await t.request({ method: 'PUT', path: '/api/chunks', chunked: true, body: ['one', { delay: 5 }, 'two'] });
    await t.request({ method: 'POST', path: '/parsed', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    await t.request({ method: 'HEAD', path: '/api/items' });
    await t.request({ method: 'DELETE', path: '/api/items/1' });
    const client = t.connect();
    client.send({ path: '/api/slow' });
    await t.sleep(50);
    client.abort();
    await t.waitFor('end', { count: 15 });
};
