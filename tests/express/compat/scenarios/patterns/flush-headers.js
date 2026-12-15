/* flushHeaders: the head goes out before the body; headers set afterwards throw */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    let release;
    app.get('/', (req, res) => {
        res.status(202).set('X-Early', 'yes');
        res.flushHeaders();
        t.record('after flush', { headersSent: res.headersSent, statusCode: res.statusCode });
        try {
            res.setHeader('X-Late', 'no');
        } catch (err) {
            t.record('late header', err.code);
        }
        new Promise((resolve) => { release = resolve; }).then(() => res.end('body later'));
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/' });
    await c.until('X-Early');
    release();
    await c.response();
};
