/* res.write in pieces with delays: each piece reaches the client before the next is written */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    let release;
    app.get('/', async (req, res) => {
        res.type('text');
        t.record('write 1 returns', res.write('one;'));
        t.record('headersSent after first write', res.headersSent);
        await new Promise((resolve) => { release = resolve; });
        res.write('two;');
        await new Promise((resolve) => setTimeout(resolve, 20));
        res.end('three');
        t.record('writableEnded', res.writableEnded);
    });
    await t.listen(app);
    const c = t.connect();
    c.send({ path: '/' });
    await c.until('one;');
    release();
    await c.until('two;');
    await c.response();
};
