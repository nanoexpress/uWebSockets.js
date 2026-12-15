/* res.location and res.redirect with URLs to encode: spaces, unicode, encoded, invalid percents, quotes, hosts */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const urls = ['/a b', '/ü/é?q=ñ&x=a b', '/already%20encoded', '/bad%zzpercent', '/"quoted"<>', 'http://例え.テスト/パス', '//protocol-relative',
        '/path#frag ment', 'relative/path', '/%E2%82%AC'];
    app.get('/location/:i', (req, res) => res.location(urls[req.params.i]).sendStatus(200));
    app.get('/redirect/:i', (req, res) => res.redirect(urls[req.params.i]));
    await t.listen(app);
    for (let i = 0; i < urls.length; i++) await t.request({ path: `/location/${i}` });
    for (let i = 0; i < urls.length; i++) await t.request({ path: `/redirect/${i}`, headers: { Accept: i % 2 ? 'text/html' : 'text/plain' } });
};
