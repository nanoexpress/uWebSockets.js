/* express-handlebars as the engine: default layout, partials, helpers */
const { engine } = require('express-handlebars');
const express = require('express');

module.exports = async (t) => {
    t.file('views/layouts/main.handlebars', '<html><body>{{{body}}}</body></html>');
    t.file('views/partials/item.handlebars', '<li>{{this}}</li>');
    t.file('views/home.handlebars', '<h1>{{title}}</h1><ul>{{#each items}}{{> item}}{{/each}}</ul>{{upper title}}');
    const app = express();
    app.engine('handlebars', engine({ helpers: { upper: (s) => String(s).toUpperCase() } }));
    app.set('view engine', 'handlebars');
    app.set('views', `${t.dir}/views`);
    app.get('/', (req, res) => res.render('home', { title: 'Handlebars', items: ['x', 'y'] }));
    app.get('/missing', (req, res) => res.render('none'));
    app.use((err, req, res, next) => res.status(500).send(err.message.replace(t.dir, '<dir>')));
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/missing' });
};
