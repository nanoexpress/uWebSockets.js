/* The 304 of res.send() by method: req.fresh looks at the fields of GET, HEAD and QUERY only, with a status of 2xx;
 * the tag res.send() made, another one, a star, a date (res.send() sets no Last-Modified), empty fields, and the tag
 * in a second If-None-Match after an empty one (the two are read as one, joined). The handlers read no request
 * header themselves. Not HEAD, whose answer has no Date under Bun (known.js) */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.all('/', (req, res) => res.send('representation'));
    app.all('/created', (req, res) => res.status(201).send('representation'));
    app.all('/moved', (req, res) => res.status(301).send('representation'));
    await t.listen(app);
    const tag = (await t.request({ path: '/' })).headers.etag;
    const fields = [
        {},
        { 'If-None-Match': tag },
        { 'If-None-Match': '"other"' },
        { 'If-None-Match': '*' },
        { 'If-Modified-Since': 'Wed, 01 Jan 2025 00:00:00 GMT' },
        { 'If-None-Match': '' },
        { 'If-None-Match': '', 'If-Modified-Since': '' },
        { 'If-None-Match': ['', tag] },
    ];
    for (const method of ['GET', 'QUERY', 'POST', 'PUT', 'DELETE', 'PATCH']) {
        for (const headers of fields) await t.request({ method, path: '/', headers });
    }
    for (const path of ['/created', '/moved']) {
        for (const method of ['GET', 'QUERY']) await t.request({ method, path, headers: { 'If-None-Match': tag } });
    }
};
