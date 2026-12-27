/* cookie-session options: unsigned, a custom name, sessionOptions changed per request, secure behind a proxy */
const cookieSession = require('cookie-session');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.set('trust proxy', true);
    app.use(cookieSession({ name: 'sess', signed: false, httpOnly: false, sameSite: 'strict', path: '/', secure: false }));
    app.get('/', (req, res) => {
        req.session.user = req.query.u || 'anon';
        if (req.query.remember) req.sessionOptions.maxAge = 1000 * 60;
        res.send(req.session.user);
    });
    await t.listen(app);
    await t.request({ path: '/?u=ada' });
    await t.request({ path: '/?u=bob&remember=1' });
    const secure = express();
    secure.set('trust proxy', true);
    secure.use(cookieSession({ name: 's', keys: ['k'], secure: true }));
    secure.get('/', (req, res) => { req.session.a = 1; res.send('secure'); });
    await t.listen(secure);
    await t.request({ path: '/' });
    await t.request({ path: '/', headers: { 'X-Forwarded-Proto': 'https' } });
};
