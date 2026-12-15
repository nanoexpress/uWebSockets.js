/* HTTP/1.0 clients: with and without Host, with keep-alive, and a streamed response to them */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.json({ version: req.httpVersion, major: req.httpVersionMajor, minor: req.httpVersionMinor, host: req.headers.host }));
    app.get('/stream', (req, res) => {
        res.write('a');
        res.end('b');
    });
    await t.listen(app);
    await t.request({ version: '1.0', path: '/' });
    await t.request({ version: '1.0', path: '/', host: null });
    await t.request({ version: '1.0', path: '/stream' });
    const c = t.connect();
    c.send({ version: '1.0', path: '/', headers: { Connection: 'keep-alive' } });
    await c.response();
    c.send({ version: '1.0', path: '/', headers: { Connection: 'keep-alive' } });
    await c.response();
};
