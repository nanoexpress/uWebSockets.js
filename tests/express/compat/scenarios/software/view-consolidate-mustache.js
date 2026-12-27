/* consolidate and mustache-express: several engines in one application, views in two directories, partials, a lambda, the view cache, errors, render to a string */
const fs = require('fs');
const cons = require('consolidate');
const mustacheExpress = require('mustache-express');
const express = require('express');

module.exports = async (t) => {
    t.file('own/page.html', '<p><%= name %></p>');
    t.file('own/nested/index.hbs', '{{#with user}}{{name}}{{/with}} {{> footer}}');
    t.file('own/footer.hbs', '<footer>{{site}}</footer>');
    t.file('shared/page.html', 'never: the first directory has it');
    t.file('shared/only.html', 'shared <%- raw %>');
    t.file('shared/about.pug', 'h1= title\np #{site}');
    t.file('shared/broken.html', '<% ( %>');
    const changing = t.file('shared/changing.html', 'first');
    t.file('mustache/page.mustache', '{{> head}}{{#items}}<li>{{name}}{{^last}},{{/last}}</li>{{/items}}{{^items}}none{{/items}}{{{raw}}} {{escaped}} {{#shout}}loud {{word}}{{/shout}}');
    t.file('mustache/head.mustache', '<h1>{{title}}</h1>');
    t.file('mustache/unclosed.mustache', '{{#open}}');

    const app = express();
    app.engine('html', cons.ejs);
    app.engine('hbs', cons.handlebars);
    app.engine('.pug', cons.pug);
    app.set('view engine', 'html');
    app.set('views', [`${t.dir}/own`, `${t.dir}/shared`]);
    app.locals.site = 'the site';
    app.get('/page', (req, res) => res.render('page', { name: '<ann>' }));
    app.get('/nested', (req, res) => res.render('nested/index.hbs', { user: { name: 'bob' }, partials: { footer: '../footer' } }));
    app.get('/about', (req, res) => res.render('about.pug', { title: 'About' }));
    app.get('/only', (req, res) => res.status(201).type('text').render('only', { raw: '<b>raw</b>' }));
    app.get('/to-string', (req, res, next) => app.render('page', { name: 'string' }, (err, html) => (err ? next(err) : res.json({ html, length: html.length }))));
    app.get('/promised', async (req, res) => res.send(await cons.ejs.render('<%= a %>', { a: 'promised' })));
    app.get('/uncached', (req, res) => res.render('changing'));
    app.get('/cached', (req, res) => res.render('changing', { cache: true }));
    app.get('/no-engine', (req, res) => res.render('page.none'));
    app.get('/:name', (req, res) => res.render(req.params.name));

    const mustache = express();
    const engine = mustacheExpress();
    mustache.engine('mustache', engine);
    mustache.set('view engine', 'mustache');
    mustache.set('views', `${t.dir}/mustache`);
    mustache.disable('view cache');
    mustache.get('/', (req, res) => res.render('page', { title: 'Mustache', items: [{ name: 'a' }, { name: 'b', last: true }], raw: '<i>', escaped: '<i>', word: 'word', shout: () => (text, render) => render(text).toUpperCase() }));
    mustache.get('/empty', (req, res) => res.render('page', {}));
    mustache.get('/unclosed', (req, res) => res.render('unclosed'));
    const site = express();
    site.use('/mustache', mustache);
    site.use(app);
    site.use((err, req, res, next) => res.status(500).json({ name: err.name, message: String(err.message ?? err).split('\n')[0].replaceAll(t.dir, '<dir>') }));
    await t.listen(site);
    for (const path of ['/page', '/nested', '/about', '/only', '/to-string', '/promised', '/broken', '/none', '/no-engine', '/uncached', '/cached']) await t.request({ path });
    fs.writeFileSync(changing, 'second');
    await t.request({ path: '/uncached' });
    await t.request({ path: '/cached' });
    cons.clearCache();
    await t.request({ path: '/cached' });
    for (const path of ['/mustache', '/mustache/empty', '/mustache/unclosed']) await t.request({ path });
};
