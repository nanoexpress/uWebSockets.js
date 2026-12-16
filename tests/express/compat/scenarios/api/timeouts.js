/* What the timeouts of the server end: a connection that waits for its next request, a response that is not taken, and a
 * request that does not come in, which is answered 408. They are short here, and over within 10 s, as uWS looks every 4 */
const express = require('express');

module.exports = async (t) => {
    const ended = {};
    const app = express();
    app.get('/', (req, res) => res.send('ok'));
    app.get('/late', (req, res) => setTimeout(() => res.send('late'), 3000));
    app.post('/reads', (req, res) => {
        req.on('data', () => {}).on('error', (err) => { ended.reads = err.code; }).on('end', () => res.send('read'));
    });
    app.post('/waits', (req, res) => {
        res.on('close', () => { ended.waits = res.writableFinished; });
    });
    app.post('/begins', (req, res) => {
        res.set('Content-Length', '10').write('begun');
    });
    app.get('/large', (req, res) => res.end(Buffer.alloc(24 * 1024 * 1024)));
    const serve = async (timeouts) => {
        const server = await t.listen(app);
        /* node:http looks every 30 s, unless it is told otherwise before it listens */
        server.connectionsCheckingInterval = 500;
        server.emit('listening');
        return Object.assign(server, timeouts);
    };

    const idle = [];
    for (const timeouts of [{ keepAliveTimeout: 1000 }, { keepAliveTimeout: 0, timeout: 1000 }]) {
        await serve(timeouts);
        const c = t.connect();
        c.send({ path: '/' });
        await c.response();
        idle.push(c);
    }
    t.record('closed before its time', await idle[0].closedWithin(800));

    const server = await serve({ timeout: 1000 });
    const unread = t.connect();
    unread.pause();
    unread.send({ path: '/large' });

    await serve({ headersTimeout: 1000, requestTimeout: 1000 });
    const [silent, head, reads, waits, begins, late] = Array.from({ length: 6 }, () => t.connect());
    const post = (path) => `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nhalf`;
    head.write('GET / HTTP/1.1\r\nHo');
    reads.write(post('/reads'));
    waits.write(post('/waits'));
    begins.write(post('/begins'));
    late.send({ path: '/late' });
    await late.response({ timeout: 5000 });
    const kept = t.connect();
    kept.send({ path: '/' });
    await kept.response();
    kept.write('GET / HTTP/1.1\r\nHo');

    for (const c of [silent, head, reads, waits, begins, kept]) {
        const closed = await c.closedWithin(10000);
        await c.response();
        t.record('closed', closed);
    }
    for (const c of idle) await c.closed(10000);
    t.record('requests that were ended', ended);
    /* a client that does not read does not see the end */
    const count = () => new Promise((resolve) => server.getConnections((err, open) => resolve(open)));
    for (let i = 0; i < 100 && (await count()) !== 0; i++) await t.sleep(100);
    t.record('open with a response that is not taken', await count());
};
