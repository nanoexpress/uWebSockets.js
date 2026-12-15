/* ejs through app.set('view engine') and res.render: locals, includes, escaping, errors */
const express = require('express');

module.exports = async (t) => {
    t.file('views/index.ejs', '<%- include("header", { title }) %><ul><% items.forEach(function (i) { %><li><%= i %></li><% }) %></ul><%= site %>');
    t.file('views/header.ejs', '<h1><%= title %></h1>');
    t.file('views/broken.ejs', '<% if (x { %>');
    t.file('views/undefined.ejs', '<%= notDefined.prop %>');
    const app = express();
    app.set('view engine', 'ejs');
    app.locals.site = 'site & co';
    app.get('/', (req, res) => res.render('index', { title: '<Title>', items: ['a', '<b>'] }));
    app.get('/broken', (req, res) => res.render('broken'));
    app.get('/undefined', (req, res) => res.render('undefined'));
    app.get('/ext', (req, res) => res.render('header.ejs', { title: 'explicit extension' }));
    app.use((err, req, res, next) => res.status(500).send(`${err.name}: ${err.message.split('\n').pop()}`));
    await t.listen(app);
    for (const path of ['/', '/broken', '/undefined', '/ext']) await t.request({ path });
};
