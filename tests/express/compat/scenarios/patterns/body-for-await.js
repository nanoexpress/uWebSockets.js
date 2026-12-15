/* for await over the request, and the request as an async iterator after a part was read */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.put('/', async (req, res) => {
        let size = 0;
        let chunks = 0;
        for await (const chunk of req) {
            size += chunk.length;
            chunks++;
        }
        t.record('read', { size, sawChunks: chunks > 0, complete: req.complete });
        res.json({ size });
    });
    await t.listen(app);
    await t.request({ method: 'PUT', path: '/', body: 'z'.repeat(100000) });
    await t.request({ method: 'PUT', path: '/', body: '' });
};
