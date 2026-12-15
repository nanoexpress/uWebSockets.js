/* The client sends half of a declared body and goes away: what the handler reading it sees */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/upload', (req, res) => {
        let received = 0;
        req.on('data', (chunk) => {
            received += chunk.length;
            if (received >= 500) t.record('got the first half');
        });
        req.on('aborted', () => t.record('req aborted event', { aborted: req.aborted, complete: req.complete }));
        req.on('error', (err) => t.record('req error', { message: err.message, code: err.code }));
        req.on('end', () => t.record('req end'));
        req.on('close', () => {
            t.record('req close', { received, aborted: req.aborted, complete: req.complete, destroyed: req.destroyed, readableAborted: req.readableAborted });
        });
        res.on('close', () => t.record('res close', { writableEnded: res.writableEnded, headersSent: res.headersSent }));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ method: 'POST', path: '/upload', headers: { 'Content-Length': '1000' }, body: ['a'.repeat(500)] });
    await t.waitFor('got the first half');
    c.abort();
    await t.waitFor('req close');
    await t.waitFor('res close');
};
