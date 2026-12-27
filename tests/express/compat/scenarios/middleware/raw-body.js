/* raw-body on req: length and limit checks, encodings, a body shorter than declared */
const express = require('express');

module.exports = async (t) => {
    const { default: getRawBody } = await import('raw-body');
    const app = express();
    app.post('/', async (req, res) => {
        try {
            const body = await getRawBody(req, { length: req.headers['content-length'], limit: '1kb', encoding: req.query.enc || 'utf8' });
            res.json({ body });
        } catch (err) {
            res.status(err.status || 500).json({ type: err.type, message: err.message, expected: err.expected, length: err.length, limit: err.limit });
        }
    });
    await t.listen(app);
    await t.request({ method: 'POST', path: '/', body: 'hello raw body' });
    await t.request({ method: 'POST', path: '/?enc=base64', body: 'b64' });
    await t.request({ method: 'POST', path: '/', body: 'x'.repeat(2000) });
    await t.request({ method: 'POST', path: '/', chunked: true, body: ['y'.repeat(800), 'y'.repeat(800)] });
    const c = t.connect();
    c.send({ method: 'POST', path: '/', headers: { 'Content-Length': '50' }, body: ['short'] });
    await t.sleep(30);
    c.end();
    await c.response({ timeout: 1000 });
};
