/* The request helpers: get, is, accepts*, range, fresh/stale, xhr, query, params, cookies absent */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use((req, res) => res.json({
        get: req.get('Content-Type'),
        headerAlias: req.header('x-custom'),
        is: [req.is('json'), req.is('application/*'), req.is(['html', 'json']), req.is('text')],
        accepts: [req.accepts(), req.accepts('html'), req.accepts(['json', 'html']), req.accepts('image/png')],
        charsets: req.acceptsCharsets('utf-8', 'iso-8859-1'),
        encodings: req.acceptsEncodings(),
        languages: [req.acceptsLanguages(), req.acceptsLanguages('fr', 'en')],
        fresh: req.fresh,
        stale: req.stale,
        xhr: req.xhr,
        query: req.query,
        path: req.path,
        protocol: req.protocol,
        secure: req.secure,
        cookies: req.cookies,
        signedCookies: req.signedCookies,
    }));
    await t.listen(app);
    await t.request({
        method: 'POST', path: '/a?b=1',
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Custom': 'c', Accept: 'application/json;q=0.9, text/html', 'Accept-Charset': 'iso-8859-1', 'Accept-Encoding': 'gzip, br;q=0.5', 'Accept-Language': 'en-US, fr;q=0.8', 'X-Requested-With': 'XMLHttpRequest' },
        body: '{}',
    });
    await t.request({ path: '/plain' });
    await t.request({ path: '/cond', headers: { 'If-None-Match': 'W/"x"' } });
};
