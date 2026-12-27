/* http-proxy-middleware with request bodies: streamed through, and re-sent after express.json with fixRequestBody */
const { createProxyMiddleware, fixRequestBody } = require('http-proxy-middleware');
const express = require('express');

module.exports = async (t) => {
    const upstream = await t.upstream((req) => {
        const length = (req.headers.find(([name]) => name.toLowerCase() === 'content-length') || [])[1];
        t.record('upstream body', { url: req.url, body: req.body, length });
        return { headers: { 'Content-Type': 'text/plain' }, body: `echo ${req.body}` };
    });
    const app = express();
    app.use('/raw', createProxyMiddleware({ target: `http://127.0.0.1:${upstream}` }));
    app.use(express.json());
    app.use('/parsed', createProxyMiddleware({ target: `http://127.0.0.1:${upstream}`, on: { proxyReq: fixRequestBody } }));
    await t.listen(app);
    await t.request({ method: 'POST', path: '/raw/a', headers: { 'Content-Type': 'application/json' }, body: ['{"stream', { delay: 10 }, 'ed":true}'] });
    await t.request({ method: 'POST', path: '/raw/chunked', chunked: true, headers: { 'Content-Type': 'text/plain' }, body: ['one', 'two'] });
    await t.request({ method: 'POST', path: '/parsed/b', headers: { 'Content-Type': 'application/json' }, body: '{"parsed":1}' });
};
