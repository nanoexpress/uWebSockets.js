/* json spaces, json replacer, json escape, x-powered-by, subdomain offset, case sensitive and strict routing */
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('json spaces', 2);
    app.set('json replacer', (key, value) => (key === 'secret' ? undefined : value));
    app.set('json escape', true);
    app.disable('x-powered-by');
    app.set('subdomain offset', 3);
    app.enable('case sensitive routing');
    app.enable('strict routing');
    app.get('/json', (req, res) => res.json({ a: 1, secret: 'x', html: '<script>&</script>', nested: { b: [1, 2] } }));
    app.get('/Case', (req, res) => res.send('Case'));
    app.get('/strict/', (req, res) => res.send('with slash'));
    app.get('/sub', (req, res) => res.json(req.subdomains));
    app.get('/settings', (req, res) => res.json({ enabled: app.enabled('strict routing'), disabled: app.disabled('x-powered-by'), env: app.get('env'), views: app.get('views') === require('path').resolve('views') }));
    await t.listen(app);
    for (const path of ['/json', '/Case', '/case', '/strict/', '/strict', '/settings']) await t.request({ path });
    await t.request({ path: '/sub', headers: { Host: 'a.b.c.example.com' } });
};
