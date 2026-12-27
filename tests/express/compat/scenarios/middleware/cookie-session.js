/* cookie-session: keys, a counter, the .sig cookie, a tampered cookie, clearing with null */
const cookieSession = require('cookie-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(cookieSession({ name: 'session', keys: ['k1', 'k2'], maxAge: 24 * 3600 * 1000 }));
    app.get('/count', (req, res) => {
        req.session.n = (req.session.n || 0) + 1;
        res.json({ n: req.session.n, isNew: req.session.isNew, populated: req.session.isPopulated });
    });
    app.get('/clear', (req, res) => { req.session = null; res.send('cleared'); });
    app.get('/read', (req, res) => res.json({ session: req.session, changed: req.session.isChanged }));
    await t.listen(app);
    const first = await t.request({ path: '/count' });
    const second = await t.request({ path: '/count', headers: { Cookie: first.cookies } });
    await t.request({ path: '/read', headers: { Cookie: second.cookies } });
    await t.request({ path: '/read', headers: { Cookie: second.cookies.replace(/session=[^;]+/, 'session=eyJuIjo5OX0=') } });
    await t.request({ path: '/clear', headers: { Cookie: second.cookies } });
};
