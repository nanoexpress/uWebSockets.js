/* res.render with a custom engine: locals, app.locals, res.locals, callbacks, view lookup, cache */
const fs = require('fs');
const express = require('express');

module.exports = async (t) => {
    t.file('views/page.tpl', 'Hello {{name}} from {{site}} ({{extra}})');
    t.file('views/sub/inner.tpl', 'inner {{name}}');
    const app = express();
    let reads = 0;
    app.engine('tpl', (file, options, callback) => {
        reads++;
        const text = fs.readFileSync(file, 'utf8').replace(/\{\{(\w+)\}\}/g, (m, key) => String(options[key]));
        if (options.fail) return callback(new Error('engine failed'));
        callback(null, text);
    });
    app.set('view engine', 'tpl');
    app.locals.site = 'compat';
    app.use((req, res, next) => { res.locals.extra = 'res.locals'; next(); });
    app.get('/page', (req, res) => res.render('page', { name: 'Ada' }));
    app.get('/sub', (req, res) => res.render('sub/inner.tpl', { name: 'Bob' }));
    app.get('/callback', (req, res) => res.render('page', { name: 'Cb' }, (err, html) => res.send(`[${html}]`)));
    app.get('/fail', (req, res) => res.render('page', { fail: true }));
    app.get('/missing', (req, res) => res.render('nope'));
    app.get('/app-render', (req, res) => app.render('page', { name: 'App', extra: 'none' }, (err, html) => res.send(html)));
    app.get('/reads', (req, res) => res.json({ reads }));
    app.use((err, req, res, next) => res.status(500).send(err.message.replace(t.dir, '<dir>')));
    await t.listen(app);
    for (const path of ['/page', '/sub', '/callback', '/fail', '/missing', '/app-render']) await t.request({ path });
    app.enable('view cache');
    await t.request({ path: '/page' });
    await t.request({ path: '/page' });
    await t.request({ path: '/reads' });
};
