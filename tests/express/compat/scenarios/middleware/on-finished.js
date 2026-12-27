/* on-finished on req and res: when a response completes, and when the client leaves first */
const onFinished = require('on-finished');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res, next) => {
        t.record(`${req.url} isFinished(res) at start`, onFinished.isFinished(res));
        onFinished(res, (err, r) => t.record(`${req.url} res finished`, { err: err ? err.code || err.message : null, same: r === res, headersSent: res.headersSent }));
        onFinished(req, (err) => t.record(`${req.url} req finished`, { err: err ? err.code || err.message : null }));
        next();
    });
    app.get('/ok', (req, res) => res.send('ok'));
    app.post('/body', (req, res) => req.on('end', () => res.send('read')).resume());
    app.get('/never', () => {});
    await t.listen(app);
    const a = t.connect();
    a.send({ path: '/ok' });
    await a.response();
    await t.waitFor('/ok res finished');
    const b = t.connect();
    b.send({ method: 'POST', path: '/body', body: 'abc' });
    await b.response();
    await t.waitFor('/body res finished');
    const c = t.connect();
    c.send({ path: '/never' });
    await t.waitFor('/never isFinished(res) at start');
    c.abort();
    await t.waitFor('/never res finished');
};
