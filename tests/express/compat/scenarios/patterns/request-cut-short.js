/* A client that shuts its side down in the middle of a request: the 400 it can still read, unless an answer has begun,
 * and what the request and the response tell */
const express = require('express');

const HOST = 'Host: compat.test\r\n';
const upload = (path) => `POST ${path} HTTP/1.1\r\n${HOST}Content-Length: 50\r\n\r\nshort`;

module.exports = async (t) => {
    const app = express();
    app.use((req, res, next) => {
        const events = [];
        for (const event of ['aborted', 'end', 'error', 'close']) req.on(event, () => events.push(`req ${event}`));
        for (const event of ['finish', 'close']) res.on(event, () => events.push(`res ${event}`));
        let left = 2;
        const closed = () => {
            if (--left === 0) t.record(req.url, { events: events.sort(), complete: req.complete, aborted: req.aborted, destroyed: req.destroyed });
        };
        req.on('close', closed);
        res.on('close', closed);
        next();
    });
    app.post('/early', (req, res) => res.send('early'));
    app.post('/begun', (req, res) => {
        res.write('begun');
        req.resume();
    });
    app.post('/head', (req, res) => {
        res.writeHead(200, { 'X-A': 'b' });
        req.resume();
    });
    app.use(express.text({ type: () => true }), (req, res) => res.send(`${req.method} ${req.url} ${JSON.stringify(req.body)}`));
    app.use((err, req, res, next) => {
        t.record('error', { type: err.type, code: err.code, message: err.message });
        next(err);
    });
    await t.listen(app);

    for (const bytes of [
        '',
        '\r\n',
        'G',
        'GET / HT',
        `GET / HTTP/1.1\r\n${HOST}`,
        `GET /whole HTTP/1.1\r\n${HOST}\r\n`,
        upload('/body'),
        `POST /nothing HTTP/1.1\r\n${HOST}Content-Length: 50\r\n\r\n`,
        `POST /close HTTP/1.1\r\n${HOST}Connection: close\r\nContent-Length: 50\r\n\r\nshort`,
        `POST /chunk HTTP/1.1\r\n${HOST}Transfer-Encoding: chunked\r\n\r\n5\r\nhel`,
        `POST /chunks HTTP/1.1\r\n${HOST}Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n`,
        `POST /trailers HTTP/1.1\r\n${HOST}Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\nX-A: b\r\n`,
        upload('/begun'),
        upload('/head'),
    ]) {
        const c = t.connect();
        c.write(bytes);
        await t.sleep(20);
        c.end();
        await c.response();
        await c.closed();
        await t.sleep(10);
    }

    /* behind an answer: the 400 comes after it */
    for (const bytes of [`GET /first HTTP/1.1\r\n${HOST}\r\nGET / HT`, `GET /first HTTP/1.1\r\n${HOST}\r\n${upload('/second')}`, upload('/early')]) {
        const c = t.connect();
        c.write(bytes);
        await c.response();
        c.end();
        await c.response();
        await c.closed();
        await t.sleep(10);
    }
};
