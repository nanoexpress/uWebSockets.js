/* express-session rolling and resave: when the cookie is sent again, with time moving on */
const session = require('express-session');
const express = require('express');

module.exports = async (t) => {
    const make = (options) => {
        const app = express();
        app.use(session({ secret: 's', saveUninitialized: false, cookie: { maxAge: 60000 }, ...options }));
        app.get('/set', (req, res) => { req.session.user = 'ada'; res.send('set'); });
        app.get('/read', (req, res) => res.send(String(req.session.user)));
        return app;
    };
    for (const options of [{ rolling: true, resave: false }, { rolling: false, resave: false }, { rolling: false, resave: true }]) {
        await t.listen(make(options));
        const first = await t.request({ path: '/set' });
        t.clock.advance(30000);
        await t.request({ path: '/read', headers: { Cookie: first.cookies } });
        t.clock.advance(45000);
        await t.request({ path: '/read', headers: { Cookie: first.cookies } });
    }
};
