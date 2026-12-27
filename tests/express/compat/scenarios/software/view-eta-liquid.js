/* eta and liquidjs as engines: layouts, partials, filters, locals of app and response, errors in a template, a template that changes with and without cache */
const fs = require('fs');
const { Eta } = require('eta');
const { Liquid } = require('liquidjs');
const express = require('express');

module.exports = async (t) => {
    t.file('eta/layout.eta', '<html><title><%= it.title %></title><body><%~ it.body %></body></html>');
    t.file('eta/page.eta', '<% layout("./layout", { title: it.title }) %><h1><%= it.name %></h1><% it.list.forEach((x) => { %><%~ include("./item", { x }) %><% }) %><%= it.site %>');
    t.file('eta/item.eta', '<li><%= it.x %></li>');
    t.file('eta/broken.eta', '<% if ( { %>');
    t.file('eta/fails.eta', '<%= it.none.of %>');
    t.file('liquid/layout.liquid', '<html><title>{{ title }}</title>{% block content %}none{% endblock %}</html>');
    t.file('liquid/page.liquid', "{% layout 'layout' %}{% block content %}{% for x in list %}{% render 'item', x: x %}{% endfor %}{{ name | escape | upcase }} {{ user }} {{ when | date: '%Y-%m-%d', 'UTC' }}{% endblock %}");
    t.file('liquid/item.liquid', '[{{ x }}{% if x > 1 %}!{% endif %}]');
    t.file('liquid/broken.liquid', '{% if %}');
    t.file('liquid/fails.liquid', '{{ "x" | none }}');
    const changing = t.file('liquid/changing.liquid', 'first');

    const eta = new Eta({ views: `${t.dir}/eta`, cache: true });
    const views = express();
    views.engine('eta', (file, data, done) => {
        eta.renderAsync(`./${file.slice(`${t.dir}/eta/`.length)}`, data).then((html) => done(null, html), done);
    });
    views.set('views', `${t.dir}/eta`);
    views.set('view engine', 'eta');
    views.locals.site = 'eta & co';
    views.get('/', (req, res) => res.render('page', { title: 'Eta', name: '<name>', list: [1, 2] }));
    views.get('/:name', (req, res) => res.render(req.params.name, {}));

    const liquid = new Liquid({ root: `${t.dir}/liquid`, extname: '.liquid', strictFilters: true });
    const other = express();
    other.engine('liquid', liquid.express());
    other.set('views', `${t.dir}/liquid`);
    other.set('view engine', 'liquid');
    other.use((req, res, next) => {
        res.locals.user = 'of the response';
        next();
    });
    other.get('/', (req, res) => res.render('page', { title: 'Liquid', name: '<name>', list: [1, 2], when: new Date(0) }));
    other.get('/:name', (req, res) => res.render(req.params.name));

    const app = express();
    app.use('/eta', views);
    app.use('/liquid', other);
    app.use((err, req, res, next) => res.status(500).json({ name: err.name, message: err.message.split('\n')[0].replaceAll(t.dir, '<dir>') }));
    await t.listen(app);
    for (const path of ['/eta', '/eta/broken', '/eta/fails', '/eta/none', '/liquid', '/liquid/broken', '/liquid/fails', '/liquid/none', '/liquid/changing']) await t.request({ path });
    fs.writeFileSync(changing, 'second');
    await t.request({ path: '/liquid/changing' });
};
