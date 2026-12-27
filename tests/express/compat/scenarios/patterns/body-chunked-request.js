/* Chunked request bodies: through express.json, express.text and read by hand */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/json', express.json(), (req, res) => res.json({ body: req.body, te: req.headers['transfer-encoding'], cl: req.headers['content-length'] }));
    app.post('/text', express.text(), (req, res) => res.send(`[${req.body}]`));
    app.post('/raw', (req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (s) => { body += s; });
        req.on('end', () => res.send(body.toUpperCase()));
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/json', chunked: true, headers: { 'Content-Type': 'application/json' }, body: ['{"a":', { delay: 10 }, '[1,2', ',3]}'] });
    await t.request({ method: 'POST', path: '/text', chunked: true, headers: { 'Content-Type': 'text/plain' }, body: ['hello ', 'world'] });
    await t.request({ method: 'POST', path: '/raw', chunked: true, body: ['é', 'ü', { delay: 5 }, 'ß'] });
    await t.request({ method: 'POST', path: '/raw', chunked: true, body: [] });
};
