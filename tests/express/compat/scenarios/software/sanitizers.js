/* express-mongo-sanitize and express-xss-sanitizer: they write to req.query, which Express 5 only reads: refused, or over a query made writable; body, params and headers */
const mongoSanitize = require('express-mongo-sanitize');
const { sanitize, xss } = require('express-xss-sanitizer');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('query parser', 'extended');
    app.use(express.json());
    app.post('/strict', mongoSanitize(), (req, res) => res.send('not reached'));
    const mongo = express.Router();
    mongo.use((req, res, next) => {
        Object.defineProperty(req, 'query', { configurable: true, enumerable: true, writable: true, value: req.query });
        next();
    });
    mongo.use(mongoSanitize({ replaceWith: '_', onSanitize: ({ key }) => t.record('sanitized', key) }));
    mongo.all('/:name', (req, res) => res.json({ query: req.query, body: req.body, params: req.params, tenant: req.headers['x-tenant'] }));
    app.use('/mongo', mongo);
    app.post('/by-hand', (req, res) => res.json({ clean: mongoSanitize.sanitize(req.body), had: mongoSanitize.has(req.body) }));
    app.all('/xss/:name', xss({ allowedTags: ['b'], allowedKeys: ['raw'] }), (req, res) => res.json({ query: req.query, body: req.body, params: req.params, own: Object.hasOwn(req, 'query') }));
    app.post('/xss-by-hand', (req, res) => res.json(sanitize(req.body)));
    app.use((err, req, res, next) => res.status(500).json({ name: err.name, message: err.message }));
    await t.listen(app);
    const post = (path, body) => t.request({ method: 'POST', path, headers: { 'Content-Type': 'application/json', 'X-Tenant': '<i>one</i>' }, body: JSON.stringify(body) });
    const injection = { name: { $gt: '' }, 'a.b': 1, list: [{ $where: 'x' }], fine: 'yes' };
    await post('/strict?name[$ne]=1', injection);
    await post('/mongo/ann?name[$ne]=1&fine=yes', injection);
    await t.request({ path: '/mongo/a.b?x=1' });
    await post('/by-hand', injection);
    const script = { text: '<script>alert(1)</script><b>bold</b><i>it</i>', nested: [{ text: '<img src=x onerror=alert(1)>' }], raw: '<i>kept</i>', number: 1, none: null };
    await post('/xss/%3Ci%3Ename?q=%3Cscript%3Ex%3C/script%3Esafe', script);
    await t.request({ path: '/xss/plain?a=1&b[c]=%3Cb%3Ebold%3C/b%3E' });
    await post('/xss-by-hand', script);
};
