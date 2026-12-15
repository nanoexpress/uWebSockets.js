/* celebrate with joi: segments checked, values coerced and written back to the request, its errors() middleware and a
 * handler of one's own, headers and cookies */
const { celebrate, errors, isCelebrateError, Joi, Segments } = require('celebrate');
const cookieParser = require('cookie-parser');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(express.json(), cookieParser('secret'));
    app.post('/signup', celebrate({
        [Segments.BODY]: Joi.object({ name: Joi.string().trim().required(), age: Joi.number().integer(), role: Joi.string().default('admin') }),
        [Segments.QUERY]: Joi.object({ token: Joi.string().token(), page: Joi.number().default(1) }),
    }), (req, res) => {
        t.record('validated', { body: req.body, query: { ...req.query } });
        res.json({ body: req.body, query: req.query });
    });
    app.get('/items/:id', celebrate({
        [Segments.PARAMS]: { id: Joi.number().min(10).required() },
        [Segments.HEADERS]: Joi.object({ 'x-trace': Joi.string().uppercase().required() }).unknown(),
        [Segments.COOKIES]: Joi.object({ theme: Joi.string().valid('dark', 'light') }).unknown(),
    }, { abortEarly: false }), (req, res) => res.json({ id: req.params.id, type: typeof req.params.id, trace: req.headers['x-trace'] }));
    app.get('/own', celebrate({ query: Joi.object({ q: Joi.string().min(3) }) }), (req, res) => res.send('ok'));
    app.use('/own', (err, req, res, next) => {
        if (!isCelebrateError(err)) return next(err);
        res.status(422).json({ segments: [...err.details.keys()], messages: [...err.details.values()].map((each) => each.message) });
    });
    app.use(errors());
    await t.listen(app);
    const signup = (query, body) => t.request({ method: 'POST', path: `/signup${query}`, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await signup('?token=abc&page=2', { name: '  Ada ', age: '36' });
    await signup('', { age: 'old' });
    await signup('?token=not%20a%20token', { name: 'Bob' });
    await t.request({ path: '/items/42', headers: { 'X-Trace': 'abc', Cookie: 'theme=dark' } });
    await t.request({ path: '/items/4', headers: { Cookie: 'theme=blue' } });
    await t.request({ path: '/own?q=ab' });
    await t.request({ path: '/own?q=abc' });
};
