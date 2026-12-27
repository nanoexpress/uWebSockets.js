/* express-session: touch, the store's touch, cookie times after it, and a store that fails to save */
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const store = new session.MemoryStore();
    const touch = store.touch.bind(store);
    store.touch = (sid, sess, callback) => {
        t.record('store touch', { maxAge: sess.cookie.originalMaxAge });
        touch(sid, sess, callback);
    };
    const app = express();
    app.use(session({ secret: 'compat', store, resave: false, saveUninitialized: false, cookie: { maxAge: 60000 } }));
    app.get('/start', (req, res) => {
        req.session.n = 1;
        res.send('started');
    });
    app.get('/touch', (req, res) => {
        t.clock.advance(1000);
        req.session.touch();
        res.json({ maxAge: req.session.cookie.maxAge, expires: req.session.cookie.expires });
    });
    app.get('/save-error', (req, res) => {
        store.set = (sid, sess, callback) => callback(new Error('store down'));
        req.session.n = 2;
        res.send('will not be saved');
    });
    app.use((err, req, res, next) => res.status(500).send(`error: ${err.message}`));
    await t.listen(app);
    const first = await t.request({ path: '/start' });
    await t.request({ path: '/touch', headers: { Cookie: first.cookies } });
    await t.request({ path: '/save-error', headers: { Cookie: first.cookies } });
};
