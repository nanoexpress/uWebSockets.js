/* The request the final handler answers at once (a 404, or next(err) before the body): Node's server reads it
 * to its end when the response is out. "end", "close" and onFinished(req) come to what listens, the flags of
 * the stream show it to what looks later, and a listener added after that hears nothing */
const onFinished = require('on-finished');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const flags = (req) => ({ complete: req.complete, readable: req.readable, readableEnded: req.readableEnded, closed: req.closed, destroyed: req.destroyed });
    app.use((req, res, next) => {
        const name = `${req.method} ${req.url}`;
        if ('listen' in req.query) {
            req.on('end', () => t.record(`${name} end`, flags(req)));
            req.on('close', () => t.record(`${name} close`, flags(req)));
            onFinished(req, (err) => t.record(`${name} onFinished(req)`, err ? err.message : null));
        }
        if ('later' in req.query) {
            setTimeout(() => {
                t.record(`${name} later`, flags(req));
                const heard = [];
                req.on('end', () => heard.push('end'));
                req.on('close', () => heard.push('close'));
                onFinished(req, () => heard.push('onFinished(req)'));
                setTimeout(() => t.record(`${name} done`, heard), 30);
            }, 30);
        }
        next();
    });
    app.get('/', (req, res) => res.send('home'));
    app.all('/error', (req, res, next) => next(new Error('before the body')));
    await t.listen(app);
    const done = (method, path) => t.waitFor(`${method} ${path} ${path.includes('listen') ? 'close' : 'done'}`);
    for (const path of ['/missing?listen', '/missing?later', '/error?listen', '/error?later']) {
        await t.request({ path });
        await done('GET', path);
    }
    /* without a length, and with one of 0 */
    for (const [n, headers] of [[1, {}], [2, { 'Content-Length': '0' }]]) {
        for (const path of [`/missing?listen&n=${n}`, `/error?later&n=${n}`]) {
            await t.request({ method: 'POST', path, headers });
            await done('POST', path);
        }
    }
    /* on one connection, with a request after each */
    const c = t.connect();
    for (const path of ['/missing?listen&n=3', '/', '/error?later&n=3', '/']) {
        c.send({ path });
        await c.response();
        if (path !== '/') await done('GET', path);
    }
};
