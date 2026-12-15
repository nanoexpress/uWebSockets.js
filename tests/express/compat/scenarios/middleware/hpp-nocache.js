/* hpp (parameter pollution) on query and body, and nocache's headers */
const hpp = require('hpp');
const nocache = require('nocache');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('query parser', 'extended');
    app.use(express.urlencoded({ extended: true }));
    app.use(nocache());
    app.use(hpp({ whitelist: ['tags'] }));
    app.all('/', (req, res) => res.json({ query: req.query, body: req.body ?? null, polluted: req.queryPolluted, bodyPolluted: req.bodyPolluted ?? null }));
    await t.listen(app);
    await t.request({ path: '/?a=1&a=2&tags=x&tags=y&b=3' });
    await t.request({ method: 'POST', path: '/?q=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'c=1&c=2&tags=z&tags=w' });
};
