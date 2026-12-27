/* express-mung: res.json bodies rewritten, headers added before they go, and written text transformed */
const mung = require('express-mung');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(mung.json((body, req) => {
        if (body && typeof body === 'object') body.munged = req.path;
        return body;
    }));
    app.use(mung.headers((req, res) => res.set('X-Munged-Headers', 'yes')));
    app.use(mung.write((chunk) => (typeof chunk === 'string' ? chunk.toUpperCase() : chunk)));
    app.get('/json', (req, res) => res.json({ a: 1 }));
    app.get('/null', (req, res) => res.json(null));
    app.get('/error', (req, res) => res.status(500).json({ error: 'kept' }));
    app.get('/text', (req, res) => {
        res.write('lower case');
        res.end();
    });
    await t.listen(app);
    for (const path of ['/json', '/null', '/error', '/text']) await t.request({ path });
};
