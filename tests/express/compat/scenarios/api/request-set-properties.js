/* What Express and a body parser set on a request is not there before they do: middleware asks with in */
const express = require('express');

module.exports = async (t) => {
    const names = ['body', 'route', 'params', 'baseUrl', 'originalUrl', 'next', 'res', 'app', 'session'];
    const look = (label) => (req, res, next) => {
        t.record(`${req.method} ${req.url}: ${label}`, names.filter((name) => name in req));
        next();
    };
    const app = express();
    app.use(look('first'));
    app.get('/plain', look('in the route'), (req, res) => res.send(String(Object.hasOwn(req, 'body'))));
    app.use(express.json(), look('after the parser'));
    app.all('/parsed', look('in the route'), (req, res) => res.json({ body: req.body, own: Object.hasOwn(req, 'body'), route: req.route.path }));
    const router = express.Router();
    router.get('/passed', (req, res, next) => next());
    app.use('/router', router);
    app.use(look('no route answered'), (req, res) => res.status(404).json({ route: req.route?.path ?? null }));
    await t.listen(app);
    await t.request({ path: '/plain' });
    await t.request({ path: '/parsed' });
    await t.request({ method: 'POST', path: '/parsed', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    await t.request({ method: 'POST', path: '/parsed', headers: { 'Content-Type': 'text/plain' }, body: 'text' });
    await t.request({ path: '/router/passed' });
    await t.request({ path: '/none' });
};
