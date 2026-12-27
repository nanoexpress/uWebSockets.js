/* res.cookie with every option, signed cookies, clearCookie, and encode */
const cookieParser = require('cookie-parser');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(cookieParser('secret'));
    app.get('/set', (req, res) => {
        res.cookie('plain', 'value');
        res.cookie('opts', 'v', { maxAge: 60000, path: '/admin', domain: 'compat.test', httpOnly: true, secure: true, sameSite: 'strict', priority: 'high', partitioned: true });
        res.cookie('expires', 'v', { expires: new Date(Date.UTC(2030, 0, 1)) });
        res.cookie('obj', { a: [1, 2] });
        res.cookie('signed', 'tamper-proof', { signed: true });
        res.cookie('encoded', 'a b', { encode: (v) => v.replace(/ /g, '_') });
        res.cookie('lax', 'v', { sameSite: true });
        res.clearCookie('old');
        res.clearCookie('old2', { path: '/x', maxAge: 1000 });
        res.send('cookies');
    });
    app.get('/read', (req, res) => res.json({ cookies: req.cookies, signed: req.signedCookies }));
    await t.listen(app);
    const r = await t.request({ path: '/set' });
    await t.request({ path: '/read', headers: { Cookie: r.cookies } });
    await t.request({ path: '/read', headers: { Cookie: 'signed=s%3Atampered.abc; j=j%3A%7B%22x%22%3A1%7D; bad=%E0%A4%A' } });
};
