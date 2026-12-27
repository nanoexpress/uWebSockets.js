/* http-proxy-middleware hooks and failures: proxyRes headers changed, an unreachable upstream, a router */
const net = require('net');
const { createProxyMiddleware, responseInterceptor } = require('http-proxy-middleware');
const express = require('express');

module.exports = async (t) => {
    const upstream = await t.upstream(() => ({ headers: { 'Content-Type': 'text/html' }, body: '<p>upstream page</p>' }));
    const closed = await new Promise((resolve) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => {
            const port = s.address().port;
            s.close(() => resolve(port));
        });
    });
    const app = express();
    app.use('/hooked', createProxyMiddleware({
        target: `http://127.0.0.1:${upstream}`,
        selfHandleResponse: true,
        on: {
            proxyReq: (proxyReq, req) => proxyReq.setHeader('X-Added', 'by proxyReq'),
            proxyRes: responseInterceptor(async (buffer, proxyRes, req, res) => {
                res.setHeader('X-Intercepted', 'yes');
                return buffer.toString().replace('upstream', 'rewritten');
            }),
        },
    }));
    app.use('/down', createProxyMiddleware({
        target: `http://127.0.0.1:${closed}`,
        on: { error: (err, req, res) => { t.record('proxy error', err.code); res.writeHead(502, { 'Content-Type': 'text/plain' }).end('upstream down'); } },
    }));
    app.use('/down-default', createProxyMiddleware({ target: `http://127.0.0.1:${closed}` }));
    await t.listen(app);
    for (const path of ['/hooked/x', '/down/x', '/down-default/x']) await t.request({ path });
};
