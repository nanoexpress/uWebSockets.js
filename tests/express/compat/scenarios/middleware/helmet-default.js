/* helmet with its defaults on a page, a JSON answer, a redirect and an error */
const helmet = require('helmet');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(helmet());
    app.get('/', (req, res) => res.send('<h1>page</h1>'));
    app.get('/json', (req, res) => res.json({ a: 1 }));
    app.get('/redirect', (req, res) => res.redirect('/'));
    app.get('/error', () => { throw new Error('x'); });
    app.set('env', 'production');
    await t.listen(app);
    for (const path of ['/', '/json', '/redirect', '/error', '/missing']) await t.request({ path });
};
