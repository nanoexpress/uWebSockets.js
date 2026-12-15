/* app used as middleware of another app, and app.handle called by hand with a callback */
const express = require('express');

module.exports = async (t) => {
    const inner = express();
    inner.get('/x', (req, res) => res.send(`inner x, url ${req.url}`));
    const outer = express();
    outer.use((req, res, next) => inner(req, res, next));
    outer.use('/manual', (req, res, next) => inner.handle(req, res, (err) => {
        t.record('inner done callback', { err: err ? err.message : null, url: req.url });
        res.send('fell out of inner');
    }));
    await t.listen(outer);
    for (const path of ['/x', '/y', '/manual/x', '/manual/none']) await t.request({ path });
};
