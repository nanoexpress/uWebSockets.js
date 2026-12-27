/* express-promise-router and express-unless: handlers that return promises, 'next' and 'route'; an authentication skipped by path, method, extension, function */
const PromiseRouter = require('express-promise-router').default;
const { unless } = require('express-unless');
const express = require('express');

module.exports = async (t) => {
    const authenticate = (req, res, next) => {
        if (req.headers.authorization !== 'Bearer ok') return next(Object.assign(new Error('unauthorized'), { status: 401 }));
        req.user = 'ok';
        next();
    };
    authenticate.unless = unless;
    const app = express();
    app.use(authenticate.unless({
        path: ['/public', /^\/assets\//, { url: '/articles', methods: ['GET'] }, { url: /^\/open\/\d+$/ }],
        ext: ['.css', '.js'],
        method: 'OPTIONS',
        custom: async (req) => req.query.skip === 'yes',
    }));

    const router = PromiseRouter({ mergeParams: true });
    router.param('id', async (req, res, next, id) => {
        await t.sleep(1);
        if (id === '0') throw new Error('no item 0');
        req.item = { id, tenant: req.params.tenant };
        next();
    });
    router.use(async (req) => {
        req.steps = [`use ${req.user}`];
        return 'next';
    });
    router.get('/items/:id', async (req) => {
        req.steps.push('first');
        return 'next';
    }, async (req, res) => {
        res.json({ item: req.item, steps: req.steps });
    });
    router.get('/skip', async () => 'route', (req, res) => res.send('not here'));
    router.get('/skip', async (req, res) => res.send('second route'));
    router.get('/reject', () => Promise.reject(Object.assign(new Error('rejected'), { status: 409 })));
    router.get('/throw', async () => {
        throw new Error('thrown');
    });
    router.route('/route').post(express.json(), async (req, res) => res.status(201).json(req.body)).get(async (req, res) => res.send(req.baseUrl));
    router.use(async (err, req, res, next) => {
        if (err.status === 409) {
            res.status(409).send('conflict');
            return;
        }
        throw err;
    });
    app.use('/tenants/:tenant', router);
    app.use((req, res) => res.status(404).send(`end ${req.user}`));
    app.use((err, req, res, next) => res.status(err.status || 500).send(err.message));
    await t.listen(app);
    const ok = { Authorization: 'Bearer ok' };
    for (const path of ['/public', '/public/1', '/assets/a/b', '/articles', '/open/12', '/open/x', '/style.css?v=1', '/private?skip=yes', '/private']) await t.request({ path });
    await t.request({ method: 'POST', path: '/articles' });
    await t.request({ method: 'OPTIONS', path: '/private' });
    for (const path of ['/tenants/7/items/1', '/tenants/7/items/0', '/tenants/7/skip', '/tenants/7/reject', '/tenants/7/throw', '/tenants/7/route', '/tenants/7/none']) await t.request({ path, headers: ok });
    await t.request({ method: 'POST', path: '/tenants/7/route', headers: { ...ok, 'Content-Type': 'application/json' }, body: '{"a":1}' });
};
