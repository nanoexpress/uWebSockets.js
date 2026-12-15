/* A body read by hand with 'data' and 'end', sent in pieces with delays */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/', (req, res) => {
        const parts = [];
        t.record('before reading', { complete: req.complete, readable: req.readable, readableEnded: req.readableEnded });
        req.on('data', (chunk) => parts.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(parts).toString();
            t.record('end', { body, complete: req.complete, readableEnded: req.readableEnded });
            res.send(`got ${body.length} bytes`);
        });
        req.on('close', () => t.record('req close'));
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/', headers: { 'Content-Type': 'text/plain' }, body: ['first ', { delay: 20 }, 'second ', { delay: 20 }, 'third'] });
    await t.waitFor('req close');
};
