/* pug through res.render: extends and blocks, mixins, locals, a compile error */
const express = require('express');

module.exports = async (t) => {
    t.file('views/layout.pug', 'doctype html\nhtml\n  head\n    title= title\n  body\n    block content\n');
    t.file('views/page.pug', 'extends layout\nmixin item(x)\n  li.item= x\nblock content\n  h1 Hello #{name}\n  ul\n    each x in list\n      +item(x)\n  p!= raw\n');
    t.file('views/bad.pug', 'div\n  p(unclosed\n');
    const app = express();
    app.set('view engine', 'pug');
    app.get('/', (req, res) => res.render('page', { title: 'Pug page', name: '<world>', list: [1, 2], raw: '<em>raw</em>' }));
    app.get('/bad', (req, res) => res.render('bad'));
    app.use((err, req, res, next) => res.status(500).send(`${err.name}: ${err.message.split('\n')[0].replace(t.dir, '<dir>')}`));
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/bad' });
};
