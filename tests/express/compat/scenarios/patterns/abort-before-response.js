/* The client leaves while the handler waits; the handler answers afterwards */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    let arrived;
    const arrival = new Promise((resolve) => { arrived = resolve; });
    app.get('/slow', (req, res) => {
        arrived();
        req.on('close', () => t.record('req close', { aborted: req.aborted }));
        res.on('close', () => t.record('res close', { writableEnded: res.writableEnded }));
        setTimeout(() => {
            t.record('handler answers', { headersSent: res.headersSent, writable: res.writable, destroyed: res.destroyed });
            try {
                res.send('too late');
                t.record('send returned', { writableEnded: res.writableEnded, headersSent: res.headersSent });
            } catch (err) {
                t.record('send threw', err.code);
            }
        }, 80);
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/slow' });
    await arrival;
    c.abort();
    await t.waitFor('send returned', { timeout: 1000 });
    await t.sleep(30);
};
