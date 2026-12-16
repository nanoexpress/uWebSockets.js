/* express.validate(), which Express does not have: a middleware for any route, from a JSON Schema of the body. */
import express, { validate } from 'express';
import uWS from 'uWebSockets.js';
import type { Equal, Expect } from '../assert.js';

const app = express();
const schema = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
app.use(express.json());
app.post('/users', express.validate({ body: schema }), (req, res) => {
    res.json(req.body);
});
app.put('/users/:id', validate({ body: schema }), uWS.validate({ body: true }), (req, res) => {
    res.json([req.params.id, req.body]);
});
express.Router().use('/all', validate({ body: schema }));
type Middleware = Expect<Equal<ReturnType<typeof express.validate>, express.RequestHandler>>;
type Schemas = Expect<Equal<Parameters<typeof express.validate>, [schemas: express.ValidateSchemas]>>;

// @ts-expect-error: the schema is that of the body
validate(schema);
// @ts-expect-error: which is needed
validate({});
// @ts-expect-error: other parts of a request have no schema
validate({ body: schema, query: schema });

export default app;
