/* compression on a streamed answer: res.flush pushes each part out at once, as event streams need */
const compression = require('compression');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(compression());
    let next;
    app.get('/events', (req, res) => {
        res.set('Content-Type', 'text/event-stream');
        t.record('flush is a function', typeof res.flush);
        let n = 0;
        next = () => {
            res.write(`data: event ${++n}\n\n`);
            res.flush();
            if (n === 3) res.end();
        };
        next();
    });
    app.get('/pieces', (req, res) => {
        res.type('text');
        res.write('x'.repeat(3000));
        setTimeout(() => {
            res.write('y'.repeat(3000));
            res.end('z'.repeat(3000));
        }, 10);
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/events', headers: { 'Accept-Encoding': 'gzip' } });
    await t.waitFor('flush is a function');
    await t.sleep(30);
    next();
    await t.sleep(30);
    next();
    await c.response();
    await t.request({ path: '/pieces', headers: { 'Accept-Encoding': 'deflate' } });
};
