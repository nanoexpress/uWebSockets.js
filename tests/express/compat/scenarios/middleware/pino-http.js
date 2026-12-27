/* pino-http with its defaults: the request and response log lines, req.log in a handler */
const pino = require('pino');
const pinoHttp = require('pino-http');
const express = require('express');

module.exports = async (t) => {
    const lines = { write: (line) => t.record('log', JSON.parse(line)) };
    const app = express();
    app.use(pinoHttp({ logger: pino({}, lines) }));
    app.get('/', (req, res) => {
        req.log.info({ extra: 1 }, 'inside the handler');
        res.json({ id: req.id });
    });
    app.get('/fail', (req, res) => res.status(500).send('failed'));
    await t.listen(app);
    for (const [path, logs] of [['/', 2], ['/fail', 3], ['/nothing', 4]]) {
        const c = t.connect();
        c.send({ path, headers: { 'User-Agent': 'compat' } });
        await c.response();
        await t.waitFor('log', { count: logs });
        c.abort();
    }
};
