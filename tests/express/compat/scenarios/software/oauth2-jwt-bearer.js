/* express-oauth2-jwt-bearer with a key of its own: tokens from the header, the query and a form, refusals with their challenges, claims and scopes */
const { auth, claimCheck, claimEquals, claimIncludes, requiredScopes, scopeIncludesAny } = require('express-oauth2-jwt-bearer');
const jwt = require('jsonwebtoken');
const express = require('express');

module.exports = async (t) => {
    const secret = 'a secret that is long enough for HS256';
    const check = auth({ secret, issuer: 'http://issuer.test/', audience: 'api', tokenSigningAlg: 'HS256' });
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.all('/private', check, (req, res) => res.json({ subject: req.auth.payload.sub, algorithm: req.auth.header.alg }));
    app.get('/write', check, requiredScopes('write:all read:all'), (req, res) => res.send('written'));
    app.get('/read', check, scopeIncludesAny('read:own read:all'), (req, res) => res.send('read'));
    app.get('/admin', check, claimEquals('role', 'admin'), claimIncludes('teams', 'core'), claimCheck((claims) => claims.level > 3, 'level is too low'), (req, res) => res.send('admin'));
    app.get('/optional', auth({ secret, issuer: 'http://issuer.test/', audience: 'api', tokenSigningAlg: 'HS256', authRequired: false }), (req, res) => res.json({ subject: req.auth?.payload.sub ?? 'guest' }));
    app.use((err, req, res, next) => res.status(err.status || 500).set(err.headers || {}).json({ name: err.name, code: err.code, message: err.message }));
    await t.listen(app);

    const sign = (claims, options, key = secret) => jwt.sign({ sub: 'ann', ...claims }, key, { issuer: 'http://issuer.test/', audience: 'api', expiresIn: '1h', ...options });
    const ask = (path, token, scheme = 'Bearer') => t.request({ path, headers: token === undefined ? {} : { Authorization: `${scheme} ${token}` } });
    await ask('/private', sign());
    await ask(`/private?access_token=${sign()}`);
    await t.request({ method: 'POST', path: '/private', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `access_token=${sign()}` });
    await ask(`/private?access_token=${sign()}`, sign());
    await ask('/private');
    await ask('/private', sign(), 'Basic');
    for (const token of [sign({}, { audience: 'other' }), sign({}, { issuer: 'http://other.test/' }), sign({}, { expiresIn: -10 }), sign({}, {}, 'some other secret that is long enough'), 'a.b.c', 'none']) await ask('/private', token);
    await ask('/write', sign({ scope: 'write:all read:all' }));
    await ask('/write', sign({ scope: 'read:all' }));
    await ask('/read', sign({ scope: 'read:own' }));
    await ask('/read', sign());
    await ask('/admin', sign({ role: 'admin', teams: ['core'], level: 4 }));
    await ask('/admin', sign({ role: 'admin', teams: ['core'], level: 1 }));
    await ask('/admin', sign({ role: 'user' }));
    await ask('/optional');
    await ask('/optional', sign());
    const hour = sign();
    t.clock.advance(2 * 3600 * 1000);
    await ask('/optional', hour);
};
