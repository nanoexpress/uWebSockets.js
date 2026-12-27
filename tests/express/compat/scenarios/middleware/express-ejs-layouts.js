/* express-ejs-layouts: a layout around views, a layout per render, no layout, extracted scripts, a render callback */
const expressLayouts = require('express-ejs-layouts');
const express = require('express');

module.exports = async (t) => {
    t.file('views/layout.ejs', '<html><head><title><%= title %></title><%- script %></head><body><%- body %></body></html>');
    t.file('views/alt.ejs', '<main class="alt"><%- body %></main>');
    t.file('views/page.ejs', '<p>Hello <%= name %></p><script src="/page.js"></script>');
    const app = express();
    app.set('views', 'views');
    app.set('view engine', 'ejs');
    app.set('layout extractScripts', true);
    app.use(expressLayouts);
    app.get('/', (req, res) => res.render('page', { title: 'Default', name: 'Ada' }));
    app.get('/alt', (req, res) => res.render('page', { title: 'Alt', name: 'Bob', layout: 'alt' }));
    app.get('/none', (req, res) => res.render('page', { title: 'None', name: 'Cy', layout: false }));
    app.get('/callback', (req, res) => res.render('page', { title: 'Cb', name: 'Di' }, (err, html) => res.send(`rendered ${html.length}`)));
    await t.listen(app);
    for (const path of ['/', '/alt', '/none', '/callback']) await t.request({ path });
};
