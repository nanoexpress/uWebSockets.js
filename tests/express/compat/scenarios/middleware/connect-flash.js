/* connect-flash: messages set before a redirect and read once after it */
const flash = require('connect-flash');
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(session({ secret: 's', resave: false, saveUninitialized: true }));
    app.use(flash());
    app.get('/save', (req, res) => {
        req.flash('info', 'saved');
        req.flash('info', 'and again');
        req.flash('error', ['e1', 'e2']);
        res.redirect('/show');
    });
    app.get('/show', (req, res) => res.json({ info: req.flash('info'), error: req.flash('error'), rest: req.flash() }));
    await t.listen(app);
    const saved = await t.request({ path: '/save' });
    await t.request({ path: '/show', headers: { Cookie: saved.cookies } });
    await t.request({ path: '/show', headers: { Cookie: saved.cookies } });
};
