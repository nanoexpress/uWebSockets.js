/* A validator middleware on zod as applications write it: parsed values put where the handler reads them, req.query
 * redefined (a getter in Express 5), the errors as problem details */
const { z } = require('zod');
const express = require('express');

module.exports = async (t) => {
    const validate = (schemas) => (req, res, next) => {
        const issues = [];
        for (const [part, schema] of Object.entries(schemas)) {
            const result = schema.safeParse(req[part]);
            if (!result.success) issues.push(...result.error.issues.map((issue) => ({ in: part, path: issue.path.join('.'), code: issue.code })));
            else if (part === 'query') Object.defineProperty(req, 'query', { value: result.data, writable: true, configurable: true, enumerable: true });
            else req[part] = result.data;
        }
        if (issues.length === 0) return next();
        res.status(422).type('application/problem+json').send(JSON.stringify({ title: 'Unprocessable', instance: req.originalUrl, issues }));
    };
    const app = express();
    app.use(express.json());
    const tags = z.union([z.string(), z.array(z.string())]).transform((value) => [].concat(value)).optional();
    app.get('/search/:kind', validate({ params: z.object({ kind: z.enum(['books', 'films']) }), query: z.object({ page: z.coerce.number().int().positive().default(1), tags }) }),
        (req, res) => res.json({ kind: req.params.kind, query: req.query, own: Object.hasOwn(req, 'query') }));
    const order = z.strictObject({ sku: z.string().regex(/^[A-Z]{3}$/), quantity: z.number().min(1), at: z.iso.datetime().optional() });
    app.post('/orders', validate({ body: order }), (req, res) => res.status(201).location(`/orders/${req.body.sku}`).json(req.body));
    await t.listen(app);
    for (const path of ['/search/books?page=3&tags=a&tags=b', '/search/films', '/search/games?page=-1', '/search/books?page=two']) await t.request({ path });
    for (const body of [{ sku: 'ABC', quantity: 2, at: '2026-01-02T03:04:05Z' }, { sku: 'abc', quantity: 0, extra: true }]) {
        await t.request({ method: 'POST', path: '/orders', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }
    await t.request({ method: 'POST', path: '/orders' });
};
