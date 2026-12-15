/* errorhandler in development: the error page as HTML, JSON and text, and its log function */
const errorhandler = require('errorhandler');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/error', () => {
        const err = new Error('Something <broke> & failed');
        err.status = 422;
        err.detail = 'extra property';
        throw err;
    });
    app.get('/string', (req, res, next) => next('a string error'));
    app.get('/headers-sent', (req, res, next) => { res.write('partial'); next(new Error('after write')); });
    app.use(errorhandler({ log: (err, str, req) => t.record('log', { str: str.split('\n')[0], url: req.url }) }));
    await t.listen(app);
    for (const accept of ['text/html', 'application/json', 'text/plain', 'image/png']) await t.request({ path: '/error', headers: { Accept: accept } });
    await t.request({ path: '/string', headers: { Accept: 'application/json' } });
    const c = t.connect();
    c.send({ path: '/headers-sent' });
    await c.response();
    await c.closed();
};
