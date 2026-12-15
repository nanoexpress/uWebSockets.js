/* express-rate-limit with a key generator, skip, a handler, and counting only failed requests */
const { rateLimit } = require('express-rate-limit');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(rateLimit({
        windowMs: 60000,
        limit: 2,
        keyGenerator: (req) => req.get('X-Api-Key') || 'anonymous',
        skip: (req) => req.path === '/health',
        skipSuccessfulRequests: true,
        handler: (req, res, next, options) => res.status(options.statusCode).json({ limited: true, key: req.get('X-Api-Key'), limit: req.rateLimit.limit, used: req.rateLimit.used }),
        standardHeaders: 'draft-6',
        validate: false,
    }));
    app.get('/health', (req, res) => res.send('healthy'));
    app.get('/ok', (req, res) => res.send('ok'));
    app.get('/fail', (req, res) => res.status(400).send('bad'));
    await t.listen(app);
    const key = (k) => ({ 'X-Api-Key': k });
    for (let i = 0; i < 3; i++) await t.request({ path: '/ok', headers: key('a') });
    for (let i = 0; i < 3; i++) await t.request({ path: '/fail', headers: key('b') });
    await t.request({ path: '/ok', headers: key('b') });
    await t.request({ path: '/health', headers: key('b') });
    await t.request({ path: '/fail', headers: key('c') });
};
