/* lusca's security headers and its CSRF tokens with a session */
const lusca = require('lusca');
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(session({ secret: 's', resave: false, saveUninitialized: true }));
    app.use(lusca({ csrf: true, xframe: 'SAMEORIGIN', hsts: { maxAge: 31536000 }, xssProtection: true, nosniff: true, referrerPolicy: 'same-origin' }));
    app.get('/form', (req, res) => res.json({ token: res.locals._csrf }));
    app.post('/submit', (req, res) => res.send('accepted'));
    app.use((err, req, res, next) => res.status(err.status || 500).send(err.message));
    await t.listen(app);
    const form = await t.request({ path: '/form' });
    const token = form.json().token;
    const post = (body) => ({ method: 'POST', path: '/submit', headers: { Cookie: form.cookies, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    await t.request(post(`_csrf=${encodeURIComponent(token)}`));
    await t.request(post('_csrf=wrong'));
    await t.request({ method: 'POST', path: '/submit', headers: { Cookie: form.cookies, 'X-CSRF-Token': token } });
};
