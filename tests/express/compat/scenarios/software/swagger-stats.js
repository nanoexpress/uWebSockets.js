/* swagger-stats in front of an API: what it counted of matched, unmatched, failed and delayed requests, its metrics, its login */
const swStats = require('swagger-stats');
const express = require('express');

module.exports = async (t) => {
    const swaggerSpec = {
        swagger: '2.0',
        info: { title: 'Pets', version: '1.0.0' },
        basePath: '/api',
        paths: {
            '/pets': { get: { operationId: 'listPets', responses: { 200: {} } }, post: { operationId: 'addPet', parameters: [{ name: 'name', in: 'query' }], responses: { 201: {} } } },
            '/pets/{id}': { get: { operationId: 'getPet', responses: { 200: {}, 404: {} } } },
        },
    };
    const app = express();
    app.use(swStats.getMiddleware({
        name: 'pets', version: '1.0.0', hostname: 'host', ip: '127.0.0.1', swaggerSpec, uriPath: '/stats', authentication: true,
        onAuthenticate: (req, username, password) => username === 'admin' && password === 'secret',
        onResponseFinish: (req, res, record) => t.record('finished', {
            path: record.path, method: record.method, code: record.http.response.code, class: record.responsetime, route: record.api.path, operation: record.api.operationId,
        }),
    }));
    const api = express.Router();
    api.use(express.json());
    api.get('/pets', (req, res) => res.json([{ id: 1 }]));
    api.post('/pets', (req, res) => res.status(201).json({ name: req.query.name, ...req.body }));
    api.get('/pets/:id', (req, res) => (req.params.id === '1' ? res.json({ id: 1 }) : res.status(404).json({ error: 'no such pet' })));
    api.get('/broken', () => {
        throw new Error('broken');
    });
    app.use('/api', api);
    app.get('/slow', (req, res) => setTimeout(() => res.send('slow'), 20));
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await t.listen(app);

    await t.request({ path: '/api/pets' });
    await t.request({ path: '/api/pets/1' });
    await t.request({ path: '/api/pets/9' });
    await t.request({ method: 'POST', path: '/api/pets?name=rex', headers: { 'Content-Type': 'application/json' }, body: '{"age":3}' });
    await t.request({ path: '/api/broken' });
    await t.request({ path: '/slow' });
    await t.request({ path: '/not/there' });
    await t.waitFor('finished', { count: 7 });
    /* what the statistics page shows has the memory of the process: the numbers are read from the library */
    await t.request({ path: '/stats/stats' });
    await t.request({ path: '/stats/metrics', headers: { Authorization: 'Basic ' + Buffer.from('admin:wrong').toString('base64') } });
    const login = await t.request({ path: '/stats/logout', headers: { Authorization: 'Basic ' + Buffer.from('admin:secret').toString('base64') } });
    t.record('login', login.status);
    const { req_rate, err_rate, ...counted } = swStats.getCoreStats().all; /* the rates are of the last tick of a timer, if one came */
    t.record('core', counted);
    const { register } = swStats.getPromClient();
    for (const name of ['api_all_request_total', 'api_all_errors_total', 'api_request_total']) t.record(name, (await register.getSingleMetricAsString(name)).split('\n'));
};
