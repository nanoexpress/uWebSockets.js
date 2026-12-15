/* openapi-backend as the last handler of an application: operations, validation of requests and responses, security, mocks */
const { OpenAPIBackend } = require('openapi-backend');
const express = require('express');

module.exports = async (t) => {
    const pet = { type: 'object', required: ['name'], additionalProperties: false, properties: { id: { type: 'integer', example: 7 }, name: { type: 'string', example: 'Garfield' } } };
    const json = (schema) => ({ 'application/json': { schema } });
    const api = new OpenAPIBackend({
        quick: false,
        definition: {
            openapi: '3.0.1',
            info: { title: 'Pets', version: '1.0.0' },
            components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'x-api-key' } } },
            paths: {
                '/pets': {
                    get: {
                        operationId: 'getPets',
                        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1 } }, { name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'string' } } }],
                        responses: { 200: { description: 'ok', content: json({ type: 'array', items: pet }) } },
                    },
                    post: { operationId: 'createPet', security: [{ key: [] }], requestBody: { required: true, content: json(pet) }, responses: { 201: { description: 'created' } } },
                },
                '/pets/{id}': {
                    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
                    get: { operationId: 'getPet', responses: { 200: { description: 'ok', content: json(pet) } } },
                    delete: { operationId: 'deletePet', responses: { 204: { description: 'gone' } } },
                },
            },
        },
        handlers: {
            getPets: (c, req, res) => res.json({ query: c.request.query, operation: c.operation.operationId, through: req.through }),
            createPet: (c, req, res) => res.status(201).json({ ...c.request.requestBody, by: c.security.key }),
            getPet: (c, req, res) => {
                const body = c.request.params.id === '1' ? { id: 1, name: 'Tom' } : { id: 'two' };
                const valid = c.api.validateResponse(body, c.operation);
                return valid.errors ? res.status(502).json({ errors: valid.errors.map((each) => each.message) }) : res.json(body);
            },
            validationFail: (c, req, res) => res.status(400).json({ errors: c.validation.errors.map(({ instancePath, message }) => ({ instancePath, message })) }),
            unauthorizedHandler: (c, req, res) => res.status(401).json({ error: 'unauthorized' }),
            notFound: (c, req, res) => res.status(404).json({ error: 'not found', path: c.request.path }),
            methodNotAllowed: (c, req, res) => res.status(405).json({ error: 'method not allowed' }),
            notImplemented: (c, req, res) => {
                const { status, mock } = c.api.mockResponseForOperation(c.operation.operationId);
                return res.status(status).json(mock);
            },
        },
        securityHandlers: { key: (c) => (c.request.headers['x-api-key'] === 'k1' ? 'user 1' : false) },
    });
    await api.init();
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.through = 'middleware';
        next();
    });
    app.use((req, res) => api.handleRequest(req, req, res));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
    await t.listen(app);
    for (const path of ['/pets', '/pets?limit=5&tags=a&tags=b', '/pets?limit=0', '/pets/1', '/pets/2', '/pets/one', '/none']) await t.request({ path });
    const post = (body, headers) => t.request({ method: 'POST', path: '/pets', headers: { 'Content-Type': 'application/json', ...headers }, body });
    await post('{"name":"Rex"}', { 'X-Api-Key': 'k1' });
    await post('{"name":"Rex"}');
    await post('{"named":"Rex"}', { 'X-Api-Key': 'k1' });
    await post('{not json', { 'X-Api-Key': 'k1' });
    await t.request({ method: 'DELETE', path: '/pets/1' });
    await t.request({ method: 'PUT', path: '/pets' });
};
