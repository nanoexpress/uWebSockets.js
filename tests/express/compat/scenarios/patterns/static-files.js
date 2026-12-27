/* express.static: index files, directory redirects, dotfiles, conditional and HEAD requests, options */
const express = require('express');

module.exports = async (t) => {
    t.file('public/index.html', '<h1>home</h1>');
    t.file('public/style.css', 'body { color: red }');
    t.file('public/docs/readme.txt', 'read me');
    t.file('public/.hidden', 'secret');
    t.file('public/data.json', '{"a":1}');
    t.file('public/café.txt', 'accented');
    const app = express();
    app.use(express.static('public', { maxAge: '1h', setHeaders: (res, path) => res.setHeader('X-Static', path.split('/').pop()) }));
    app.use('/immutable', express.static('public', { immutable: true, maxAge: 1000, etag: false, lastModified: false, index: false }));
    app.use('/strict', express.static('public', { fallthrough: false, dotfiles: 'allow', redirect: false }));
    app.use((req, res) => res.status(404).send('fell through'));
    await t.listen(app);
    const css = await t.request({ path: '/style.css' });
    for (const path of ['/', '/docs', '/docs/', '/.hidden', '/data.json', '/caf%C3%A9.txt', '/missing.txt', '/immutable/style.css', '/immutable/', '/strict/.hidden', '/strict/missing', '/strict/docs', '/../etc/passwd', '/%2e%2e/x']) {
        await t.request({ path });
    }
    await t.request({ path: '/style.css', headers: { 'If-None-Match': css.headers.etag } });
    await t.request({ path: '/style.css', headers: { 'If-Modified-Since': css.headers['last-modified'] } });
    await t.request({ method: 'HEAD', path: '/style.css' });
    await t.request({ method: 'POST', path: '/style.css' });
};
