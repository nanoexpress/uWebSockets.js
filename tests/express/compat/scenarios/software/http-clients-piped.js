/* A gateway: what the client sends goes through an HTTP client library to another server, whose answer is piped into the response. Got and
 * request copy the status and the header of that answer themselves, as they know a response of node:http */
const { pipeline } = require('stream/promises');
const express = require('express');
const request = require('request');
const axios = require('axios');
const needle = require('needle');
const undici = require('undici');

module.exports = async (t) => {
    const { default: got } = await import('got');
    const { default: fetch } = await import('node-fetch');
    const large = Buffer.alloc(300000, '0123456789');
    const port = await t.upstream(({ method, url, headers, body }) => {
        const field = (name) => (headers.find(([key]) => key.toLowerCase() === name) || [])[1];
        if (url === '/missing') return { status: 404, reason: 'Not Found', headers: [['Content-Type', 'text/plain'], ['X-Upstream', 'missing']], body: 'nothing there' };
        if (url === '/large') return { headers: [['Content-Type', 'application/octet-stream'], ['ETag', '"large"']], body: large };
        const seen = { method, url, type: field('content-type'), from: field('x-from'), length: body.length };
        return { headers: [['Content-Type', 'application/json'], ['Set-Cookie', 'up=1'], ['X-Upstream', 'echo']], body: JSON.stringify(seen) };
    });
    const target = (req) => (req.url === '/refused' ? 'http://127.0.0.1:1/' : `http://127.0.0.1:${port}${req.url}`);
    const hasBody = (req) => req.method === 'POST';
    const app = express();
    app.use('/request', (req, res, next) => req.pipe(request(target(req))).on('error', next).pipe(res));
    app.use('/got', (req, res, next) => {
        const stream = got.stream(target(req), { method: req.method, throwHttpErrors: false, retry: { limit: 0 }, decompress: false });
        stream.on('error', next);
        if (hasBody(req)) req.pipe(stream).pipe(res);
        else stream.pipe(res);
    });
    app.use('/axios', async (req, res) => {
        const answer = await axios({
            url: target(req), method: req.method, data: hasBody(req) ? req : undefined, responseType: 'stream', validateStatus: null, maxRedirects: 0,
            headers: { 'Content-Type': req.get('Content-Type'), 'X-From': 'axios' },
        });
        res.status(answer.status).set('Content-Type', answer.headers['content-type']);
        answer.data.pipe(res);
    });
    app.use('/needle', (req, res, next) => {
        const options = { headers: { 'X-From': 'needle' }, parse_response: false };
        const stream = hasBody(req) ? needle.post(target(req), req, options) : needle.get(target(req), options);
        stream.on('header', (status, headers) => res.status(status).set('Content-Type', headers['content-type']));
        stream.on('err', next);
        stream.pipe(res);
    });
    app.use('/node-fetch', async (req, res) => {
        const answer = await fetch(target(req), { method: req.method, headers: { 'X-From': 'node-fetch' }, body: hasBody(req) ? req : undefined });
        res.writeHead(answer.status, { 'Content-Type': answer.headers.get('content-type') });
        await pipeline(answer.body, res);
    });
    app.use('/undici/stream', (req, res) => undici.stream(target(req), { method: req.method, body: hasBody(req) ? req : undefined }, ({ statusCode, headers }) => {
        res.writeHead(statusCode, { 'Content-Type': headers['content-type'] });
        return res;
    }));
    app.use('/undici/request', async (req, res) => {
        const { statusCode, headers, body } = await undici.request(target(req), { method: req.method, body: hasBody(req) ? req : undefined });
        res.status(statusCode).type(headers['content-type']);
        await pipeline(body, res);
    });
    app.use((err, req, res, next) => (res.headersSent ? next(err) : res.status(502).json({ error: err.code })));
    await t.listen(app);
    for (const client of ['request', 'got', 'axios', 'needle', 'node-fetch', 'undici/stream', 'undici/request']) {
        await t.request({ path: `/${client}/echo?a=1` });
        await t.request({ path: `/${client}/missing` });
        await t.request({ path: `/${client}/refused` });
        const answer = await t.request({ path: `/${client}/large` });
        t.record(`${client}, large`, answer.body.length);
        await t.request({ method: 'POST', path: `/${client}/echo`, headers: { 'Content-Type': 'application/x-test' }, body: large.subarray(0, 100000) });
        await t.request({ method: 'POST', path: `/${client}/echo`, headers: { 'Content-Type': 'text/plain' }, chunked: true, body: ['in ', 'three ', 'parts'] });
    }
};
