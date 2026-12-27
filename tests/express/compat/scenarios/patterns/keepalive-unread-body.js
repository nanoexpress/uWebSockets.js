/* A handler answers without reading the body; the next request on the connection still works */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.post('/ignore', (req, res) => res.send('ignored'));
    app.post('/read', express.text({ type: '*/*' }), (req, res) => res.send(`read ${req.body.length}`));
    await t.listen(app);
    const c = t.connect();
    c.send({ method: 'POST', path: '/ignore', body: 'x'.repeat(5000) });
    await c.response();
    c.send({ method: 'POST', path: '/read', headers: { 'Content-Type': 'text/plain' }, body: 'y'.repeat(3000) });
    await c.response();
    const sent = c.send({ method: 'POST', path: '/ignore', chunked: true, body: ['abc', { delay: 10 }, 'def'] });
    await c.response();
    await sent;
    c.send({ path: '/missing' });
    await c.response();
};
