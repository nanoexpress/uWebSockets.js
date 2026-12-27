/* A Connect application inside Express and middleware written for Connect: its own errors and 404, connect-livereload that patches write and end */
const connect = require('connect');
const livereload = require('connect-livereload');
const express = require('express');

module.exports = async (t) => {
    const legacy = connect();
    legacy.use((req, res, next) => {
        t.record('legacy', { url: req.url, originalUrl: req.originalUrl, express: typeof req.get });
        next();
    });
    legacy.use('/hello', (req, res) => {
        res.setHeader('Content-Type', 'text/plain');
        res.end(`hello ${req.url}`);
    });
    legacy.use('/fails', (req, res, next) => next(Object.assign(new Error('legacy failed'), { status: 400 })));
    legacy.use('/throws', () => {
        throw new Error('legacy threw');
    });
    legacy.use('/handled', (req, res, next) => next(new Error('handled')));
    legacy.use('/handled', (err, req, res, next) => {
        res.statusCode = 503;
        res.end(err.message);
    });
    const app = express();
    app.use('/legacy', legacy);
    app.use('/own', (req, res) => legacy(req, res, () => res.status(404).send('back in Express')));
    app.use(livereload({ port: 8081, hostname: 'reload.test' }));
    app.get('/page', (req, res) => res.send('<html><body><p>page</p></body></html>'));
    app.get('/pieces', (req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.write('<html><body>');
        res.write('<p>in pieces</p>');
        setTimeout(() => res.end('</body></html>'), 5);
    });
    app.get('/written', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html', 'X-Written': 'yes' });
        res.end('<html><body>written</body></html>');
    });
    app.get('/data.json', (req, res) => res.json({ html: '<body></body>' }));
    app.get('/file', (req, res) => res.sendFile(t.file('file.html', '<html><body>file</body></html>')));
    app.use((err, req, res, next) => res.status(err.status || 500).send(`Express: ${err.message}`));
    await t.listen(app);
    for (const path of ['/legacy/hello/x?a=1', '/legacy/fails', '/legacy/throws', '/legacy/handled', '/legacy/none', '/own/none']) await t.request({ path });
    for (const path of ['/page', '/pieces', '/written', '/data.json', '/file']) await t.request({ path, headers: { Accept: 'text/html' } });
    await t.request({ path: '/page', headers: { Accept: 'application/json' } });
    await t.request({ method: 'HEAD', path: '/page', headers: { Accept: 'text/html' } });
};
