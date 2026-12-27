/* express-openapi-validator: parameters and bodies checked and coerced against a spec, security handlers, an upload
 * through its multer, responses validated, its errors in the application's error middleware */
const OpenApiValidator = require('express-openapi-validator');
const express = require('express');

module.exports = async (t) => {
    const pet = { type: 'object', required: ['name'], properties: { id: { type: 'integer' }, name: { type: 'string', minLength: 2 }, tag: { type: 'string' } } };
    const json = (schema) => ({ 'application/json': { schema } });
    const ok = (schema) => ({ 200: { description: 'ok', content: json(schema) } });
    const id = { name: 'id', in: 'path', required: true, schema: { type: 'integer' } };
    const apiSpec = {
        openapi: '3.0.3',
        info: { title: 'pets', version: '1.0.0' },
        servers: [{ url: '/v1' }],
        components: { securitySchemes: { key: { type: 'apiKey', name: 'X-API-Key', in: 'header' } } },
        paths: {
            '/pets': {
                get: {
                    parameters: [{ name: 'limit', in: 'query', required: true, schema: { type: 'integer', minimum: 1 } }, { name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'string' } } }],
                    responses: ok({ type: 'array', items: pet }),
                },
                post: { security: [{ key: [] }], requestBody: { required: true, content: json(pet) }, responses: ok(pet) },
            },
            '/pets/{id}': { get: { parameters: [id], responses: ok(pet) } },
            '/pets/{id}/photo': {
                post: {
                    parameters: [id],
                    requestBody: { content: { 'multipart/form-data': { schema: { type: 'object', properties: { photo: { type: 'string', format: 'binary' }, title: { type: 'string' } } } } } },
                    responses: ok({ type: 'object' }),
                },
            },
        },
    };
    const app = express();
    app.use(express.json());
    app.use(OpenApiValidator.middleware({
        apiSpec,
        validateResponses: true,
        validateSecurity: { handlers: { key: (req) => req.get('x-api-key') === 'secret' || Promise.reject({ status: 403, message: 'wrong key' }) } },
    }));
    app.get('/v1/pets', (req, res) => {
        t.record('query', { limit: req.query.limit, tags: req.query.tags });
        res.json([{ id: 1, name: 'Rex' }].slice(0, req.query.limit));
    });
    app.post('/v1/pets', (req, res) => res.json({ id: 2, ...req.body }));
    app.get('/v1/pets/:id', (req, res) => {
        t.record('id', { value: req.params.id, openapi: req.openapi.pathParams });
        res.json(req.params.id === 1 ? { id: 1, name: 'Rex' } : { id: 'not a number' });
    });
    app.post('/v1/pets/:id/photo', (req, res) => res.json({ files: req.files.map((f) => ({ field: f.fieldname, name: f.originalname, size: f.size })), body: req.body }));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ message: err.message, errors: err.errors }));
    await t.listen(app);
    const post = (headers, body) => t.request({ method: 'POST', path: '/v1/pets', headers: { 'Content-Type': 'application/json', ...headers }, body });
    for (const path of ['/v1/pets?limit=1&tags=a&tags=b', '/v1/pets', '/v1/pets?limit=zero', '/v1/pets?limit=1&extra=1', '/v1/pets/1', '/v1/pets/2', '/v1/pets/x', '/v1/none', '/outside']) await t.request({ path });
    await post({ 'X-API-Key': 'secret' }, '{"name":"Tom","tag":"cat"}');
    await post({ 'X-API-Key': 'secret' }, '{"name":"T"}');
    await post({ 'X-API-Key': 'wrong' }, '{"name":"Tom"}');
    await post({}, '{"name":"Tom"}');
    await post({ 'X-API-Key': 'secret', 'Content-Type': 'text/plain' }, 'Tom');
    await t.request({ method: 'DELETE', path: '/v1/pets' });
    const form = t.multipart([{ name: 'title', value: 'portrait' }, { name: 'photo', filename: 'rex.png', type: 'image/png', data: 'PNG' }]);
    await t.request({ method: 'POST', path: '/v1/pets/1/photo', headers: { 'Content-Type': form.contentType }, body: form.body });
};
