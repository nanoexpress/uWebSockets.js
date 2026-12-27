/* Reading the request with 'readable' and req.read(size), and listening only after it arrived */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/read', (req, res) => {
        const parts = [];
        req.on('readable', () => {
            let chunk;
            while ((chunk = req.read()) !== null) parts.push(chunk);
        });
        req.on('end', () => res.send(`read ${Buffer.concat(parts).toString('hex')}`));
    });
    app.post('/sized', (req, res) => {
        const pieces = [];
        req.on('readable', () => {
            let chunk;
            while ((chunk = req.read(3)) !== null) pieces.push(chunk.toString());
        });
        req.on('end', () => res.json(pieces));
    });
    app.post('/late', (req, res) => {
        setTimeout(() => {
            const chunks = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.on('end', () => res.send(`late ${Buffer.concat(chunks).toString()} complete=${req.complete}`));
        }, 50);
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/read', body: [Buffer.from([0, 1]), { delay: 20 }, Buffer.from([254, 255])] });
    await t.request({ method: 'POST', path: '/sized', body: 'abcdefgh' });
    await t.request({ method: 'POST', path: '/late', body: 'arrived early' });
};
