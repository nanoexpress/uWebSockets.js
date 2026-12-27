/* express-jwt with jsonwebtoken: valid, expired, malformed and missing tokens, optional credentials */
const jwt = require('jsonwebtoken');
const { expressjwt } = require('express-jwt');
const express = require('express');

module.exports = async (t) => {
    const secret = 'shhh';
    const app = express();
    app.use('/api', expressjwt({ secret, algorithms: ['HS256'] }));
    app.use('/open', expressjwt({ secret, algorithms: ['HS256'], credentialsRequired: false }));
    app.use((req, res) => res.json({ auth: req.auth ?? null }));
    app.use((err, req, res, next) => res.status(err.status || 500).json({ name: err.name, code: err.code, message: err.message }));
    await t.listen(app);
    const valid = jwt.sign({ sub: 'ada', admin: true }, secret, { expiresIn: '1h' });
    const expired = jwt.sign({ sub: 'old', exp: Math.floor(Date.now() / 1000) - 10 }, secret);
    const bearer = (token) => ({ Authorization: `Bearer ${token}` });
    await t.request({ path: '/api', headers: bearer(valid) });
    await t.request({ path: '/api', headers: bearer(expired) });
    await t.request({ path: '/api', headers: bearer('not.a.token') });
    await t.request({ path: '/api', headers: bearer(jwt.sign({ sub: 'x' }, 'other secret')) });
    await t.request({ path: '/api' });
    await t.request({ path: '/open' });
    await t.request({ path: '/open', headers: bearer(valid) });
};
