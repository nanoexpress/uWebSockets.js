/* nunjucks configured on the app: inheritance, filters, autoescape */
const nunjucks = require('nunjucks');
const express = require('express');

module.exports = async (t) => {
    t.file('templates/base.njk', '<title>{% block title %}base{% endblock %}</title>{% block body %}{% endblock %}');
    t.file('templates/page.njk', '{% extends "base.njk" %}{% block title %}{{ title | upper }}{% endblock %}{% block body %}{{ html }} {{ html | safe }}{% endblock %}');
    const app = express();
    nunjucks.configure(`${t.dir}/templates`, { autoescape: true, express: app });
    app.get('/', (req, res) => res.render('page.njk', { title: 'nunjucks', html: '<b>bold</b>' }));
    await t.listen(app);
    await t.request({ path: '/' });
};
