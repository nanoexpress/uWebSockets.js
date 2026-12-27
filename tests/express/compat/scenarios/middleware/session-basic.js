/* express-session with the memory store: a counter across requests, uninitialized sessions not saved */
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(session({ secret: 'keyboard cat', resave: false, saveUninitialized: false }));
    app.get('/count', (req, res) => {
        req.session.views = (req.session.views || 0) + 1;
        res.json({ views: req.session.views, id: req.sessionID, isNew: req.session.cookie.originalMaxAge });
    });
    app.get('/peek', (req, res) => res.json({ views: req.session.views ?? null, hasId: typeof req.sessionID }));
    await t.listen(app);
    await t.request({ path: '/peek' });
    const first = await t.request({ path: '/count' });
    await t.request({ path: '/count', headers: { Cookie: first.cookies } });
    await t.request({ path: '/count', headers: { Cookie: first.cookies } });
    await t.request({ path: '/peek', headers: { Cookie: first.cookies } });
    await t.request({ path: '/count', headers: { Cookie: 'connect.sid=s%3Aforged.sig' } });
};
