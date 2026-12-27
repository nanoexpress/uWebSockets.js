/* res.set() replaced by a program that wants to see or change each field: Express's send() calls it for the
 * Content-Type, the Content-Length and the ETag it makes, and json() and sendStatus() go through send(). On one
 * response, and for all responses of an application (app.response), which changes the tag of one */
const express = require('express');

module.exports = async (t) => {
    const calls = new WeakMap();
    const watched = (set) => function (field, value) {
        if (!calls.has(this)) calls.set(this, []);
        calls.get(this).push(typeof field === 'string' ? field : Object.keys(field));
        if (field === 'ETag' && this.req.path === '/changed') return set.call(this, field, '"changed"');
        return set.apply(this, arguments);
    };
    const routes = (app) => {
        app.use((req, res, next) => {
            res.on('finish', () => t.record(`set() was called for ${req.method} ${req.originalUrl}`, calls.get(res) || []));
            next();
        });
        app.get('/send', (req, res) => res.send('hello world'));
        app.get('/typed', (req, res) => res.type('text').send('hello world'));
        app.get('/json', (req, res) => res.json({ a: 1 }));
        app.get('/buffer', (req, res) => res.send(Buffer.from('bytes')));
        app.get('/status', (req, res) => res.sendStatus(404));
        app.get('/empty', (req, res) => res.status(204).send('nothing'));
        app.get('/changed', (req, res) => res.send('hello world'));
        app.get('/redirect', (req, res) => res.redirect('/send'));
    };
    const app = express();
    const all = express();
    all.response.set = watched(all.response.set);
    routes(all);
    app.use('/all', all);
    app.use((req, res, next) => {
        res.set = watched(res.set);
        next();
    });
    routes(app);
    await t.listen(app);
    for (const prefix of ['', '/all']) {
        for (const path of ['/send', '/typed', '/json', '/buffer', '/status', '/empty', '/changed', '/redirect']) await t.request({ path: prefix + path });
        await t.request({ method: 'HEAD', path: prefix + '/send' });
        await t.request({ path: prefix + '/send', headers: { 'If-None-Match': 'W/"b-Kq5sNclPz7QV2+lfQIuc6R7oRu0"' } });
    }
};
