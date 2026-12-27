/* express-rate-limit with a key generator, a custom handler, requestPropertyName, and resetKey */
const { rateLimit } = require('express-rate-limit');
const express = require('express');

module.exports = async (t) => {
    const limiter = rateLimit({
        windowMs: 60000,
        limit: 1,
        keyGenerator: (req) => req.headers['x-user'] || 'anonymous',
        requestPropertyName: 'quota',
        handler: (req, res, next, options) => res.status(options.statusCode).json({ limited: req.headers['x-user'], used: req.quota.used, remaining: req.quota.remaining }),
        validate: false,
    });
    const app = express();
    app.get('/reset', (req, res) => {
        limiter.resetKey(req.headers['x-user']);
        res.send('reset');
    });
    app.use(limiter);
    app.get('/', (req, res) => res.json({ remaining: req.quota.remaining }));
    await t.listen(app);
    for (const user of ['ada', 'ada', 'bob', 'ada']) await t.request({ path: '/', headers: { 'X-User': user } });
    await t.request({ path: '/reset', headers: { 'X-User': 'ada' } });
    await t.request({ path: '/', headers: { 'X-User': 'ada' } });
};
