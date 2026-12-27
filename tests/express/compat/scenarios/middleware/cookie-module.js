/* The cookie module: parse req.headers.cookie and serialize into Set-Cookie by hand */
const express = require('express');

module.exports = async (t) => {
    const cookie = await import('cookie');
    const app = express();
    app.get('/', (req, res) => {
        const parsed = cookie.parseCookie ? cookie.parseCookie(req.headers.cookie || '') : cookie.parse(req.headers.cookie || '');
        const serialize = cookie.stringifySetCookie || cookie.serialize;
        res.setHeader('Set-Cookie', [serialize('seen', String(Object.keys(parsed).length), { httpOnly: true, maxAge: 60 }), serialize('n', 'a b', { path: '/x' })]);
        res.json(parsed);
    });
    await t.listen(app);
    await t.request({ path: '/', headers: { Cookie: 'a=1; b="quoted"; c=%7B%7D' } });
    await t.request({ path: '/' });
};
