/* compression with an ETag and a 304, an existing Content-Encoding, HEAD, Vary, and gzip refused by q=0 */
const compression = require('compression');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(compression({ threshold: 0 }));
    const text = 'compress me '.repeat(50);
    app.get('/encoded', (req, res) => res.set('Content-Encoding', 'identity').send(text));
    app.get('/etag', (req, res) => res.set('ETag', '"fixed"').send(text));
    app.get('/vary', (req, res) => res.vary('Origin').send(text));
    await t.listen(app);
    const gzip = { 'Accept-Encoding': 'gzip' };
    await t.request({ path: '/encoded', headers: gzip });
    await t.request({ path: '/etag', headers: gzip });
    await t.request({ path: '/etag', headers: { ...gzip, 'If-None-Match': '"fixed"' } });
    await t.request({ method: 'HEAD', path: '/vary', headers: gzip });
    await t.request({ path: '/vary', headers: { 'Accept-Encoding': 'gzip;q=0, deflate' } });
    await t.request({ path: '/vary', headers: { 'Accept-Encoding': 'identity' } });
};
