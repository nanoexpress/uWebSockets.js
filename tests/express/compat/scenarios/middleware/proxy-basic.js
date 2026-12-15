/* http-proxy-middleware to a local upstream: paths, query, headers forwarded both ways, path rewrite */
const { createProxyMiddleware } = require('http-proxy-middleware');
const express = require('express');

module.exports = async (t) => {
    const upstream = await t.upstream((req) => {
        t.record('upstream received', { method: req.method, url: req.url, headers: req.headers.filter(([name]) => !/^(connection)$/i.test(name)) });
        return { status: 201, reason: 'Created', headers: [['Content-Type', 'application/json'], ['X-Upstream', 'yes'], ['Set-Cookie', 'up=1; Path=/']], body: JSON.stringify({ url: req.url }) };
    });
    const app = express();
    app.use('/api', createProxyMiddleware({ target: `http://127.0.0.1:${upstream}`, pathRewrite: { '^/v1': '/version1' } }));
    app.use('/changed', createProxyMiddleware({ target: `http://127.0.0.1:${upstream}/base`, changeOrigin: true, xfwd: true }));
    app.get('/local', (req, res) => res.send('not proxied'));
    await t.listen(app);
    await t.request({ path: '/api/v1/items?x=1', headers: { 'X-Client': 'c', Cookie: 'a=b' } });
    await t.request({ path: '/changed/thing' });
    await t.request({ path: '/local' });
};
