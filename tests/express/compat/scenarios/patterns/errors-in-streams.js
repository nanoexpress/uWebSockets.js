/* Errors inside streams: a source that fails after headers were sent, and next(err) mid-response */
const { Readable } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('env', 'test');
    app.get('/source-error', (req, res, next) => {
        const source = new Readable({ read() {} });
        source.on('error', (err) => {
            t.record('source error', err.message);
            next(err);
        });
        res.type('text');
        source.pipe(res);
        source.push('partial ');
        setTimeout(() => source.destroy(new Error('disk gone')), 20);
    });
    app.get('/next-after-write', (req, res, next) => {
        res.write('started ');
        setTimeout(() => next(new Error('late failure')), 10);
    });
    app.get('/next-after-flush', (req, res, next) => {
        res.status(201).set('X-Was', 'set').flushHeaders();
        next(new Error('after flush'));
    });
    await t.listen(app);
    for (const path of ['/source-error', '/next-after-write', '/next-after-flush']) {
        const c = t.connect();
        c.send({ path });
        await c.response();
        await c.closed();
    }
};
