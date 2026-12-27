/* A sub-application mounted on a path: mountpath, mount event, req.app, settings inherited or not */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    const admin = express();
    admin.on('mount', (parent) => t.record('mount event, parent is app', parent === app));
    app.set('title', 'parent title');
    app.set('json spaces', 2);
    admin.get('/', (req, res) => res.json({
        mountpath: admin.mountpath,
        baseUrl: req.baseUrl,
        originalUrl: req.originalUrl,
        url: req.url,
        reqAppIsAdmin: req.app === admin,
        inheritedTitle: admin.get('title'),
        path: admin.path(),
    }));
    admin.get('/fail', () => { throw new Error('admin failure'); });
    admin.use((err, req, res, next) => res.status(500).send(`admin handled ${err.message}`));
    app.use('/admin', admin);
    app.get('/after', (req, res) => res.json({ reqAppIsApp: req.app === app }));
    await t.listen(app);
    for (const path of ['/admin', '/admin/', '/admin/fail', '/admin/missing', '/after']) await t.request({ path });
};
