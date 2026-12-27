/* Large bodies both ways: a 3 MB response, a 2 MB upload read by hand, and the default JSON limit */
const crypto = require('crypto');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 255;
    app.get('/big', (req, res) => res.type('bin').send(big));
    app.post('/upload', (req, res) => {
        const hash = crypto.createHash('sha1');
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            hash.update(chunk);
        });
        req.on('end', () => res.json({ size, sha1: hash.digest('hex') }));
    });
    app.post('/json', express.json(), (req, res) => res.json({ keys: Object.keys(req.body).length }));
    app.use((err, req, res, next) => res.status(err.status).json({ type: err.type, limit: err.limit, length: err.length }));
    await t.listen(app);
    const r = await t.request({ path: '/big', timeout: 10000 });
    t.record('big body intact', r.body.equals(big));
    await t.request({ method: 'POST', path: '/upload', body: Buffer.alloc(2 * 1024 * 1024, 7), timeout: 10000 });
    const json = JSON.stringify(Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [`k${i}`, i])));
    await t.request({ method: 'POST', path: '/json', headers: { 'Content-Type': 'application/json' }, body: json });
};
