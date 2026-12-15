/* A typical API in one app: helmet, cors, compression, morgan, express.json, a router, 404 and error handlers */
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.disable('x-powered-by');
    app.use(helmet());
    app.use(cors({ origin: ['https://app.test'], credentials: true }));
    app.use(compression());
    app.use(morgan('tiny', { stream: { write: (line) => t.record('log', line) } }));
    app.use(express.json({ limit: '10kb' }));
    const api = express.Router();
    api.get('/items', (req, res) => res.json(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item ${i}` }))));
    api.post('/items', (req, res) => res.status(201).location(`/api/items/${req.body.id}`).json(req.body));
    api.delete('/items/:id', (req, res) => res.sendStatus(204));
    app.use('/api', api);
    app.use((req, res) => res.status(404).json({ error: 'not found', path: req.originalUrl }));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
    await t.listen(app);
    const origin = { Origin: 'https://app.test' };
    await t.request({ path: '/api/items', headers: { ...origin, 'Accept-Encoding': 'gzip, br' } });
    await t.request({ method: 'OPTIONS', path: '/api/items', headers: { ...origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    await t.request({ method: 'POST', path: '/api/items', headers: { ...origin, 'Content-Type': 'application/json' }, body: '{"id":7,"name":"new"}' });
    await t.request({ method: 'POST', path: '/api/items', headers: { 'Content-Type': 'application/json' }, body: '{"id":' });
    await t.request({ method: 'DELETE', path: '/api/items/7', headers: origin });
    await t.request({ path: '/nowhere', headers: { Origin: 'https://evil.test' } });
    await t.waitFor('log', { count: 5 });
};
