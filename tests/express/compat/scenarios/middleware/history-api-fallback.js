/* connect-history-api-fallback with express.static: HTML navigations rewritten to the index */
const history = require('connect-history-api-fallback');
const express = require('express');

module.exports = async (t) => {
    t.file('dist/index.html', '<div id="app"></div>');
    t.file('dist/app.js', 'console.log(1)');
    const app = express();
    app.use(history({ rewrites: [{ from: /^\/old/, to: '/index.html' }], verbose: false }));
    app.use(express.static('dist'));
    app.use((req, res) => res.status(404).send(`404 ${req.url}`));
    await t.listen(app);
    const html = { Accept: 'text/html,application/xhtml+xml' };
    for (const [path, headers] of [['/some/route', html], ['/app.js', html], ['/file.with.dot', html], ['/api/data', { Accept: 'application/json' }], ['/old/thing', html], ['/x', {}]]) {
        await t.request({ path, headers });
    }
    await t.request({ method: 'POST', path: '/some/route', headers: html });
};
