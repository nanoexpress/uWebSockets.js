/* res.status with odd values, res.json and res.jsonp with every kind of value */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/status/:value', (req, res) => {
        const value = JSON.parse(req.params.value);
        try {
            res.status(value).send('status set');
        } catch (err) {
            t.record(`status ${req.params.value}`, { name: err.name, message: err.message, code: err.code });
            res.status(500).end();
        }
    });
    const values = { undef: undefined, nul: null, str: 'text', num: 3.5, date: new Date(Date.UTC(2020, 1, 2)), toJSON: { toJSON: () => ({ custom: 1 }) }, nested: { a: [{ b: null }] } };
    app.get('/json/:kind', (req, res) => res.json(values[req.params.kind]));
    app.get('/bigint', (req, res, next) => {
        try {
            res.json({ n: 10n });
        } catch (err) {
            t.record('bigint', err.name);
            next(err);
        }
    });
    app.get('/jsonp', (req, res) => res.jsonp({ hi: 'there', bad: ' ' }));
    app.use((err, req, res, next) => res.status(500).send('json failed'));
    await t.listen(app);
    for (const value of ['200', '"201"', '99', '1000', '200.5', '"abc"', 'null']) await t.request({ path: `/status/${encodeURIComponent(value)}` });
    for (const kind of Object.keys(values)) await t.request({ path: `/json/${kind}` });
    await t.request({ path: '/bigint' });
    for (const query of ['', '?callback=cb', '?callback=a.b[0]', '?callback=<script>', '?callback=x&callback=y']) await t.request({ path: `/jsonp${query}` });
};
