/* hbs: layout, partials, helpers, locals from app and res */
const hbs = require('hbs');
const express = require('express');

module.exports = async (t) => {
    t.file('views/layout.hbs', '<main>{{{body}}}</main>');
    t.file('views/home.hbs', '{{> greeting name=user}} {{shout word}} {{#each list}}[{{this}}]{{/each}} {{site}}');
    t.file('views/partials/greeting.hbs', 'Hi {{name}}!');
    t.file('views/nolayout.hbs', 'plain {{x}}');
    hbs.registerPartials(`${t.dir}/views/partials`);
    hbs.registerHelper('shout', (s) => String(s).toUpperCase());
    const app = express();
    app.set('view engine', 'hbs');
    app.locals.site = 'hbs site';
    app.get('/', (req, res) => { res.locals.user = 'Ada & Bob'; res.render('home', { word: 'loud', list: [1, 2] }); });
    app.get('/nolayout', (req, res) => res.render('nolayout', { x: 1, layout: false }));
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/nolayout' });
};
