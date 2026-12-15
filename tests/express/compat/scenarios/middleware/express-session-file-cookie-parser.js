/* express-session next to cookie-parser with the same secret, as old guides set them up */
const cookieParser = require('cookie-parser');
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(cookieParser('shared'));
    app.use(session({ secret: 'shared', resave: true, saveUninitialized: true }));
    app.get('/', (req, res) => {
        req.session.hits = (req.session.hits || 0) + 1;
        res.json({ hits: req.session.hits, signedSid: Object.keys(req.signedCookies) });
    });
    await t.listen(app);
    const first = await t.request({ path: '/' });
    await t.request({ path: '/', headers: { Cookie: first.cookies } });
};
