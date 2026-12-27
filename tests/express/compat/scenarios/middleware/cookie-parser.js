/* cookie-parser: plain, signed (one secret and rotated secrets), JSON cookies, malformed values */
const cookieParser = require('cookie-parser');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use(cookieParser(['new-secret', 'old-secret']));
    app.get('/set', (req, res) => {
        res.cookie('s', 'signed value', { signed: true });
        res.cookie('j', { list: [1, 2] });
        res.cookie('sj', { secret: true }, { signed: true });
        res.send('set');
    });
    app.get('/read', (req, res) => res.json({ cookies: req.cookies, signedCookies: req.signedCookies, secret: req.secret }));
    await t.listen(app);
    const r = await t.request({ path: '/set' });
    await t.request({ path: '/read', headers: { Cookie: r.cookies } });
    const old = `s:value.${require('cookie-signature').sign('value', 'old-secret').split('.')[1]}`;
    await t.request({ path: '/read', headers: { Cookie: `rotated=${encodeURIComponent(old)}; plain=1; spaced=" quoted "; dup=1; dup=2; bad=%ZZ; j=j%3Anot-json; empty=` } });
    await t.request({ path: '/read' });
    const lone = express();
    lone.use(cookieParser());
    lone.get('/', (req, res) => res.json({ cookies: req.cookies, signed: req.signedCookies }));
    await t.listen(lone);
    await t.request({ path: '/', headers: { Cookie: 'a=1; s=s%3Ax.y' } });
};
