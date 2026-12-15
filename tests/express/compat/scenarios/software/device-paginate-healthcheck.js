/* express-device, express-paginate and express-healthcheck: a view by device, pages of a list with links, a health check that fails */
const device = require('express-device');
const healthcheck = require('express-healthcheck');
const paginate = require('express-paginate');
const express = require('express');

module.exports = async (t) => {
    t.file('views/home.ejs', '<p>desktop home <%= is_desktop %></p>');
    t.file('views/phone/home.ejs', '<p>phone home <%= is_phone %></p>');
    let healthy = true;
    const app = express();
    app.set('views', `${t.dir}/views`);
    app.set('view engine', 'ejs');
    app.use(device.capture());
    device.enableDeviceHelpers(app);
    device.enableViewRouting(app, { noPartials: true });
    app.use('/health', healthcheck({
        healthy: () => ({ all: 'well' }),
        test: () => (healthy ? undefined : { database: 'is down' }),
    }));
    app.use('/slow-health', healthcheck({ test: (done) => setTimeout(() => done(healthy ? null : { later: true }), 1), healthy: () => 'ok' }));
    app.get('/', (req, res) => res.render('home'));
    app.get('/device', (req, res) => res.json({ type: req.device.type, name: req.device.name, locals: { phone: res.locals.is_phone, type: res.locals.device_type } }));
    /* it writes to req.query, which Express 5 makes anew at each read */
    const writable = (req, res, next) => {
        Object.defineProperty(req, 'query', { configurable: true, enumerable: true, writable: true, value: req.query });
        next();
    };
    const items = Array.from({ length: 25 }, (_, i) => `item ${i + 1}`);
    app.get('/items', writable, paginate.middleware(10, 12), (req, res) => {
        const pages = Math.ceil(items.length / req.query.limit);
        res.format({
            html: () => res.send(`<a href="${res.locals.paginate.href(true)}">before</a><a href="${res.locals.paginate.href()}">after</a>`),
            json: () => res.json({ items: items.slice(req.skip, req.skip + req.query.limit), more: paginate.hasNextPages(req)(pages), pages: paginate.getArrayPages(req)(3, pages, req.query.page) }),
        });
    });
    await t.listen(app);
    const agents = {
        phone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        tablet: 'Mozilla/5.0 (iPad; CPU OS 13_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.4 Safari/604.1',
        desktop: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        bot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    };
    for (const agent of Object.values(agents)) for (const path of ['/', '/device']) await t.request({ path, headers: { 'User-Agent': agent } });
    await t.request({ path: '/device' });
    for (const path of ['/items', '/items?page=2&limit=5&sort=name', '/items?page=-1&limit=100', '/items?page=3']) await t.request({ path, headers: { Accept: 'application/json' } });
    await t.request({ path: '/items?page=2', headers: { Accept: 'text/html' } });
    for (const path of ['/health', '/slow-health']) await t.request({ path });
    healthy = false;
    for (const path of ['/health', '/slow-health']) await t.request({ path });
};
