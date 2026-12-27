/* on-headers: listeners that change status and headers right before they go out, in every writeHead form */
const onHeaders = require('on-headers');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res, next) => {
        onHeaders(res, function () {
            t.record(`${req.url} listener`, { statusCode: this.statusCode, headersSent: this.headersSent, contentType: this.getHeader('content-type') ?? null });
            this.setHeader('X-Listener', 'first');
            if (req.query.status) this.statusCode = Number(req.query.status);
        });
        onHeaders(res, function () { this.setHeader('X-Listener-Order', 'second runs first'); });
        next();
    });
    app.get('/send', (req, res) => res.send('send'));
    app.get('/writeHead', (req, res) => res.writeHead(201, { 'Content-Type': 'text/plain' }).end('writeHead'));
    app.get('/writeHead-array', (req, res) => res.writeHead(202, 'Accepted Thing', ['X-Arr', '1']).end());
    app.get('/write', (req, res) => { res.write('implicit'); res.end(); });
    app.get('/flush', (req, res) => { res.flushHeaders(); res.end('flushed'); });
    await t.listen(app);
    for (const path of ['/send', '/send?status=203', '/writeHead', '/writeHead?status=299', '/writeHead-array', '/write', '/flush']) await t.request({ path });
};
