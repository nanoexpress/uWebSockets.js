/* express-session regenerate, destroy, reload, save and the store's view of them */
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const store = new session.MemoryStore();
    const app = express();
    app.use(session({ secret: 's', resave: false, saveUninitialized: false, store }));
    const storeSize = () => new Promise((resolve) => store.length((err, n) => resolve(n)));
    app.get('/login', (req, res, next) => req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.user = 'ada';
        req.session.save(async () => res.json({ user: req.session.user, sessions: await storeSize() }));
    }));
    app.get('/again', (req, res, next) => {
        const before = req.sessionID;
        req.session.regenerate(async () => {
            req.session.user = 'again';
            res.json({ changed: before !== req.sessionID, sessions: await storeSize() });
        });
    });
    app.get('/reload', (req, res) => req.session.reload(() => res.json({ user: req.session.user })));
    app.get('/logout', (req, res) => req.session.destroy(async (err) => res.json({ destroyed: !err, session: typeof req.session, sessions: await storeSize() })));
    app.get('/whoami', (req, res) => res.json({ user: req.session.user ?? null }));
    await t.listen(app);
    const login = await t.request({ path: '/login' });
    await t.request({ path: '/whoami', headers: { Cookie: login.cookies } });
    const again = await t.request({ path: '/again', headers: { Cookie: login.cookies } });
    await t.request({ path: '/whoami', headers: { Cookie: login.cookies } });
    await t.request({ path: '/reload', headers: { Cookie: again.cookies } });
    await t.request({ path: '/logout', headers: { Cookie: again.cookies } });
    await t.request({ path: '/whoami', headers: { Cookie: again.cookies } });
};
