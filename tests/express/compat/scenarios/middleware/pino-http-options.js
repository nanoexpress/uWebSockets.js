/* pino-http options: custom levels and messages, props, ignored paths, serializers, quietReqLogger */
const pino = require('pino');
const pinoHttp = require('pino-http');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(pinoHttp({
        logger: pino({ base: undefined, timestamp: false }, { write: (line) => t.record('log', JSON.parse(line)) }),
        genReqId: (req, res) => { const id = req.headers['x-request-id'] || 'generated'; res.setHeader('X-Request-Id', id); return id; },
        customLogLevel: (req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
        customSuccessMessage: (req, res) => `${req.method} ${req.url} done ${res.statusCode}`,
        customErrorMessage: (req, res, err) => `failed: ${err.message}`,
        customProps: (req, res) => ({ route: req.route && req.route.path }),
        autoLogging: { ignore: (req) => req.url === '/health' },
        serializers: { req: (req) => ({ method: req.method, url: req.url }), res: (res) => ({ status: res.statusCode }) },
        quietReqLogger: true,
    }));
    app.get('/health', (req, res) => res.send('ok'));
    app.get('/item/:id', (req, res) => { req.log.info('item'); res.json({ id: req.params.id }); });
    app.get('/missing', (req, res) => res.status(404).end());
    app.get('/broken', (req, res) => { res.err = new Error('handler broke'); res.status(500).end(); });
    await t.listen(app);
    let expected = 0;
    for (const [path, more] of [['/health', 0], ['/item/7', 2], ['/missing', 1], ['/broken', 1]]) {
        const c = t.connect();
        c.send({ path, headers: { 'X-Request-Id': `id-${path}` } });
        await c.response();
        expected += more;
        if (more) await t.waitFor('log', { count: expected });
        c.abort();
    }
};
