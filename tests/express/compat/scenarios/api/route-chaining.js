/* app.route chains, route.all, several handlers per method, and arrays of handlers */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const stamp = (name) => (req, res, next) => { res.append('X-Trace', name); next(); };
    app.route('/book')
        .all(stamp('all'))
        .get(stamp('get-1'), [stamp('get-2'), stamp('get-3')], (req, res) => res.send('get book'))
        .post((req, res) => res.status(201).send('created'))
        .put((req, res) => res.send('put'));
    app.use(stamp('global'), [[stamp('nested-array')]]);
    app.get('/after', (req, res) => res.send('after'));
    await t.listen(app);
    for (const [method, path] of [['GET', '/book'], ['POST', '/book'], ['PUT', '/book'], ['DELETE', '/book'], ['GET', '/after']]) await t.request({ method, path });
};
