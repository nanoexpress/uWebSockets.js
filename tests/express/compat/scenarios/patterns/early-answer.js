/* Uploads that are answered at once, as one that is only accepted is: whoever began to read the body in the handler,
 * before the answer or after it, gets all of it. Also one of 8 MB, most of which is still to come when the answer goes
 * out, and one answered on the next turn of the loop */
const { Writable } = require('stream');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const read = (req) => {
        let size = 0;
        req.on('data', (chunk) => { size += chunk.length; });
        req.on('end', () => t.record(req.url, size));
    };
    app.post('/pipe/*rest', (req, res) => {
        let size = 0;
        const sink = new Writable({
            write(chunk, encoding, callback) {
                size += chunk.length;
                callback();
            },
        });
        sink.on('finish', () => t.record(req.url, size));
        req.pipe(sink);
        res.status(202).end();
    });
    app.post('/data/*rest', (req, res) => {
        read(req);
        res.status(202).end();
    });
    app.post('/late/*rest', (req, res) => {
        res.status(202).end();
        read(req);
    });
    app.post('/async/*rest', (req, res) => {
        read(req);
        setImmediate(() => res.status(202).end());
    });
    await t.listen(app);
    /* one that stays open: else nothing is read after the answer */
    const c = t.connect();
    for (const size of [100, 8000000]) {
        for (const chunked of [false, true]) {
            for (const way of ['pipe', 'data', 'late', 'async']) {
                const path = `/${way}/${size}${chunked ? '/chunked' : ''}`;
                c.send({ method: 'POST', path, body: Buffer.alloc(size), chunked });
                await c.response();
                await t.waitFor(path, { timeout: 1000 });
            }
        }
    }
};
