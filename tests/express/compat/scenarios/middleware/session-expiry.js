/* express-session expiry in the memory store as time passes, and touch on access */
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(session({ secret: 's', resave: false, saveUninitialized: false, cookie: { maxAge: 10000 } }));
    app.get('/set', (req, res) => { req.session.v = 1; res.send('set'); });
    app.get('/get', (req, res) => res.json({ v: req.session.v ?? null, expires: req.session.cookie.expires }));
    await t.listen(app);
    const r = await t.request({ path: '/set' });
    t.clock.advance(8000);
    await t.request({ path: '/get', headers: { Cookie: r.cookies } });
    t.clock.advance(8000);
    await t.request({ path: '/get', headers: { Cookie: r.cookies } });
    t.clock.advance(11000);
    await t.request({ path: '/get', headers: { Cookie: r.cookies } });
};
