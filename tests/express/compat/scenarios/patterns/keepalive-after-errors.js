/* A keep-alive connection after a 500, a 404, a 413 with the body unread, and a 400 from the JSON parser */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/fail', () => {
        throw new Error('fails');
    });
    app.post('/json', express.json({ limit: 10 }), (req, res) => res.json(req.body));
    app.get('/ok', (req, res) => res.send('ok'));
    await t.listen(app);
    const c = t.connect();
    const json = { 'Content-Type': 'application/json' };
    for (const spec of [{ path: '/fail' }, { path: '/ok' }, { path: '/missing' }, { path: '/ok' },
        { method: 'POST', path: '/json', headers: json, body: '{"too":"large for the limit"}' }, { path: '/ok' },
        { method: 'POST', path: '/json', headers: json, body: '{bad' }, { path: '/ok' }]) {
        c.send(spec);
        await c.response();
    }
    await c.closed(100);
};
