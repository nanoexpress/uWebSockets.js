/* passport with passport-local and sessions: a login flow, the session user, logout */
const passport = require('passport');
const { Strategy } = require('passport-local');
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const users = { ada: { id: 1, username: 'ada', password: 'lovelace' } };
    passport.use(new Strategy((username, password, done) => {
        const user = users[username];
        if (!user) return done(null, false, { message: 'unknown user' });
        if (user.password !== password) return done(null, false, { message: 'wrong password' });
        done(null, user);
    }));
    passport.serializeUser((user, done) => done(null, user.username));
    passport.deserializeUser((name, done) => done(null, users[name] || false));
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(session({ secret: 's', resave: false, saveUninitialized: false }));
    app.use(passport.session());
    app.post('/login', passport.authenticate('local', { successRedirect: '/me', failureRedirect: '/login?failed=1', failureMessage: true }));
    app.get('/me', (req, res) => (req.isAuthenticated() ? res.json({ user: req.user.username }) : res.status(401).json({ messages: req.session.messages || [] })));
    app.post('/logout', (req, res, next) => req.logout((err) => (err ? next(err) : res.redirect('/me'))));
    await t.listen(app);
    const form = (body) => ({ method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const bad = await t.request(form('username=ada&password=nope'));
    await t.request({ path: '/me', headers: { Cookie: bad.cookies } });
    await t.request(form('username=bob&password=x'));
    const good = await t.request(form('username=ada&password=lovelace'));
    await t.request({ path: '/me', headers: { Cookie: good.cookies } });
    const out = await t.request({ method: 'POST', path: '/logout', headers: { Cookie: good.cookies } });
    await t.request({ path: '/me', headers: { Cookie: out.cookies || good.cookies } });
};
