/* Internals that npm middleware reaches for: _header, _implicitHeader, _headerSent, getHeaders' prototype */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/implicit', (req, res) => {
        res.setHeader('X-Before', 'yes');
        t.record('_header before', res._header);
        res._implicitHeader();
        t.record('_header after _implicitHeader', typeof res._header === 'string' ? res._header.split('\r\n')[0] : res._header);
        t.record('headersSent', res.headersSent);
        res.end('implicit');
    });
    app.get('/header-text', (req, res) => {
        res.status(201).set({ 'X-One': '1', 'Content-Type': 'text/plain' });
        res.end('text');
        const lines = typeof res._header === 'string' ? res._header.split('\r\n').filter((line) => !/^date:/i.test(line)) : res._header;
        t.record('_header after end', lines);
    });
    app.get('/getHeaders', (req, res) => {
        res.set('X-A', 'a');
        const headers = res.getHeaders();
        t.record('getHeaders prototype', Object.getPrototypeOf(headers) === null ? 'null' : 'object');
        t.record('getHeaders is a copy', headers !== res.getHeaders());
        headers['x-added'] = 'not really';
        t.record('getHeader x-added', res.getHeader('x-added'));
        res.end();
    });
    await t.listen(app);
    for (const path of ['/implicit', '/header-text', '/getHeaders']) await t.request({ path });
};
