/* The client sends its request and half-closes; the server still answers */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/now', (req, res) => res.send('immediate'));
    app.get('/later', (req, res) => {
        req.on('close', () => t.record('req close'));
        setTimeout(() => res.send('after a while'), 30);
    });
    await t.listen(app);
    for (const path of ['/now', '/later']) {
        const c = t.connect();
        await c.send({ path });
        c.end();
        await c.response();
        await c.closed();
    }
};
