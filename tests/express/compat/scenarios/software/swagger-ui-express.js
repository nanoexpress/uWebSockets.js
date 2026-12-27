/* swagger-ui-express: the page, its initializer and its assets, two documents, a document per request, cached assets */
const swaggerUi = require('swagger-ui-express');
const express = require('express');

module.exports = async (t) => {
    const doc = (title) => ({ openapi: '3.0.0', info: { title, version: '1' }, paths: { '/pets': { get: { responses: { 200: { description: 'ok' } } } } } });
    const app = express();
    app.get('/openapi.json', (req, res) => res.json(doc('raw')));
    app.use('/docs', swaggerUi.serve, swaggerUi.setup(doc('One'), { customSiteTitle: 'Pets', customCss: '.topbar { display: none }', customfavIcon: '/favicon.ico', explorer: true }));
    app.use('/two', swaggerUi.serveFiles(doc('Two'), {}), swaggerUi.setup(doc('Two')));
    app.use('/dynamic', (req, res, next) => {
        req.swaggerDoc = { ...doc('Dynamic'), host: req.get('host') };
        next();
    }, swaggerUi.serveFiles(null, {}), swaggerUi.setup());
    /* the times of installed files are no part of the scenario */
    const options = { maxAge: '1d', immutable: true, etag: false, lastModified: false };
    app.use('/cached', swaggerUi.serveWithOptions(options), swaggerUi.setup(null, { swaggerOptions: { url: '/openapi.json' } }));
    await t.listen(app);
    for (const path of ['/openapi.json', '/docs', '/docs/', '/docs/swagger-ui-init.js', '/docs/none.js', '/two/swagger-ui-init.js', '/dynamic/', '/dynamic/swagger-ui-init.js', '/cached/', '/cached/index.css', '/cached/package.json']) {
        await t.request({ path });
    }
    await t.request({ path: '/cached/favicon-32x32.png', headers: { Range: 'bytes=0-9' } });
    await t.request({ method: 'HEAD', path: '/cached/swagger-ui-bundle.js' });
};
