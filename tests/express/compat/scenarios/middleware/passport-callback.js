/* passport.authenticate with a custom callback, req.login by hand, and a session-less strategy */
const passport = require('passport');
const { Strategy } = require('passport-local');
const express = require('express');

module.exports = async (t) => {
    const auth = new passport.Passport();
    auth.use(new Strategy({ usernameField: 'email', passwordField: 'pass', session: false }, (email, pass, done) => {
        if (email === 'error@x') return done(new Error('database down'));
        done(null, email === 'ok@x' && pass === 'p' ? { email } : false, { message: 'denied' });
    }));
    const app = express();
    app.use(express.json());
    app.use(auth.initialize());
    app.post('/custom', (req, res, next) => auth.authenticate('local', (err, user, info, status) => {
        if (err) return next(err);
        if (!user) return res.status(401).json({ info, status: status ?? null });
        req.login(user, { session: false }, (loginErr) => (loginErr ? next(loginErr) : res.json({ user: req.user, authenticated: req.isAuthenticated() })));
    })(req, res, next));
    app.post('/stateless', auth.authenticate('local', { session: false }), (req, res) => res.json(req.user));
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    await t.listen(app);
    const post = (path, body) => t.request({ method: 'POST', path, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post('/custom', { email: 'ok@x', pass: 'p' });
    await post('/custom', { email: 'ok@x', pass: 'wrong' });
    await post('/custom', { email: 'error@x', pass: 'p' });
    await post('/custom', {});
    await post('/stateless', { email: 'ok@x', pass: 'p' });
    await post('/stateless', { email: 'ok@x', pass: 'no' });
};
