/* HEAD on GET routes, on an explicit app.head route, with res.send, res.json, streams and files */
const fs = require('fs');
const express = require('express');

module.exports = async (t) => {
    const file = t.file('file.txt', 'file content\n');
    const app = express();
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
    app.head('/explicit', (req, res) => res.set('X-Head', 'yes').end());
    app.get('/explicit', (req, res) => res.send('get body'));
    app.get('/length', (req, res) => {
        res.set('Content-Length', '42');
        res.end();
    });
    await t.listen(app);
    for (const path of ['/send', '/json', '/stream', '/file', '/explicit', '/length', '/missing']) {
        await t.request({ method: 'HEAD', path });
    }
};
