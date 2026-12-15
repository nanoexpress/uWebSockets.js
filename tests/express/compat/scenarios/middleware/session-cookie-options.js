/* express-session cookie options: name, maxAge, httpOnly, sameSite, path, domain, secure behind a proxy */
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(session({
        name: 'sid',
        secret: ['current', 'previous'],
        resave: false,
        saveUninitialized: true,
        cookie: { maxAge: 3600000, httpOnly: true, sameSite: 'lax', path: '/', domain: 'compat.test', secure: 'auto' },
    }));
    app.get('/', (req, res) => {
        req.session.touched = true;
        res.json({ cookie: req.session.cookie, secure: req.secure });
    });
    await t.listen(app);
    await t.request({ path: '/' });
    await t.request({ path: '/', headers: { 'X-Forwarded-Proto': 'https' } });
    const strict = express();
    strict.use(session({ secret: 's', resave: false, saveUninitialized: true, cookie: { secure: true } }));
    strict.get('/', (req, res) => res.send(`session ${typeof req.session}`));
    await t.listen(strict);
    await t.request({ path: '/' });
};
