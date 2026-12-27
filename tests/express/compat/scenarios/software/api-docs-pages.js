/* redoc-express and express-jsdoc-swagger: a ReDoc page, a document made of the comments of the routes, its page and its JSON */
const redoc = require('redoc-express');
const expressJSDocSwagger = require('express-jsdoc-swagger');
const express = require('express');

module.exports = async (t) => {
    t.file('routes/songs.js', [
        '/**',
        ' * A song',
        ' * @typedef {object} Song',
        ' * @property {string} title.required - The title',
        ' * @property {integer} year - The year',
        ' */',
        '/**',
        ' * GET /songs/{id}',
        ' * @summary One song',
        ' * @tags songs',
        ' * @param {integer} id.path.required - its id',
        ' * @return {Song} 200 - the song',
        ' * @return {object} 404 - none - application/json',
        ' */',
    ].join('\n'));
    const app = express();
    app.get('/docs/openapi.json', (req, res) => res.json({ openapi: '3.0.0', info: { title: 'Songs', version: '1' }, paths: {} }));
    app.get('/docs', redoc({ title: 'API Docs', specUrl: '/docs/openapi.json', nonce: 'abc', redocOptions: { hideDownloadButton: true } }));
    const ready = new Promise((resolve, reject) => {
        expressJSDocSwagger(app)({
            info: { version: '1.0.0', title: 'Songs' }, baseDir: t.dir, filesPattern: './routes/*.js', swaggerUIPath: '/api-docs', exposeApiDocs: true, apiDocsPath: '/v3/api-docs',
        }).on('finish', resolve).on('error', reject);
    });
    app.get('/songs/:id', (req, res) => res.json({ title: 'one' }));
    await ready;
    await t.listen(app);
    for (const path of ['/docs', '/docs/', '/docs/openapi.json', '/v3/api-docs', '/api-docs', '/api-docs/', '/api-docs/swagger-ui-init.js', '/songs/1']) await t.request({ path });
    await t.request({ method: 'HEAD', path: '/docs' });
};
