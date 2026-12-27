/* rate-limiter-flexible in the middleware its documentation has: by address, a burst, a login that is blocked after failures, a queue, its fields */
const { BurstyRateLimiter, RateLimiterMemory, RateLimiterQueue } = require('rate-limiter-flexible');
const express = require('express');

module.exports = async (t) => {
    const byAddress = new RateLimiterMemory({ keyPrefix: 'all', points: 3, duration: 10, blockDuration: 5 });
    const bursty = new BurstyRateLimiter(new RateLimiterMemory({ points: 1, duration: 5 }), new RateLimiterMemory({ keyPrefix: 'burst', points: 2, duration: 20 }));
    const failures = new RateLimiterMemory({ keyPrefix: 'login', points: 2, duration: 60, blockDuration: 600 });
    const queue = new RateLimiterQueue(new RateLimiterMemory({ points: 100, duration: 1 }), { maxQueueSize: 10 });
    const limit = (limiter, key = (req) => req.ip) => (req, res, next) => limiter.consume(key(req)).then((state) => {
        res.set({ 'X-RateLimit-Remaining': state.remainingPoints, 'X-RateLimit-Reset': new Date(Date.now() + state.msBeforeNext).toISOString(), 'X-Consumed': state.consumedPoints });
        next();
    }, (refused) => {
        if (refused instanceof Error) return next(refused);
        res.set('Retry-After', String(Math.round(refused.msBeforeNext / 1000) || 1));
        res.status(429).send('Too Many Requests');
    });
    const app = express();
    app.set('trust proxy', true);
    app.get('/limited', limit(byAddress), (req, res) => res.send('ok'));
    app.get('/bursty', limit(bursty), (req, res) => res.send('ok'));
    app.post('/login', express.json(), async (req, res) => {
        const key = `${req.body.name}_${req.ip}`;
        const state = await failures.get(key);
        if (state !== null && state.consumedPoints > 2) return res.set('Retry-After', String(Math.round(state.msBeforeNext / 1000))).status(429).end();
        if (req.body.password === 'secret') {
            await failures.delete(key);
            return res.send('welcome');
        }
        try {
            await failures.consume(key);
            res.status(400).end('name or password is wrong');
        } catch (refused) {
            res.status(429).end(`blocked for ${Math.round(refused.msBeforeNext / 1000)} s`);
        }
    });
    app.get('/queued', async (req, res) => {
        await queue.removeTokens(1, req.ip);
        res.send('after the queue');
    });
    await t.listen(app);
    const from = (address) => ({ 'X-Forwarded-For': address });
    for (let i = 0; i < 4; i++) await t.request({ path: '/limited', headers: from('10.0.0.1') });
    await t.request({ path: '/limited', headers: from('10.0.0.2') });
    t.clock.advance(6000);
    await t.request({ path: '/limited', headers: from('10.0.0.1') });
    for (let i = 0; i < 4; i++) await t.request({ path: '/bursty', headers: from('10.0.0.3') });
    const login = (password) => t.request({ method: 'POST', path: '/login', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'ann', password }) });
    for (const password of ['a', 'secret', 'a', 'b', 'c', 'secret']) await login(password);
    const pipelined = t.connect();
    for (let i = 0; i < 3; i++) pipelined.send({ path: '/queued' });
    for (let i = 0; i < 3; i++) await pipelined.response();
};
