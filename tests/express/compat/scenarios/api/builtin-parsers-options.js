/* Options of express.json, text, raw and urlencoded: limits, type functions and lists, parameter and depth limits */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const echo = (req, res) => res.json({ body: Buffer.isBuffer(req.body) ? req.body.toString('hex') : req.body });
    app.post('/json-limit', express.json({ limit: 20 }), echo);
    app.post('/json-type-fn', express.json({ type: (req) => req.headers['x-json'] === 'yes' }), echo);
    app.post('/text-types', express.text({ type: ['text/csv', 'application/x-custom'] }), echo);
    app.post('/raw-limit', express.raw({ limit: '5b', type: () => true }), echo);
    app.post('/form-params', express.urlencoded({ extended: true, parameterLimit: 3 }), echo);
    app.post('/form-depth', express.urlencoded({ extended: true, depth: 2 }), echo);
    app.post('/form-simple', express.urlencoded({ extended: false }), echo);
    app.use((err, req, res, next) => res.status(err.status || 500).json({ type: err.type, message: err.message, limit: err.limit, length: err.length }));
    await t.listen(app);
    const post = (path, type, body, headers = {}) => t.request({ method: 'POST', path, headers: { 'Content-Type': type, ...headers }, body });
    const form = 'application/x-www-form-urlencoded';
    await post('/json-limit', 'application/json', '{"short":1}');
    await post('/json-limit', 'application/json', '{"long":"this is longer than twenty"}');
    await post('/json-type-fn', 'text/plain', '{"by":"function"}', { 'X-Json': 'yes' });
    await post('/json-type-fn', 'application/json', '{"by":"type"}');
    await post('/text-types', 'text/csv', 'a,b');
    await post('/text-types', 'application/x-custom; charset=utf-8', 'custom');
    await post('/text-types', 'text/plain', 'not listed');
    await post('/raw-limit', 'anything/else', 'tiny');
    await post('/raw-limit', 'anything/else', 'too large');
    await post('/form-params', form, 'a=1&b=2&c=3');
    await post('/form-params', form, 'a=1&b=2&c=3&d=4');
    await post('/form-depth', form, 'a[b][c][d]=deep');
    await post('/form-simple', form, 'a[b]=1&a=2&c=%E2%82%AC');
};
