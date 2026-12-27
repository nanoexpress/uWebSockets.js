/* A chunked request with trailers: req.trailers and req.rawTrailers once the body has ended */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/', (req, res) => {
        t.record('trailers before end', req.trailers);
        req.resume();
        req.on('end', () => {
            t.record('trailers after end', { trailers: req.trailers, raw: req.rawTrailers });
            res.end('ok');
        });
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/', chunked: true, headers: { Trailer: 'X-Checksum' }, body: ['abc', 'def'], trailers: { 'X-Checksum': 'abc123' } });
};
