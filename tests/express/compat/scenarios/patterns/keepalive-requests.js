/* Several requests one after the other on one keep-alive connection, with bodies and errors */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'test');
    let previous = null;
    let n = 0;
    app.use((req, res, next) => {
        t.record(`${req.method} ${req.url}: same socket object as the previous request`, req.socket === previous);
        previous = req.socket;
        next();
    });
    app.use(express.json());
    app.get('/count', (req, res) => res.json({ n: ++n }));
    app.post('/echo', (req, res) => res.json(req.body));
    app.get('/fail', () => { throw new Error('nope'); });
    await t.listen(app);
    const c = t.connect();
    for (const spec of [
        { path: '/count' },
        { method: 'POST', path: '/echo', headers: { 'Content-Type': 'application/json' }, body: '{"x":1}' },
        { path: '/missing' },
        { path: '/fail' },
        { path: '/count' },
    ]) {
        c.send(spec);
        await c.response();
    }
    c.end();
    await c.closed();
};
