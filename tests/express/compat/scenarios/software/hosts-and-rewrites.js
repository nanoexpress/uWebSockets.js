/* express-subdomain, express-urlrewrite and express-sslify: routers by host, paths rewritten before the routes, plain HTTP sent to HTTPS unless a proxy says it was */
const rewrite = require('express-urlrewrite');
const enforce = require('express-sslify');
const subdomain = require('express-subdomain');
const express = require('express');

module.exports = async (t) => {
    const api = express.Router();
    const v1 = express.Router();
    v1.get('/', (req, res) => res.json({ api: 'v1', subdomains: req.subdomains }));
    api.use(subdomain('v1', v1));
    api.get('/', (req, res) => res.json({ api: 'newest', host: req.hostname }));
    api.get('/pass', (req, res, next) => next('router'));
    const tenant = express.Router();
    tenant.get('/', (req, res) => res.send(`tenant ${req.subdomains[0]}`));

    const app = express();
    app.use(subdomain('api', api));
    app.use(subdomain('*.tenants', tenant));
    app.use('/secure', enforce.HTTPS({ trustProtoHeader: true, trustXForwardedHostHeader: true }));
    app.all('/secure/page', (req, res) => res.send('over https'));
    app.use(rewrite('/js/*', '/public/assets/js/$1'));
    app.use(rewrite(/^\/i(\w+)/, '/items/$1'));
    app.use(rewrite('/:src..:dst', '/commits/$1/to/$2'));
    app.use(rewrite('/search/:term', '/find?q=:term&old=1'));
    app.get('/route/:var', rewrite('/rewritten/:var'), (req, res, next) => next());
    const show = (req, res) => res.json({ route: req.route.path, url: req.url, originalUrl: req.originalUrl, path: req.path, query: req.query, params: req.params });
    for (const path of ['/public/assets/js/*splat', '/items/:id', '/commits/:from/to/:to', '/find', '/rewritten/:var', '/plain']) app.get(path, show);
    await t.listen(app);
    for (const [host, path] of [['api.example.test', '/'], ['v1.api.example.test', '/'], ['one.tenants.example.test', '/'], ['example.test', '/plain'], ['api.example.test', '/pass'], ['API.example.test:80', '/plain']]) await t.request({ host, path });
    for (const path of ['/js/jquery.js?v=1', '/i42', '/i42?x=1', '/123..456', '/search/a%20b', '/route/value?q=1', '/none']) await t.request({ path });
    await t.request({ path: '/secure/page?a=1' });
    await t.request({ method: 'HEAD', path: '/secure/page' });
    await t.request({ method: 'POST', path: '/secure/page', body: 'x' });
    await t.request({ path: '/secure/page', headers: { 'X-Forwarded-Proto': 'https' } });
    await t.request({ path: '/secure/page', headers: { 'X-Forwarded-Host': 'front.test' } });
};
