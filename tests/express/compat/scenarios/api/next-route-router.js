/* next('route') skips to the next route, next('router') leaves the router */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/user/:id', (req, res, next) => {
        if (req.params.id === '0') return next('route');
        next();
    }, (req, res) => res.send(`regular user ${req.params.id}`));
    app.get('/user/:id', (req, res) => res.send('special user 0'));
    const router = express.Router();
    router.use((req, res, next) => {
        if (!req.headers['x-auth']) return next('router');
        next();
    });
    router.get('/secret', (req, res) => res.send('secret'));
    app.use('/admin', router);
    app.use('/admin', (req, res) => res.status(401).send('left the router'));
    await t.listen(app);
    await t.request({ path: '/user/5' });
    await t.request({ path: '/user/0' });
    await t.request({ path: '/admin/secret' });
    await t.request({ path: '/admin/secret', headers: { 'X-Auth': '1' } });
};
