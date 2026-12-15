/* app.param and router.param: called once per request and value, in order, with errors */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.param('id', (req, res, next, id, name) => {
        t.record('param id', { id, name });
        if (id === 'bad') return next(new Error('bad id'));
        req.loaded = `item-${id}`;
        next();
    });
    app.param(['a', 'b'], (req, res, next, value, name) => {
        t.record(`param ${name}`, value);
        next();
    });
    app.get('/items/:id', (req, res, next) => next());
    app.get('/items/:id', (req, res) => res.send(req.loaded));
    app.get('/pair/:a/:b', (req, res) => res.json(req.params));
    const router = express.Router();
    router.param('slug', (req, res, next, slug) => {
        req.slug = slug.toUpperCase();
        next();
    });
    router.get('/:slug', (req, res) => res.send(req.slug));
    app.use('/r', router);
    app.use((err, req, res, next) => res.status(400).send(err.message));
    await t.listen(app);
    for (const path of ['/items/5', '/items/bad', '/pair/x/y', '/r/hello']) await t.request({ path });
};
