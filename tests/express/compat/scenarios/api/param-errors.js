/* app.param callbacks that fail or skip: next(err), a throw, a rejected promise, next('route'), two parameters */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.param('id', (req, res, next, id) => {
        t.record('param id', id);
        if (id === 'bad') return next(Object.assign(new Error('bad id'), { status: 400 }));
        if (id === 'throw') throw new Error('param threw');
        if (id === 'skip') return next('route');
        req.found = `item ${id}`;
        next();
    });
    app.param('async', async (req, res, next, value) => {
        if (value === 'reject') throw Object.assign(new Error('async param rejected'), { status: 422 });
        next();
    });
    app.get('/items/:id', (req, res) => res.send(req.found));
    app.get('/items/:id', (req, res) => res.send('second route'));
    app.get('/a/:async', (req, res) => res.send('async ok'));
    app.get('/two/:id/:other', (req, res) => res.send(`${req.found} and ${req.params.other}`));
    app.use((err, req, res, next) => res.status(err.status || 500).send(`handled: ${err.message}`));
    await t.listen(app);
    for (const path of ['/items/1', '/items/bad', '/items/throw', '/items/skip', '/a/ok', '/a/reject', '/two/7/8']) await t.request({ path });
};
