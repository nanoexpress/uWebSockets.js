/* res.shouldKeepAlive = false: the response says Connection: close and the connection closes, whatever writes it, unless the application sets Connection itself */
const express = require('express');
const { Readable } = require('stream');

module.exports = async (t) => {
    const app = express();
    app.use((req, res, next) => {
        t.record(`${req.url} before`, res.shouldKeepAlive);
        res.shouldKeepAlive = false;
        t.record(`${req.url} after`, res.shouldKeepAlive);
        next();
    });
    app.get('/send', (req, res) => res.send('sent'));
    app.get('/end', (req, res) => res.end());
    app.get('/head', (req, res) => {
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('written');
    });
    app.get('/parts', (req, res) => {
        res.write('one ');
        setTimeout(() => res.end('two'), 5);
    });
    app.get('/stream', (req, res) => Readable.from([Buffer.from('a'), Buffer.from('b')]).pipe(res));
    app.get('/file', (req, res) => res.sendFile(t.file('page.html', '<p>page</p>')));
    app.get('/status', (req, res) => res.sendStatus(204));
    app.get('/large', (req, res) => res.send(Buffer.alloc(200000, 'x')));
    app.get('/keeps', (req, res) => res.set('Connection', 'keep-alive').send('kept'));
    app.get('/again', (req, res) => {
        res.shouldKeepAlive = true;
        res.send('kept');
    });
    app.get('/fails', () => {
        throw Object.assign(new Error('failed'), { stack: 'failed' });
    });
    await t.listen(app);
    for (const path of ['/send', '/end', '/head', '/parts', '/stream', '/file', '/status', '/large', '/keeps', '/again', '/fails', '/none']) {
        const connection = t.connect();
        connection.send({ path });
        await connection.response();
        await connection.closed(100);
        connection.abort();
    }
    await t.request({ method: 'HEAD', path: '/send' });
};
