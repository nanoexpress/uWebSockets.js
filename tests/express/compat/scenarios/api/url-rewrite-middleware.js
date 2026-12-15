/* Middleware that rewrites req.url before routing: what routes see, and what originalUrl and baseUrl keep */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res, next) => {
        if (req.url.startsWith('/old/')) req.url = req.url.replace('/old/', '/new/');
        if (req.url === '/strip-query?x=1') req.url = '/strip-query';
        next();
    });
    const show = (req, res) => res.json({ url: req.url, originalUrl: req.originalUrl, path: req.path, query: req.query, baseUrl: req.baseUrl });
    app.get('/new/:name', show);
    app.get('/strip-query', show);
    const sub = express.Router();
    sub.use((req, res, next) => {
        req.url = `/inner${req.url}`;
        next();
    });
    sub.get('/inner/x', show);
    app.use('/mount', sub);
    app.get('/mount/y', (req, res) => res.json({ fellThrough: req.url }));
    await t.listen(app);
    for (const path of ['/old/thing?y=2', '/strip-query?x=1', '/mount/x', '/mount/y']) await t.request({ path });
};
