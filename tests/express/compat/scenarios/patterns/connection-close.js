/* Connection: close from the client, and set by the application on a keep-alive request */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.get('/', (req, res) => res.send('plain'));
    app.get('/app-close', (req, res) => res.set('Connection', 'close').send('closing'));
    app.get('/app-close-stream', (req, res) => {
        res.setHeader('Connection', 'close');
        res.write('a');
        res.end('b');
    });
    await t.listen(app);
    await t.request({ path: '/', headers: { Connection: 'close' } });
    await t.request({ path: '/', headers: { Connection: 'Close' } });
    await t.request({ path: '/app-close' });
    await t.request({ path: '/app-close-stream' });
    const c = t.connect();
    c.send({ path: '/' });
    c.send({ path: '/app-close' });
    await c.response();
    await c.response();
    await c.closed();
    const d = t.connect();
    d.send({ path: '/' });
    d.send({ path: '/', headers: { Connection: 'close' } });
    await d.response();
    await d.response();
    await d.closed();
};
