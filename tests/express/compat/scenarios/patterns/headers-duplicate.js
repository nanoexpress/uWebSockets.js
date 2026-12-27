/* Request headers that come more than once: how req.headers joins them, rawHeaders keeps them */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => {
        t.record('headers', req.headers);
        t.record('rawHeaders', req.rawHeaders);
        t.record('get', { accept: req.get('accept'), cookie: req.get('cookie'), referer: req.get('referrer'), xf: req.get('x-forwarded-for') });
        t.record('headersDistinct', req.headersDistinct);
        res.end();
    });
    await t.listen(app);
    await t.request({
        path: '/',
        headers: [
            ['Accept', 'text/html'], ['accept', 'application/json'],
            ['Cookie', 'a=1'], ['Cookie', 'b=2'],
            ['Content-Type', 'text/plain'], ['Content-Type', 'text/html'],
            ['X-Forwarded-For', '1.1.1.1'], ['X-Forwarded-For', '2.2.2.2'],
            ['Set-Cookie', 'x=1'], ['Set-Cookie', 'y=2'],
            ['User-Agent', 'first'], ['User-Agent', 'second'],
            ['Referer', 'http://a.test/'], ['X-Custom', 'one'], ['x-custom', 'two'], ['X-Empty', ''],
        ],
    });
};
