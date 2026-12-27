/* connect-timeout: a request that takes too long gets 503, req.timedout, and haltOnTimedout further on */
const timeout = require('connect-timeout');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const haltOnTimedout = (req, res, next) => { if (!req.timedout) next(); };
    app.use(timeout('30ms'));
    app.get('/fast', (req, res) => res.send(`fast, timedout ${req.timedout}`));
    app.get('/slow', (req, res, next) => setTimeout(() => next(), 80), haltOnTimedout, (req, res) => {
        t.record('slow handler ran');
        res.send('slow');
    });
    app.get('/late-send', (req, res) => setTimeout(() => {
        t.record('late send', { timedout: req.timedout, headersSent: res.headersSent });
        if (!res.headersSent) res.send('late');
    }, 80));
    app.get('/clear', (req, res) => {
        req.clearTimeout();
        setTimeout(() => res.send('cleared in time'), 60);
    });
    app.use((err, req, res, next) => {
        t.record('error handler', { message: err.message, code: err.code, status: err.status, timeout: err.timeout, timedout: req.timedout });
        res.status(err.status).send(`timeout error: ${err.message}`);
    });
    await t.listen(app);
    for (const path of ['/fast', '/slow', '/late-send', '/clear']) {
        const c = t.connect();
        c.send({ path });
        await c.response();
        await t.sleep(80);
        c.abort();
    }
};
