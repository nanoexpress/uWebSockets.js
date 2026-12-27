/* HEAD made GET by a middleware, to use the GET routes: node:http sends no body still, as it decides when the
 * request comes in. A GET after each on the same connection shows a body that was sent anyway. And GET made
 * HEAD: Express's send() leaves the body out by req.method and node:http sends the length it set, so the client
 * waits for a body that does not come until the connection closes */
const express = require('express');

module.exports = async (t) => {
    const file = t.file('file.txt', 'file content\n');
    const app = express();
    app.use((req, res, next) => {
        if (req.method === 'HEAD') req.method = 'GET';
        else if (req.url.startsWith('/head/')) req.method = 'HEAD';
        next();
    });
    app.get('/send', (req, res) => {
        t.record('method seen by GET route', req.method);
        res.send('hello world');
    });
    app.get('/json', (req, res) => res.json({ a: 1 }));
    app.get('/stream', (req, res) => {
        res.type('text');
        res.write('part');
        res.end('end');
    });
    app.get('/file', (req, res) => res.sendFile(file));
    app.get('/end', (req, res) => res.end('no length'));
    app.get('/next', (req, res) => res.send('next'));
    app.get('/head/send', (req, res) => res.send('hello world'));
    app.get('/head/json', (req, res) => res.json({ a: 1 }));
    app.get('/head/file', (req, res) => res.sendFile(file));
    app.get('/head/end', (req, res) => res.end('no length'));
    await t.listen(app);
    const c = t.connect();
    for (const path of ['/send', '/json', '/stream', '/file', '/end', '/missing']) {
        c.send({ method: 'HEAD', path });
        await c.response();
        c.send({ path: '/next' });
        await c.response();
    }
    for (const path of ['/head/send', '/head/json', '/head/file', '/head/end']) await t.request({ path, headers: { Connection: 'close' } });
};
