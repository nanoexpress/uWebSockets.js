/* express-basic-auth: static users, the challenge, an async authorizer, a custom unauthorized response */
const basicAuth = require('express-basic-auth');
const express = require('express');

module.exports = async (t) => {
    const app = express();
    app.use('/static', basicAuth({ users: { admin: 'supersecret' }, challenge: true, realm: 'Compat Realm' }));
    app.use('/async', basicAuth({
        authorizer: (user, pass, cb) => setTimeout(() => cb(null, basicAuth.safeCompare(user, 'u') & basicAuth.safeCompare(pass, 'p')), 2),
        authorizeAsync: true,
        unauthorizedResponse: (req) => (req.auth ? { rejected: req.auth.user } : 'no credentials'),
    }));
    app.use((req, res) => res.json({ user: req.auth }));
    await t.listen(app);
    const basic = (cred) => ({ Authorization: `Basic ${Buffer.from(cred).toString('base64')}` });
    await t.request({ path: '/static' });
    await t.request({ path: '/static', headers: basic('admin:supersecret') });
    await t.request({ path: '/static', headers: basic('admin:wrong') });
    await t.request({ path: '/static', headers: { Authorization: 'Bearer token' } });
    await t.request({ path: '/async', headers: basic('u:p') });
    await t.request({ path: '/async', headers: basic('x:y') });
    await t.request({ path: '/async' });
};
