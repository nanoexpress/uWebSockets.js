/* Nested routers three deep: baseUrl, originalUrl, path, url and params at each level */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const where = (label) => (req, res, next) => {
        t.record(label, { baseUrl: req.baseUrl, originalUrl: req.originalUrl, path: req.path, url: req.url, params: req.params });
        next();
    };
    const inner = express.Router({ mergeParams: true });
    inner.use(where('inner use'));
    inner.get('/leaf/:leaf', where('inner route'), (req, res) => res.json(req.params));
    const middle = express.Router({ mergeParams: true });
    middle.use(where('middle use'));
    middle.use('/inner', inner);
    const outer = express.Router();
    outer.use('/:org/middle', middle);
    app.use(where('app use'));
    app.use('/outer', outer);
    await t.listen(app);
    await t.request({ path: '/outer/acme/middle/inner/leaf/42?x=1' });
    await t.request({ path: '/outer/acme/middle/inner/nope' });
};
