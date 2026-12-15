/* serve-favicon: the icon, its caching headers, a conditional request, HEAD, other methods */
const favicon = require('serve-favicon');
const express = require('express');

module.exports = async (t) => {
    const icon = t.file('favicon.ico', Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 104, 4]));
    const app = express();
    app.use(favicon(icon, { maxAge: '2d' }));
    app.get('/', (req, res) => res.send('page'));
    await t.listen(app);
    const r = await t.request({ path: '/favicon.ico' });
    await t.request({ path: '/favicon.ico', headers: { 'If-None-Match': r.headers.etag } });
    await t.request({ method: 'HEAD', path: '/favicon.ico' });
    await t.request({ method: 'POST', path: '/favicon.ico' });
    await t.request({ method: 'OPTIONS', path: '/favicon.ico' });
    await t.request({ path: '/favicon.ico?v=2' });
    await t.request({ path: '/' });
};
