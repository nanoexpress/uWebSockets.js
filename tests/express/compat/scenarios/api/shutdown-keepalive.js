/* Graceful shutdown with an idle keep-alive connection and a request in flight */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    let release;
    app.get('/fast', (req, res) => res.send('fast'));
    app.get('/slow', (req, res) => {
        t.record('slow started');
        new Promise((resolve) => { release = resolve; }).then(() => res.send('slow done'));
    });
    const server = await t.listen(app);
    const idle = t.connect();
    idle.send({ path: '/fast' });
    await idle.response();
    const busy = t.connect();
    busy.send({ path: '/slow' });
    await t.waitFor('slow started');
    let closed = false;
    server.close(() => {
        closed = true;
        t.record('close callback');
    });
    await idle.closed(500);
    t.record('closed before the slow response', closed);
    release();
    await busy.response();
    await busy.closed(300);
    busy.abort();
    await t.waitFor('close callback', { timeout: 1000 });
};
