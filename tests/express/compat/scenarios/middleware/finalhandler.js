/* finalhandler used directly in a handler, with an error, a 404, and onerror */
const finalhandler = require('finalhandler');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/error', (req, res) => {
        const err = new Error('direct');
        err.status = 409;
        finalhandler(req, res, { env: 'production', onerror: (e) => t.record('onerror', e.message) })(err);
    });
    app.get('/notfound', (req, res) => finalhandler(req, res)());
    app.get('/after-headers', (req, res) => {
        res.write('started');
        finalhandler(req, res, { env: 'production' })(new Error('too late'));
    });
    await t.listen(app);
    await t.request({ path: '/error' });
    await t.request({ path: '/notfound' });
    const c = t.connect();
    c.send({ path: '/after-headers' });
    await c.response();
    await c.closed();
};
