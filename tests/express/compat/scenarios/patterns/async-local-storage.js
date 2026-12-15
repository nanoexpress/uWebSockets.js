/* AsyncLocalStorage set in one middleware and read later: sync, after await, after body parsing, in events */
const { AsyncLocalStorage } = require('async_hooks');
const express = require('express');

module.exports = async (t) => {
    const store = new AsyncLocalStorage();
    const app = express();
    let n = 0;
    app.use((req, res, next) => store.run({ id: ++n }, next));
    app.use((req, res, next) => {
        t.record('next middleware', store.getStore());
        next();
    });
    app.post('/', express.json(), async (req, res) => {
        t.record('after json body', store.getStore());
        await new Promise((resolve) => setTimeout(resolve, 2));
        t.record('after await', store.getStore());
        res.on('finish', () => t.record('in finish', store.getStore()));
        res.json(req.body);
    });
    app.get('/', (req, res) => {
        setImmediate(() => {
            t.record('in setImmediate', store.getStore());
            res.end();
        });
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ method: 'POST', path: '/', headers: { 'Content-Type': 'application/json' }, body: ['{"a"', { delay: 10 }, ':1}'] });
    await c.response();
    await t.waitFor('in finish');
    await t.request({ path: '/' });
};
