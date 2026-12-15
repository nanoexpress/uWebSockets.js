/* A request that asks for an upgrade is a request as any other while nobody listens for 'upgrade', and once the listener
 * is taken off again: the application answers, the body is read, the connection goes on */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(express.text());
    app.all('/{*path}', (req, res) => res.json({ upgrade: req.upgrade, header: req.headers.upgrade ?? null, body: req.body ?? null }));
    const server = await t.listen(app);
    const headers = { Connection: 'Upgrade', Upgrade: 'websocket' };
    const ask = async () => {
        const c = t.connect();
        await c.send({ path: '/up', headers });
        await c.response();
        await c.send({ method: 'POST', path: '/up', headers: { ...headers, 'Content-Type': 'text/plain' }, body: 'read it' });
        await c.response();
        await c.send({ path: '/again' });
        await c.response();
        c.abort();
    };
    await ask();
    const listener = () => t.record('upgrade');
    server.on('upgrade', listener);
    server.removeListener('upgrade', listener);
    await ask();
};
