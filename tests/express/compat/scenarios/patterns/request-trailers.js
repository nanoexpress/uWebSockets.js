/* The trailer fields of a chunked request as applications read them: raw, joined and distinct, asked for before and after
 * the end, behind a body parser, of several requests on a connection, and of one answered before its body came. Those that
 * Node refuses, and how many it takes */
const express = require('express');

const HEAD = 'Host: compat.test\r\nTransfer-Encoding: chunked\r\n';
const post = (path, section, more = '') => `POST ${path} HTTP/1.1\r\n${HEAD}${more}\r\n3\r\nabc\r\n0\r\n${section}\r\n`;

module.exports = async (t) => {
    const app = express();
    const seen = (req) => ({ trailers: req.trailers, distinct: req.trailersDistinct, raw: req.rawTrailers, complete: req.complete, headers: req.headers['x-sum'] });
    app.post('/early', (req, res) => {
        const { trailers, rawTrailers, trailersDistinct } = req;
        trailers.mine = 'kept';
        req.on('data', () => t.record('at data', seen(req)));
        req.on('end', () => {
            t.record('early', { trailers, rawTrailers, distinct: trailersDistinct, same: trailers === req.trailers, now: req.rawTrailers });
            res.end('early');
        });
    });
    app.post('/answered', (req, res) => {
        res.send('answered');
        req.on('end', () => t.record('answered', seen(req)));
        req.resume();
    });
    app.post('/set', (req, res) => {
        req.trailers = { own: 'yes' };
        req.resume().on('end', () => res.json({ trailers: req.trailers, raw: req.rawTrailers }));
    });
    app.use(express.text({ type: () => true }), (req, res) => res.json({ body: req.body, ...seen(req) }));
    await t.listen(app);

    for (const section of [
        '',
        'X-Sum: 1\r\n',
        'X-SUM: 1\r\nx-sum: 2\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\nCookie: c\r\nCookie: d\r\nContent-Type: a\r\nContent-Type: b\r\n',
        'Empty:\r\nTabs:\t a \t b \t\r\nLatin: \xe9\r\n',
        '__proto__: x\r\nconstructor: y\r\n',
        'Host: other\r\nConnection: keep-alive\r\n',
        'Trailer: X\r\nX-Sum: 1\r\n',
        'a:b\r\n'.repeat(1000),
    ]) {
        const c = t.connect();
        c.write(Buffer.from(post('/', section) + 'GET /next HTTP/1.1\r\nHost: compat.test\r\n\r\n', 'latin1'));
        await c.response();
        await c.response();
        c.abort();
    }
    for (const path of ['/early', '/answered', '/set']) {
        const c = t.connect();
        const bytes = post(path, 'X-Sum: 1\r\nX-Sum: 2\r\n', 'X-Sum: of the head\r\nTrailer: X-Sum\r\n');
        /* the section in pieces */
        c.write(bytes.slice(0, -25));
        await t.sleep(10);
        c.write(bytes.slice(-25, -4));
        await t.sleep(10);
        c.write(bytes.slice(-4));
        await c.response();
        await t.sleep(20);
        c.write(post('/', ''));
        await c.response();
        c.abort();
    }
    for (const section of ['Content-Length: 3\r\n', 'Transfer-Encoding: chunked\r\n', 'a: \x7f\r\n', 'a : b\r\n', 'a: b\r\n c\r\n', 'a:b\r\n'.repeat(1001), `a: ${'b'.repeat(17000)}\r\n`]) {
        const c = t.connect();
        c.write(Buffer.from(post('/', section), 'latin1'));
        await c.response();
        await c.closed();
    }
    /* one that came without, sent in a way that has no room for them */
    await t.request({ method: 'POST', path: '/', body: 'abc' });
    await t.request({ path: '/' });
};
