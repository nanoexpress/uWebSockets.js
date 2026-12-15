/* sirv, serve-handler and express-static-gzip in Express: files found at start or at each request, precompressed ones, a single page application,
 * clean URLs, rewrites, redirects, a listing, conditions, ranges and HEAD */
const zlib = require('zlib');
const express = require('express');
const expressStaticGzip = require('express-static-gzip');
const serveHandler = require('serve-handler');
const sirv = require('sirv');

module.exports = async (t) => {
    const script = 'console.log("compressed");\n'.repeat(50);
    t.file('www/index.html', '<h1>index</h1>');
    t.file('www/about.html', '<h1>about</h1>');
    t.file('www/blog/index.html', '<h1>blog</h1>');
    t.file('www/blog/first post.html', '<h1>first</h1>');
    t.file('www/blog/hello.html', '<h1>hello</h1>');
    t.file('www/app.js', script);
    /* stored, not compressed: the same bytes with the zlib of any engine */
    t.file('www/app.js.gz', zlib.gzipSync(script, { level: 0 }));
    t.file('www/app.js.br', Buffer.from('not decoded here'));
    t.file('www/.hidden', 'hidden');
    const root = `${t.dir}/www`;
    const app = express();
    app.use('/sirv', sirv(root, { maxAge: 60, immutable: true, gzip: true, etag: true, single: true, setHeaders: (res, path) => res.setHeader('X-Path', path) }));
    app.use('/dev', sirv(root, { dev: true, etag: true, dotfiles: true }));
    app.use('/gzip', expressStaticGzip(root, { enableBrotli: true, orderPreference: ['gz'], serveStatic: { maxAge: '1d', setHeaders: (res) => res.setHeader('X-Static', 'gzip') } }));
    app.use('/serve', (req, res) => serveHandler(req, res, {
        public: root, cleanUrls: true, etag: false, trailingSlash: false, symlinks: false,
        rewrites: [{ source: '/posts/**', destination: '/blog/hello.html' }], redirects: [{ source: '/old', destination: '/about', type: 302 }],
        headers: [{ source: '**/*.js', headers: [{ key: 'Cache-Control', value: 'max-age=7200' }] }],
    }));
    app.use((req, res) => res.status(404).send(`end of the application: ${req.url}`));
    await t.listen(app);

    const gzip = { 'Accept-Encoding': 'gzip' };
    for (const path of ['/sirv/', '/sirv/about', '/sirv/blog', '/sirv/app.js', '/sirv/client/route', '/sirv/none.js', '/sirv/blog/first%20post']) await t.request({ path });
    const { headers } = await t.request({ path: '/sirv/app.js', headers: gzip });
    await t.request({ path: '/sirv/app.js', headers: { ...gzip, 'If-None-Match': headers.etag } });
    for (const Range of ['bytes=0-9', 'bytes=5-', 'bytes=100000-']) await t.request({ path: '/sirv/app.js', headers: { Range } });
    await t.request({ method: 'HEAD', path: '/sirv/about' });
    for (const path of ['/dev/about', '/dev/.hidden', '/dev/../secret', '/dev/none']) await t.request({ path });
    t.file('www/new.html', '<h1>new</h1>');
    await t.request({ path: '/dev/new' });
    await t.request({ path: '/sirv/new' });

    await t.request({ path: '/gzip/app.js', headers: gzip });
    await t.request({ path: '/gzip/app.js', headers: { ...gzip, Range: 'bytes=0-9' } });
    await t.request({ path: '/gzip/app.js' });
    await t.request({ path: '/gzip/', headers: gzip });
    await t.request({ path: '/gzip/none', headers: gzip });

    for (const path of ['/serve', '/serve/about', '/serve/about.html', '/serve/about/', '/serve/blog', '/serve/blog/first%20post', '/serve/posts/hello', '/serve/old', '/serve/app.js', '/serve/none']) await t.request({ path });
    await t.request({ path: '/serve/app.js', headers: { Range: 'bytes=0-9' } });
    await t.request({ path: '/serve/none', headers: { Accept: 'application/json' } });
};
