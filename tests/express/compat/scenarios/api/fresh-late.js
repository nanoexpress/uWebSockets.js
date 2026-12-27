/* The 304 of res.send() when the answer comes in a later turn of the loop than the request: behind an express.static()
 * that has no file for the path, and after a wait in which the fields of the request were left alone, read, taken away,
 * added, or put in the place of others */
const express = require('express');

module.exports = async (t) => {
    t.file('public/file.txt', 'a file');
    const app = express();
    app.use('/static', express.static('public'));
    const changes = {
        none: () => {},
        read: (req) => req.headers,
        raw: (req) => req.rawHeaders,
        removed: (req) => delete req.headers['if-none-match'],
        added: (req) => { req.headers['if-none-match'] = '*'; },
        replaced: (req) => { req.headers = { 'if-none-match': '"other"' }; },
    };
    for (const [name, change] of Object.entries(changes)) {
        app.use(`/${name}`, (req, res, next) => setImmediate(() => {
            change(req);
            next();
        }));
    }
    app.use((req, res) => res.send('representation'));
    await t.listen(app);
    const tag = (await t.request({ path: '/' })).headers.etag;
    for (const path of ['/static/missing', ...Object.keys(changes).map((name) => `/${name}`)]) {
        for (const headers of [{}, { 'If-None-Match': tag }, { 'IF-NONE-MATCH': '*' }, { 'If-None-Match': '"other"' }, { 'If-Modified-Since': 'Wed, 01 Jan 2025 00:00:00 GMT' }]) {
            await t.request({ path, headers });
        }
        await t.request({ method: 'POST', path, headers: { 'If-None-Match': tag } });
    }
};
