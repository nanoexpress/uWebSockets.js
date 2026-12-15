/* res.setTimeout and req.setTimeout on a slow handler: the callback and what the socket sees */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/res', (req, res) => {
        res.setTimeout(30, () => {
            t.record('res timeout callback', { headersSent: res.headersSent });
            res.status(503).send('timed out');
        });
    });
    app.get('/req', (req, res) => {
        req.setTimeout(30, () => {
            t.record('req timeout callback');
            res.status(504).end('req timed out');
        });
    });
    app.get('/cleared', (req, res) => {
        res.setTimeout(20, () => t.record('should not fire'));
        res.setTimeout(0);
        setTimeout(() => res.send('in time'), 50);
    });
    app.get('/no-callback', (req, res) => {
        res.setTimeout(20);
        res.on('close', () => t.record('no-callback res close'));
    });
    await t.listen(app);
    await t.request({ path: '/res' });
    await t.request({ path: '/req' });
    await t.request({ path: '/cleared' });
    const c = t.connect();
    c.send({ path: '/no-callback' });
    await c.response({ timeout: 1000 });
    await t.waitFor('no-callback res close', { timeout: 500 });
};
