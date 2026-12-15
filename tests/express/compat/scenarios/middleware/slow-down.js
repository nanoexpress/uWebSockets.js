/* express-slow-down: the delay grows after the free requests; the headers it sets */
const { slowDown } = require('express-slow-down');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(slowDown({ windowMs: 60000, delayAfter: 1, delayMs: (hits) => (hits - 1) * 10, validate: false }));
    app.get('/', (req, res) => res.json({ slowDown: { limit: req.slowDown.limit, used: req.slowDown.used, delay: req.slowDown.delay } }));
    await t.listen(app);
    for (let i = 0; i < 4; i++) await t.request({ path: '/' });
};
