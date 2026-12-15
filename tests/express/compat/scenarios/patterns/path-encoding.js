/* Percent-encoded paths: params decoded, invalid escapes, encoded slashes, and req.url/path kept raw */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/p/:value', (req, res) => res.json({ param: req.params.value, url: req.url, path: req.path, originalUrl: req.originalUrl }));
    app.get('/files/*rest', (req, res) => res.json({ rest: req.params.rest, path: req.path }));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ message: err.message, status: err.status }));
    await t.listen(app);
    for (const path of ['/p/a%20b', '/p/caf%C3%A9', '/p/a%2Fb', '/p/%zz', '/p/100%', '/p/a+b?x=%20', '/files/a/b%20c/d', '/P/upper', '/p/%E2%9C%93', '/p/%00']) {
        await t.request({ path });
    }
};
