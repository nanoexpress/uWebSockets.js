/* express-rate-limit: the standard headers, the 429 answer, and the window resetting as time passes */
const { rateLimit } = require('express-rate-limit');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use('/draft7', rateLimit({ windowMs: 60000, limit: 2, standardHeaders: 'draft-7', legacyHeaders: false }));
    app.use('/draft8', rateLimit({ windowMs: 60000, limit: 2, standardHeaders: 'draft-8', legacyHeaders: false, identifier: 'compat' }));
    app.use('/legacy', rateLimit({ windowMs: 60000, limit: 1, standardHeaders: false, legacyHeaders: true, message: { error: 'slow down' }, statusCode: 503 }));
    app.use((req, res) => res.send(`ok ${req.path}`));
    await t.listen(app);
    for (const path of ['/draft7', '/draft8', '/legacy']) {
        for (let i = 0; i < 3; i++) await t.request({ path });
    }
    t.clock.advance(61000);
    await t.request({ path: '/draft7' });
};
