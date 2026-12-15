/* The client goes away in the middle of a streamed response: events and flags on res and req */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/download', (req, res) => {
        res.setHeader('Content-Type', 'text/plain');
        res.write('start;');
        const timer = setInterval(() => {
            const ok = res.write('more;');
            if (res.destroyed) t.record('write while destroyed returns', ok);
        }, 5);
        res.on('close', () => {
            clearInterval(timer);
            t.record('res close', { writableEnded: res.writableEnded, writableFinished: res.writableFinished, destroyed: res.destroyed, headersSent: res.headersSent });
        });
        req.on('close', () => t.record('req close', { destroyed: req.destroyed, complete: req.complete }));
        res.on('finish', () => t.record('finish'));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/download' });
    await c.until('more;');
    c.abort();
    await t.waitFor('res close');
};
