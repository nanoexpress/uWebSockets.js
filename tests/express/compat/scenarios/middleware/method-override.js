/* method-override from a header, a query key and a body field, and what it leaves alone */
const methodOverride = require('method-override');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use('/header', methodOverride('X-HTTP-Method-Override'));
    app.use('/query', methodOverride('_method'));
    app.use('/body', express.urlencoded({ extended: false }), methodOverride((req) => {
        if (req.body && typeof req.body === 'object' && '_method' in req.body) {
            const method = req.body._method;
            delete req.body._method;
            return method;
        }
    }));
    app.use('/get-allowed', methodOverride('X-Method', { methods: ['GET', 'POST'] }));
    app.all('/*path', (req, res) => res.json({ method: req.method, originalMethod: req.originalMethod, vary: res.get('Vary') ?? null, body: req.body ?? null }));
    await t.listen(app);
    await t.request({ method: 'POST', path: '/header', headers: { 'X-HTTP-Method-Override': 'DELETE' } });
    await t.request({ method: 'GET', path: '/header', headers: { 'X-HTTP-Method-Override': 'DELETE' } });
    await t.request({ method: 'POST', path: '/query?_method=put' });
    await t.request({ method: 'POST', path: '/query?_method=CONNECT' });
    await t.request({ method: 'POST', path: '/body', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '_method=PATCH&name=x' });
    await t.request({ method: 'GET', path: '/get-allowed', headers: { 'X-Method': 'PURGE' } });
};
